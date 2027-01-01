//! The bundled page's commands for work on this PC. `mica-runner` does that work, with or without this
//! window. What the page may ask of it is the list in `runner/src/app.rs`.

use std::io::Write;
use std::process::Stdio;

use serde_json::Value;
use tauri::Manager;

pub(crate) fn guard(window: &tauri::WebviewWindow) -> Result<(), String> {
	super::require_bundled(window)?;
	if cfg!(windows) {
		Ok(())
	} else {
		Err("Work on this PC requires Windows".into())
	}
}

#[cfg(windows)]
pub(crate) fn owner(window: &tauri::WebviewWindow) -> Result<isize, String> {
	Ok(window.hwnd().map_err(|_| "Cannot identify the main window")?.0 as isize)
}

#[cfg(not(windows))]
pub(crate) fn owner(_: &tauri::WebviewWindow) -> Result<isize, String> {
	Ok(0)
}

#[tauri::command]
pub(crate) async fn pc_runner(window: tauri::WebviewWindow, request: Value) -> Result<Value, String> {
	guard(&window)?;
	tauri::async_runtime::spawn_blocking(move || ask_runner(&request))
		.await
		.map_err(|_| "The request to mica-runner failed".to_owned())?
}

/// It uses the same store as the one that works here, which may not be installed yet.
pub(crate) fn bundled_runner() -> Result<std::path::PathBuf, String> {
	let own = std::env::current_exe().map_err(|error| format!("Cannot find mica-runner: {error}"))?;
	Ok(own.with_file_name("mica-runner.exe"))
}

/// Through standard input, because a pairing code must not be on a command line.
pub(crate) fn ask_runner(request: &Value) -> Result<Value, String> {
	let failed = |error: std::io::Error| format!("Cannot start mica-runner: {error}");
	let program = bundled_runner()?;
	let mut child = crate::local::hidden(&program)
		.arg("app")
		.stdin(Stdio::piped())
		.stdout(Stdio::piped())
		.stderr(Stdio::null())
		.spawn()
		.map_err(failed)?;
	child.stdin.take().expect("piped").write_all(request.to_string().as_bytes()).map_err(failed)?;
	let output = child.wait_with_output().map_err(failed)?;
	serde_json::from_slice(&output.stdout)
		.map_err(|_| format!("mica-runner gave no answer ({})", output.status))
}

/// What the app saved while it did this work itself. Never written, so that an older app finds it again.
#[tauri::command]
pub(crate) fn pc_old_settings(window: tauri::WebviewWindow) -> Result<Option<Value>, String> {
	guard(&window)?;
	let folder = window.path().app_config_dir().map_err(|error| error.to_string())?;
	match std::fs::read(folder.join("pc.json")) {
		Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|error| error.to_string()),
		Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
		Err(error) => Err(error.to_string()),
	}
}

#[tauri::command]
pub(crate) async fn pc_pick_folder(window: tauri::WebviewWindow) -> Result<Option<String>, String> {
	guard(&window)?;
	let owner = owner(&window)?;
	tauri::async_runtime::spawn_blocking(move || mica_pc::pick_folder(owner))
		.await
		.map_err(|_| "The folder picker failed".to_owned())
}
