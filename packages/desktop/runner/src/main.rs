//! Runs agents' work on this Windows PC. The agent stays on the server; the shell and file
//! operations of its tools run here, as the signed-in user. The desktop app sets it up with
//! `app`. On a machine without the app, a person does with the other commands.

mod app;
mod connection;
mod place;
mod store;

use std::process::ExitCode;
use std::time::Duration;

use connection::Ended;
use store::{Fact, Store};
use url::Url;

const USAGE: &str = "Usage:
  mica-runner pair <pair link, or code> [--server <url>] [--name <device name>]
  mica-runner unpair [--server <url>]
  mica-runner allow always | ask [--server <url>]
  mica-runner run
  mica-runner status
  mica-runner version";

#[derive(Debug, PartialEq)]
enum Command {
	Pair { server: String, code: String, name: Option<String> },
	Unpair { server: Option<String> },
	Allow { always: bool, server: Option<String> },
	Run,
	Status,
	Version,
	/// For the desktop app and its uninstaller, so not in the usage.
	App,
	Uninstall { with_data: bool },
}

fn main() -> ExitCode {
	let args: Vec<String> =
		std::env::args_os().skip(1).map(|arg| arg.to_string_lossy().into_owned()).collect();
	let result = if cfg!(any(windows, feature = "fake-windows")) {
		parse(&args).and_then(execute)
	} else {
		Err("mica-runner works on Windows only".into())
	};
	match result {
		Ok(code) => code,
		Err(message) => {
			eprintln!("{message}");
			ExitCode::FAILURE
		}
	}
}

fn parse(args: &[String]) -> Result<Command, String> {
	let words: Vec<&str> = args.iter().map(String::as_str).collect();
	match words.as_slice() {
		["allow", mode @ ("always" | "ask"), rest @ ..] => {
			Ok(Command::Allow { always: *mode == "always", server: parse_server(rest)? })
		}
		["unpair", rest @ ..] => Ok(Command::Unpair { server: parse_server(rest)? }),
		["run"] => Ok(Command::Run),
		["status"] => Ok(Command::Status),
		["version"] => Ok(Command::Version),
		["app"] => Ok(Command::App),
		["uninstall"] => Ok(Command::Uninstall { with_data: false }),
		["uninstall", "--data"] => Ok(Command::Uninstall { with_data: true }),
		["pair", rest @ ..] => parse_pair(rest),
		_ => Err(USAGE.into()),
	}
}

fn parse_server(words: &[&str]) -> Result<Option<String>, String> {
	match words {
		[] => Ok(None),
		["--server", server] => origin_of(server).map(Some),
		_ => Err(USAGE.into()),
	}
}

fn origin_of(server: &str) -> Result<String, String> {
	Ok(mica_pc::server_root(server)?.origin().ascii_serialization())
}

fn parse_pair(words: &[&str]) -> Result<Command, String> {
	let (mut target, mut server, mut name) = (None, None, None);
	let mut words = words.iter();
	while let Some(&word) = words.next() {
		let slot = match word {
			"--server" => &mut server,
			"--name" => &mut name,
			_ if word.starts_with('-') || target.is_some() => return Err(USAGE.into()),
			_ => {
				target = Some(word);
				continue;
			}
		};
		*slot = Some(words.next().ok_or(USAGE)?.to_string());
	}
	let target = target.ok_or(USAGE)?;
	let (code, linked) = match Url::parse(target) {
		Ok(url) => linked_pairing(&url).ok_or("That is not a mica pairing link")?,
		Err(_) => (target.to_owned(), None),
	};
	let server = server.or(linked).ok_or("Name the server with --server <url>")?;
	Ok(Command::Pair { server: origin_of(&server)?, code, name })
}

