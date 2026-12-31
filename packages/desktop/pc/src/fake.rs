//! Stands in for the Windows side in tests on other systems. The desktop app and
//! `mica-runner` both refuse to work on a PC there.

use super::{json, now_ms, with_pc, RunControl, Value};
use std::path::Path;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

pub(super) struct GrantPrompt {
	pub(super) title: String,
	pub(super) project: bool,
	pub(super) server: String,
	pub(super) account: String,
}

pub(super) fn close_dialog() {}

/// Allows a request whose title says so, and leaves any other open as a user who is away would.
pub(super) fn consent(owner: isize, prompt: &GrantPrompt, grant_id: &str, expires_at: u64) -> bool {
	let GrantPrompt { title, project, server, account } = prompt;
	eprintln!("dialog: owner {owner}, {title:?}, project {project}, from {server}, as {account}");
	while !title.contains("allow") {
		let open = with_pc(|pc| pc.pending.contains(grant_id)).unwrap_or(false);
		if !open || now_ms() >= expires_at {
			return false;
		}
		std::thread::sleep(Duration::from_millis(20));
	}
	true
}

pub(super) fn pick_folder(_: isize) -> Option<String> {
	None
}

/// Prints the command. One that starts with `wait` then runs until it is stopped.
pub(super) fn shell(
	request_id: &str,
	command: &str,
	cwd: &Path,
	timeout_ms: u64,
	control: &RunControl,
	mut send: impl FnMut(String),
) -> Value {
	let started = Instant::now();
	let output = format!("{}> {command}\n", cwd.display());
	send(output.clone());
	while command.starts_with("wait") {
		if control.cancelled.load(Ordering::Acquire) {
			eprintln!("cancelled: {request_id}");
			return json!({ "status": "cancelled" });
		}
		if started.elapsed() >= Duration::from_millis(timeout_ms) {
			return json!({ "status": "timeout" });
		}
		std::thread::sleep(Duration::from_millis(20));
	}
	json!({
		"status": "ok",
		"op": "shell",
		"exitCode": 0,
		"output": output,
		"truncated": false,
		"durationMs": started.elapsed().as_millis() as u64,
	})
}
