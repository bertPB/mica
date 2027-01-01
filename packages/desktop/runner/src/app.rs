//! `mica-runner app`: what the desktop app's page may ask of the runner. One JSON request on standard
//! input, one answer on standard output.
//!
//! There is no request for access without asking, and there must not be one. Only
//! `mica-runner allow always` gives that.

use std::io::Read;
use std::process::{Command, ExitCode};
use std::time::Duration;

use mica_pc::Settings;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::store::{Fact, Status, Store};
use crate::{block_on, connection, place};

/// Longer than the screen driver gets to let go of the mouse.
const STOP_LIMIT: Duration = Duration::from_secs(15);

#[derive(Deserialize)]
struct Request {
	server: String,
	#[serde(flatten)]
	op: Op,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Op {
	State,
	/// Bring the runner up to date, and start it if it should run.
	Start,
	Pair { code: String, name: String },
	Allow { allowed: bool },
	Folders { settings: Settings },
}

pub fn answer() -> Result<ExitCode, String> {
	if let Some(newer) = place::newer() {
		let status = Command::new(newer).arg("app").status().map_err(|error| error.to_string())?;
		return Ok(if status.success() { ExitCode::SUCCESS } else { ExitCode::FAILURE });
	}
	let answer = read_request().and_then(|(store, server, op)| {
		perform(&store, &server, op)?;
		state(&store, &server)
	});
	println!("{}", answer.unwrap_or_else(|error| json!({ "error": error })));
	Ok(ExitCode::SUCCESS)
}

fn read_request() -> Result<(Store, String, Op), String> {
	let mut text = String::new();
	std::io::stdin().read_to_string(&mut text).map_err(|error| error.to_string())?;
	let request: Request = serde_json::from_str(&text).map_err(|error| format!("Invalid request: {error}"))?;
	let server = mica_pc::server_root(&request.server)?.origin().ascii_serialization();
	Ok((Store::open()?, server, request.op))
}

fn perform(store: &Store, server: &str, op: Op) -> Result<(), String> {
	match op {
		Op::State => Ok(()),
		Op::Start => {
			let is_used = store.read().is_ok_and(|config| config.is_used());
			if is_used || place::is_installed() {
				bring_up(store)
			} else {
				Ok(())
			}
		}
		Op::Pair { code, name } => {
			// First, because the code is gone once it is used.
			place::install(store)?;
			store.drop_unreadable();
			let (device, credential) = block_on(connection::pair(server, &code, &name))?;
			store.update(|config| config.paired(server, device, credential))?;
			// What a running runner last said is about the credential from before.
			store.set_status(server, &Status::default());
			bring_up(store)
		}
		Op::Allow { allowed: true } => {
			allow(store, server, true)?;
			bring_up(store)
		}
		Op::Allow { allowed: false } => {
			let saved = allow(store, server, false);
			let used = store.read().is_ok_and(|config| config.is_used());
			if !used || saved.is_err() {
				place::do_not_start();
			}
			if saved.is_ok() && store.becomes(Fact::Serving(server), false, STOP_LIMIT) {
				return Ok(());
			}
			place::stop_now();
			if !store.becomes(Fact::Running, false, Duration::from_secs(5)) {
				return Err("mica-runner did not stop. End it in Task Manager".into());
			}
			saved?;
			// For the other servers.
			place::start(store)
		}
		Op::Folders { settings } => {
			if !settings.is_valid() {
				return Err("Invalid folder".into());
			}
			store.update(|config| config.settings = Some(settings)).map(drop)
		}
	}
}

fn bring_up(store: &Store) -> Result<(), String> {
	place::install(store)?;
	place::start(store)
}

fn allow(store: &Store, server: &str, allowed: bool) -> Result<(), String> {
	let change = |entry: &mut crate::store::Server| {
		if entry.server == server {
			entry.allowed = allowed;
		}
	};
	store.update(|config| config.servers.iter_mut().for_each(change)).map(drop)
}

fn state(store: &Store, server: &str) -> Result<Value, String> {
	let config = match store.read() {
		Ok(config) => config,
		// Pairing again replaces what cannot be read.
		Err(problem) => {
			return Ok(json!({
				"chosen": true,
				"settings": Settings::default(),
				"paired": false,
				"allowed": true,
				"always": false,
				"running": false,
				"connected": false,
				"refused": true,
				"problem": problem,
			}))
		}
	};
	let entry = config.server(server);
	let status = store.status(server);
	let mut state = json!(status);
	let more = json!({
		"chosen": config.settings.is_some(),
		"settings": config.settings.clone().unwrap_or_default(),
		"paired": entry.is_some(),
		"allowed": entry.is_some_and(|entry| entry.allowed),
		"always": entry.is_some_and(|entry| entry.always),
		"running": store.is_held(Fact::Running),
		"connected": store.is_held(Fact::Connected(server)),
	});
	state.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
	Ok(state)
}