/// The code and server in a `mica://pair` link, or in the page link `mica --open` uses.
fn linked_pairing(url: &Url) -> Option<(String, Option<String>)> {
	if let Some(pairing) = mica_pc::pairing_from_url(url) {
		return Some((pairing.code, pairing.server));
	}
	let code = url.fragment()?.strip_prefix("pair=")?;
	matches!(url.scheme(), "http" | "https")
		.then(|| (code.to_owned(), Some(url.origin().ascii_serialization())))
}

fn execute(command: Command) -> Result<ExitCode, String> {
	match command {
		Command::App => return app::answer(),
		Command::Version => println!("{}", place::version()),
		Command::Run => return run(&Store::open()?),
		Command::Status => return status(&Store::open()?),
		Command::Uninstall { with_data } => place::uninstall(&Store::open()?, with_data)?,
		Command::Pair { server, code, name } => {
			let store = Store::open()?;
			let name = name.unwrap_or_else(machine_name);
			store.drop_unreadable();
			let (device, credential) = block_on(connection::pair(&server, &code, &name))?;
			store.update(|config| config.paired(&server, device.clone(), credential))?;
			println!("Paired with {server} as {device}.");
		}
		Command::Unpair { server } => {
			let store = Store::open()?;
			known(&store, server.as_deref())?;
			store.update(|config| {
				config.servers.retain(|entry| server.as_ref().is_some_and(|it| *it != entry.server));
			})?;
			println!("Unpaired.");
		}
		Command::Allow { always, server } => {
			let store = Store::open()?;
			known(&store, server.as_deref())?;
			let config = store.update(|config| {
				for entry in &mut config.servers {
					if server.as_ref().is_none_or(|it| *it == entry.server) {
						entry.always = always;
					}
				}
			})?;
			for entry in &config.servers {
				println!("Confirmation for {}: {}", entry.server, mode(entry.always));
			}
		}
	}
	Ok(ExitCode::SUCCESS)
}

fn known(store: &Store, server: Option<&str>) -> Result<(), String> {
	let config = store.read()?;
	match server {
		_ if config.servers.is_empty() => Err("Not paired. Run mica-runner pair first.".into()),
		Some(server) if config.server(server).is_none() => Err(format!("Not paired with {server}")),
		_ => Ok(()),
	}
}

fn run(store: &Store) -> Result<ExitCode, String> {
	#[cfg(windows)]
	leave_own_console();
	let config = store.read().inspect_err(|reason| store.log(reason))?;
	if config.servers.is_empty() {
		store.log("Not paired. Run mica-runner pair first.");
		return Ok(ExitCode::FAILURE);
	}
	let own = place::Own::now()?;
	// Asked again at the end: who turned a server on meanwhile saw this one run and started no other.
	while store.read()?.is_used() {
		// Not a failure: a scheduled task may start this again and again to keep it running.
		let held = store
			.hold_soon(Fact::Follows)
			.and_then(|follows| Some((follows, store.hold_soon(Fact::Running)?)));
		let Some(held) = held else {
			println!("mica-runner already runs for this user.");
			break;
		};
		let ended = block_on(connection::run(store, &own));
		drop(held);
		match ended {
			Ended::Unused => {}
			Ended::Removed => break,
			Ended::Replaced => {
				store.log("Starting the new version");
				own.start_again()?;
				break;
			}
		}
	}
	Ok(ExitCode::SUCCESS)
}

/// Succeeds only while agents can reach this machine from every server that may use it.
fn status(store: &Store) -> Result<ExitCode, String> {
	let word = |is_so| if is_so { "yes" } else { "no" };
	let config = store.read()?;
	println!("Paired: {}", word(!config.servers.is_empty()));
	println!("Running: {}", word(store.is_held(Fact::Running)));
	let mut reached = config.is_used();
	for entry in &config.servers {
		let connected = store.is_held(Fact::Connected(&entry.server));
		reached &= connected || !entry.allowed;
		println!("\nServer: {}", entry.server);
		println!("Device: {}", entry.device);
		println!("Allowed: {}", word(entry.allowed));
		println!("Confirmation: {}", mode(entry.always));
		println!("Connected: {}", word(connected));
	}
	Ok(if reached { ExitCode::SUCCESS } else { ExitCode::FAILURE })
}

