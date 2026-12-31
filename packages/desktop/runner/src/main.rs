//! Offers this Windows machine to mica without the desktop app. The agent stays on the server;
//! the shell and file operations of its tools run here, as the signed-in user.

mod connection;
mod store;

use std::process::ExitCode;
use std::time::Duration;

use store::{Fact, Store};
use url::Url;

const USAGE: &str = "Usage:
  mica-runner pair <pair link, or code> [--server <url>] [--name <device name>]
  mica-runner allow always | ask
  mica-runner run
  mica-runner status";

#[derive(Debug, PartialEq)]
enum Command {
	Pair { server: String, code: String, name: Option<String> },
	Allow { always: bool },
	Run,
	Status,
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
		["allow", "always"] => Ok(Command::Allow { always: true }),
		["allow", "ask"] => Ok(Command::Allow { always: false }),
		["run"] => Ok(Command::Run),
		["status"] => Ok(Command::Status),
		["pair", rest @ ..] => parse_pair(rest),
		_ => Err(USAGE.into()),
	}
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
	let server = mica_pc::server_root(&server)?.origin().ascii_serialization();
	Ok(Command::Pair { server, code, name })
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
	let store = Store::open()?;
	match command {
		Command::Pair { server, code, name } => {
			let name = name.unwrap_or_else(machine_name);
			let pairing = block_on(connection::pair(&server, &code, &name))?;
			store.save_pairing(&pairing)?;
			println!("Paired with {server} as {}.", pairing.device);
		}
		Command::Allow { always } => {
			store.set_always_allow(always)?;
			println!("Confirmation: {}", mode(always));
		}
		Command::Status => return Ok(status(&store)),
		Command::Run => {
			#[cfg(windows)]
			leave_own_console();
			if store.sealed().is_none() {
				store.log("Not paired. Run mica-runner pair first.");
				return Ok(ExitCode::FAILURE);
			}
			// Not a failure: a scheduled task may start this again and again to keep it running.
			let Some(_running) = hold_running(&store) else {
				println!("mica-runner already runs for this user.");
				return Ok(ExitCode::SUCCESS);
			};
			block_on(connection::run(&store));
		}
	}
	Ok(ExitCode::SUCCESS)
}

/// A `status` that looks at this moment is in the way for an instant.
fn hold_running(store: &Store) -> Option<std::fs::File> {
	(0..5).find_map(|_| {
		store.hold(Fact::Running).or_else(|| {
			std::thread::sleep(Duration::from_millis(100));
			None
		})
	})
}

/// Succeeds only while agents can reach this machine.
fn status(store: &Store) -> ExitCode {
	match store.sealed().map(|sealed| Store::unseal(&sealed)) {
		Some(Ok(pairing)) => {
			println!("Paired: yes");
			println!("Server: {}", pairing.server);
			println!("Device: {}", pairing.device);
		}
		Some(Err(reason)) => println!("Paired: no\n{reason}"),
		None => println!("Paired: no"),
	}
	println!("Confirmation: {}", mode(store.always_allow()));
	let word = |fact| if store.is_held(fact) { "yes" } else { "no" };
	println!("Running: {}", word(Fact::Running));
	let connected = word(Fact::Connected);
	println!("Connected: {connected}");
	if connected == "yes" {
		ExitCode::SUCCESS
	} else {
		ExitCode::FAILURE
	}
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
	tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
		.expect("the runtime could not start")
		.block_on(future)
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
		assert_eq!(parsed(&["allow", "always"]), Ok(Command::Allow { always: true }));
		assert_eq!(parsed(&["allow", "ask"]), Ok(Command::Allow { always: false }));
		for args in [&["allow"][..], &["allow", "yes"], &["allow", "always", "x"], &["pair", "A", "B"], &[]] {
			assert_eq!(parsed(args), Err(USAGE.into()), "{args:?}");
		}
	}
}
