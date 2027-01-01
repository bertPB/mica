//! The mica desktop app.
//!
//! The window loads the same UI a browser gets, and pairs with a mica server over
//! the network. No server runs inside this app; on Windows it can set one up in WSL.

mod git;
mod local;
mod pc;
mod preview;
mod release;
mod update;

use std::sync::Mutex;
use std::time::Duration;

use serde_json::Value;
use tauri::Manager;
use tauri_plugin_deep_link::DeepLinkExt;
#[cfg(windows)]
use tauri_plugin_decorum::WebviewWindowExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_window_state::StateFlags;
use url::Url;

/// Runs in every page before the UI does. See `shell.js`.
const SHELL_SCRIPT: &str = include_str!("../shell.js");

/// The window declared in `tauri.conf.json`.
const MAIN_WINDOW: &str = "main";

/// Hand a link to the system browser.
///
/// The page calls this for links that point off the app. Only web and mail addresses
/// pass. The system opener would treat other schemes as a request to start a program.
#[tauri::command]
fn open_external(app: tauri::AppHandle, window: tauri::WebviewWindow, url: String) -> Result<(), String> {
	require_shell(&window)?;
	let parsed = Url::parse(&url).map_err(|error| error.to_string())?;
	match parsed.scheme() {
		"http" | "https" | "mailto" => {}
		scheme => return Err(format!("refused to open a {scheme} link")),
	}
	app.opener()
		.open_url(parsed.to_string(), None::<&str>)
		.map_err(|error| error.to_string())
}

/// How long to wait for a server to answer a diagnosis request.
const DIAGNOSIS_TIMEOUT: Duration = Duration::from_secs(3);

/// Say what a health check answer means.
///
/// Split out from the request so the wording can be tested without a server.
fn explain_health_answer(status: u16, body: &str) -> String {
	if body.contains("\"ok\":true") {
		return "That address answers as a mica server, so the socket itself was refused. \
		        A server older than desktop support will do that, because it does not trust \
		        this app's origin yet."
			.to_owned();
	}
	if status == 401 || status == 403 {
		return format!(
			"That address answered {status}, so something in front of the server refused the \
			 request. The desktop app cannot sign in to a proxy."
		);
	}
	format!(
		"That address answered {status} with something other than the mica health check, \
		 so something stands in front of the server. A sign-in page does this, and the desktop \
		 app cannot get past one."
	)
}

/// Ask the server what is wrong, when the page cannot see it.
///
/// A page never sees the HTTP response behind a failed WebSocket upgrade, and it cannot
/// read a reply from another origin either. Neither limit applies here, so this asks
/// `/api/health` and reports what actually answered. It returns a sentence to add to the
/// page's own message, or nothing when it has nothing useful to add.
#[tauri::command]
async fn diagnose_server(window: tauri::WebviewWindow, url: String) -> Option<String> {
	require_shell(&window).ok()?;
	let health = Url::parse(&url).ok()?.join("/api/health").ok()?;
	let client = reqwest::Client::builder()
		.timeout(DIAGNOSIS_TIMEOUT)
		.build()
		.ok()?;
	let response = match client.get(health).header("accept", "application/json").send().await {
		Ok(response) => response,
		Err(error) => {
			if error.is_timeout() {
				return Some("That address did not answer within three seconds.".into());
			}
			// A refused connection, an unknown name and a rejected certificate all land
			// here, and the error says which. Pass it on rather than guess.
			return Some(format!("That address could not be reached: {error}."));
		}
	};
	let status = response.status().as_u16();
	let body = response.text().await.unwrap_or_default();
	Some(explain_health_answer(status, &body))
}

/// A pairing from the link that started the app, waiting for a page to receive it.
///
/// A link that opens a closed app arrives before there is anything to hand it to, so it
/// is kept here until the page asks for it.
struct PendingPairing(Mutex<Option<Value>>);

/// Read the pairing out of a `mica://pair` link.
///
/// Only the values cross to the page. The page owns what happens next.
fn pairing_from_url(url: &Url) -> Option<Value> {
	serde_json::to_value(mica_pc::pairing_from_url(url)?).ok()
}

/// Give the page the pairing that started the app, once only.
///
/// The page asks for this as it loads. Taking it means a reload cannot repeat it.
#[tauri::command]
fn take_pending_pairing(window: tauri::WebviewWindow, pending: tauri::State<PendingPairing>) -> Option<Value> {
	require_shell(&window).ok()?;
	pending.0.lock().expect("the pending pairing lock was poisoned").take()
}

/// Existing shell commands also support the configured development page, in debug builds only.
fn require_shell(window: &tauri::WebviewWindow) -> Result<(), String> {
	if require_bundled(window).is_ok() { return Ok(()); }
	let url = window.url().map_err(|_| "Cannot identify the calling page")?;
	if cfg!(debug_assertions) && window.label() == MAIN_WINDOW
		&& url.origin().ascii_serialization() == "http://localhost:30142"
		&& url.username().is_empty() && url.password().is_none() {
		Ok(())
	} else {
		Err("This command requires the desktop page".into())
	}
}