fn mode(always: bool) -> &'static str {
	if always {
		"always"
	} else {
		"ask"
	}
}

fn machine_name() -> String {
	std::env::var("COMPUTERNAME").unwrap_or_else(|_| "Windows PC".into())
}

fn block_on<T>(future: impl std::future::Future<Output = T>) -> T {
	let runtime = tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
		.expect("the runtime could not start");
	let result = runtime.block_on(future);
	// What was ended gets this long to stop by itself. Nothing outlives this process.
	runtime.shutdown_timeout(Duration::from_secs(5));
	result
}

/// Before Windows 11 24H2 the manifest does not keep a console away. Close the one that was
/// made for this program alone; a shell's has the shell in it as well.
#[cfg(windows)]
fn leave_own_console() {
	use windows_sys::Win32::System::Console::{
		FreeConsole, GetConsoleProcessList, SetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE,
		STD_OUTPUT_HANDLE,
	};
	let mut processes = [0u32; 2];
	unsafe {
		if GetConsoleProcessList(processes.as_mut_ptr(), processes.len() as u32) == 1 {
			FreeConsole();
			// Windows closes these with the console and gives their numbers to the next files and
			// sockets, which would then get what is printed here.
			for stream in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
				SetStdHandle(stream, std::ptr::null_mut());
			}
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn parsed(args: &[&str]) -> Result<Command, String> {
		parse(&args.iter().map(|arg| arg.to_string()).collect::<Vec<_>>())
	}

	fn pair(server: &str, code: &str, name: Option<&str>) -> Result<Command, String> {
		Ok(Command::Pair {
			server: server.into(),
			code: code.into(),
			name: name.map(Into::into),
		})
	}

	#[test]
	fn a_pair_link_names_the_server_and_its_name_is_not_the_device() {
		assert_eq!(
			parsed(&["pair", "mica://pair?code=AB-CD&server=https%3A%2F%2Fmica.example&name=NAS"]),
			pair("https://mica.example", "AB-CD", None),
		);
		assert_eq!(
			parsed(&["pair", "--name", "VM", "https://mica.example/#pair=ABCD"]),
			pair("https://mica.example", "ABCD", Some("VM")),
		);
	}

	#[test]
	fn a_bare_code_needs_a_server_and_one_given_wins_over_the_link() {
		assert!(parsed(&["pair", "ABCD-EFGH"]).unwrap_err().contains("--server"));
		assert_eq!(
			parsed(&["pair", "ABCD-EFGH", "--server", "https://mica.example/", "--name", "My VM"]),
			pair("https://mica.example", "ABCD-EFGH", Some("My VM")),
		);
		assert_eq!(
			parsed(&["pair", "mica://pair?code=A&server=https://a.example", "--server", "https://b.example"]),
			pair("https://b.example", "A", None),
		);
	}

	#[test]
	fn a_remote_server_needs_https_and_other_links_are_refused() {
		assert!(parsed(&["pair", "ABCD", "--server", "http://nas:30141"]).is_err());
		assert!(parsed(&["pair", "https://mica.example/"]).is_err());
		assert!(parsed(&["pair", "mica://open?code=A&server=https://a.example"]).is_err());
	}

	#[test]
	fn only_the_exact_words_change_the_confirmation() {
		let allow = |always, server: Option<&str>| {
			Ok(Command::Allow { always, server: server.map(Into::into) })
		};
		assert_eq!(parsed(&["allow", "always"]), allow(true, None));
		assert_eq!(
			parsed(&["allow", "ask", "--server", "https://a.example/"]),
			allow(false, Some("https://a.example")),
		);
		for args in [&["allow"][..], &["allow", "yes"], &["allow", "always", "x"], &["pair", "A", "B"], &[]] {
			assert_eq!(parsed(args), Err(USAGE.into()), "{args:?}");
		}
	}
}