/// Preview IPC is never available to remote or development pages.
fn require_bundled(window: &tauri::WebviewWindow) -> Result<(), String> {
	let url = window.url().map_err(|_| "Cannot identify the calling page")?;
	let bundled = url.port().is_none() && url.username().is_empty() && url.password().is_none()
		&& ((url.scheme() == "tauri" && url.host_str() == Some("localhost"))
			|| (matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost")));
	if window.label() == MAIN_WINDOW && bundled {
		Ok(())
	} else {
		Err("This command requires the bundled desktop page".into())
	}
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
	let context = tauri::generate_context!();
	match std::env::args().nth(1).as_deref() {
		Some(update::INSTALL_UPDATE) => return update::install_without_window(context.config()),
		_ if update::goes_on_elsewhere(context.config()) => return,
		Some(local::START_SERVER) => return local::start_without_window(),
		_ => {}
	}
	let mut builder = tauri::Builder::default();

	// A second launch, which is how a link arrives on Linux and Windows, must reach the
	// window that is already open. This plugin has to be the first one registered.
	#[cfg(desktop)]
	{
		builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
			if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
				// A setup can have gone on without it.
				let _ = window.show();
				let _ = window.unminimize();
				let _ = window.set_focus();
			}
		}));
	}

	#[cfg(windows)]
	{
		builder = builder.plugin(tauri_plugin_decorum::init());
	}

	builder
		.plugin(tauri_plugin_deep_link::init())
		.plugin(tauri_plugin_opener::init())
		.plugin(tauri_plugin_notification::init())
		.plugin(
			tauri_plugin_window_state::Builder::default()
				// Or the app would open without a window after a setup that ended without one.
				.with_state_flags(StateFlags::all() & !StateFlags::VISIBLE)
				.build(),
		)
		.plugin(
			tauri::plugin::Builder::<tauri::Wry>::new("mica-shell")
				.js_init_script(
					SHELL_SCRIPT.replace("__MICA_PLATFORM__", std::env::consts::OS),
				)
				.build(),
		)
		.manage(preview::Preview::default())
		.manage(local::Local::default())
		.manage(update::Update::default())
		.on_page_load(|webview, payload| {
			if !matches!(payload.event(), tauri::webview::PageLoadEvent::Started) { return; }
			// Reload/navigation must not leave the old page's listener alive.
			let app = webview.app_handle().clone();
			tauri::async_runtime::spawn(async move {
				let _ = app.state::<preview::Preview>().stop(None).await;
			});
		})
		.on_window_event(|window, event| {
			let tauri::WindowEvent::CloseRequested { api, .. } = event else { return };
			if window.state::<local::Local>().needs_the_program() || window.state::<update::Update>().is_busy() {
				api.prevent_close();
				let _ = window.hide();
				return;
			}
			// The pagehide hook normally gets here first; native cleanup also covers a
			// window closed before the webview can deliver that event.
			let app = window.app_handle().clone();
			tauri::async_runtime::spawn(async move {
				let _ = app.state::<preview::Preview>().stop(None).await;
			});
		})
		.invoke_handler({
			tauri::generate_handler![
				open_external,
				take_pending_pairing,
				diagnose_server,
				preview::start_preview,
				preview::stop_preview,
				pc::pc_runner,
				pc::pc_old_settings,
				pc::pc_pick_folder,
				local::local_server,
				update::update,
			]
		})
		.setup(|app| {
			#[cfg(windows)]
			app.get_webview_window(MAIN_WINDOW)
				.ok_or("main window missing")?
				.create_overlay_titlebar()?;

			// On Linux the scheme is recorded when the app is installed, and a Windows
			// debug build never runs its installer. Both need to claim it themselves.
			//
			// Linux does that with `xdg-mime` and `update-desktop-database`. A machine
			// without those commands only loses `mica://` links, so say so and carry
			// on rather than refusing to open the window.
			#[cfg(any(target_os = "linux", all(debug_assertions, windows)))]
			if let Err(error) = app.deep_link().register_all() {
				eprintln!("could not claim the mica:// scheme: {error}");
			}

			// A link that started the app is already waiting. Keep it until the page asks.
			let startup = app
				.deep_link()
				.get_current()
				.ok()
				.flatten()
				.and_then(|urls| urls.iter().find_map(pairing_from_url));
			app.manage(PendingPairing(Mutex::new(startup)));

			let handle = app.handle().clone();
			app.deep_link().on_open_url(move |event| {
				let Some(window) = handle.get_webview_window(MAIN_WINDOW) else {
					return;
				};
				for url in event.urls() {
					if let Some(pairing) = pairing_from_url(&url) {
						let _ = window.eval(format!("window.__micaPair({pairing})"));
					}
				}
			});
			update::begin(app.handle());
			Ok(())
		})
		.run(context)
		.expect("the mica window could not start");
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_healthy_server_points_the_blame_at_the_socket() {
		let answer = explain_health_answer(200, "{\"ok\":true,\"protocolVersion\":2}");
		assert!(answer.contains("answers as a mica server"));
	}

	#[test]
	fn a_page_instead_of_the_health_check_means_something_is_in_front() {
		let answer = explain_health_answer(200, "<html><body>Sign in</body></html>");
		assert!(answer.contains("stands in front of the server"));
		assert!(answer.contains("200"));
	}

	#[test]
	fn a_refusal_says_so_with_its_status() {
		for status in [401, 403] {
			let answer = explain_health_answer(status, "");
			assert!(answer.contains("refused the request"));
			assert!(answer.contains(&status.to_string()));
		}
	}

}
