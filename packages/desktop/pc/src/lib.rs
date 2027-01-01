//! Work on this PC: what agents' tools do here, for `mica-runner`. The desktop app uses only the
//! folder picker, the addresses and `user.rs`.
//!
//! Each session needs one approval: the user's in a native dialog, or `mica-runner`'s own once
//! it was set up on this PC to approve everything. A grant lives in memory only, belongs to one
//! server, and ends when either side stops it or the program quits.

mod copy;
#[cfg(not(windows))]
#[path = "fake.rs"]
mod native;
#[cfg(feature = "screen")]
mod screen;
mod server;
mod user;

#[cfg(feature = "screen")]
pub use screen::screen_ready;
pub use server::{pairing_from_url, server_root, socket_url, Pairing};
pub use user::{find_program, run_at_sign_in, SignIn};

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const MAX_ROOTS: usize = 32;
const MAX_PATH_CHARS: usize = 1024;
const MAX_RUNS: usize = 8;
/// The most the protocol lets a PC report.
const MAX_GRANTS: usize = 256;
#[cfg(windows)]
const MAX_GRANT_WINDOW_MS: u64 = 10 * 60_000;
const DEFAULT_READ_LINES: usize = 2_000;
/// The protocol allows 256 KiB of read content; leave room for the last line.
const READ_CHARS: usize = 250 * 1024;
const MAX_READ_BYTES: u64 = 16 * 1024 * 1024;
/// The protocol allows 2,000 UTF-16 units, and a character can take two.
const MAX_MESSAGE_CHARS: usize = 1_000;

/// The folders offered when a session starts. They belong to the PC, not to a server.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
	home: String,
	roots: Vec<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	default_clone_folder: Option<String>,
}

impl Default for Settings {
	fn default() -> Self {
		let home = std::env::var("USERPROFILE").unwrap_or_else(|_| r"C:\".into());
		Self { home, roots: Vec::new(), default_clone_folder: None }
	}
}

impl Settings {
	pub fn is_valid(&self) -> bool {
		is_drive_path(&self.home)
			&& self.roots.len() <= MAX_ROOTS
			&& self.roots.iter().all(|root| is_drive_path(root))
			&& self.default_clone_folder.as_deref().is_none_or(is_drive_path)
	}
}

struct Grant {
	id: String,
	granted_at: u64,
}

struct RunControl {
	machine: Machine,
	session_id: String,
	cancelled: AtomicBool,
	/// Part of a copy or a use of the screen, which takes no slot from the commands.
	short: bool,
}

struct Pc {
	settings: Settings,
	grants: HashMap<String, Grant>,
	/// Grant ids whose approval dialog has not been answered. Ending one makes its answer void.
	pending: HashSet<String>,
	runs: HashMap<String, Arc<RunControl>>,
	/// The files that are on their way here, by copy id.
	copies: HashMap<String, Arc<copy::OpenCopy>>,
}

impl Pc {
	fn end_runs(&mut self, session_id: Option<&str>) {
		self.copies.retain(|_, copy| session_id.is_some_and(|id| copy.session_id != id));
		for run in self.runs.values() {
			if session_id.is_none_or(|id| run.session_id == id) {
				run.cancelled.store(true, Ordering::Release);
			}
		}
	}

	fn end_all(&mut self) {
		self.grants.clear();
		self.pending.clear();
		self.end_runs(None);
	}

	fn state(&self) -> Value {
		// The server asks again for one that is left out.
		let mut newest: Vec<_> = self.grants.iter().collect();
		newest.sort_by_key(|(_, grant)| std::cmp::Reverse(grant.granted_at));
		let grants: Vec<Value> = newest
			.into_iter()
			.take(MAX_GRANTS)
			.map(|(session_id, grant)| json!({ "sessionId": session_id, "grantId": grant.id }))
			.collect();
		let mut settings = json!(self.settings);
		settings["allowed"] = json!(true);
		json!({ "account": account(), "settings": settings, "grants": grants })
	}
}

/// This PC as one server may use it. Each server has its own, so that none can name, stop or keep
/// what belongs to another.
#[derive(Clone)]
pub struct Machine(Arc<Mutex<Pc>>);

fn account() -> String {
	match (std::env::var("USERDOMAIN"), std::env::var("USERNAME")) {
		(Ok(domain), Ok(user)) if !user.is_empty() => format!("{domain}\\{user}"),
		(_, Ok(user)) if !user.is_empty() => user,
		_ => "this account".into(),
	}
}

impl Machine {
	pub fn new(settings: Settings) -> Self {
		Self(Arc::new(Mutex::new(Pc {
			settings,
			grants: HashMap::new(),
			pending: HashSet::new(),
			runs: HashMap::new(),
			copies: HashMap::new(),
		})))
	}

	fn with<T>(&self, f: impl FnOnce(&mut Pc) -> T) -> T {
		f(&mut self.0.lock().unwrap())
	}

	/// The account, settings and grants, as `registerPcHost` reports them.
	pub fn state(&self) -> Value {
		self.with(|pc| pc.state())
	}

	pub fn set_settings(&self, settings: Settings) {
		self.with(|pc| pc.settings = settings);
	}

	/// Nobody is left to take the result of a run or the answer to a dialog. Grants survive it.
	pub fn connection_lost(&self) {
		self.with(|pc| {
			pc.pending.clear();
			pc.end_runs(None);
		});
	}

	/// Forget every grant and stop what runs under them.
	pub fn end_all_grants(&self) {
		self.with(Pc::end_all);
	}

	/// Nothing runs, arrives or waits for an answer.
	pub fn is_idle(&self) -> bool {
		self.with(|pc| pc.runs.is_empty() && pc.copies.is_empty() && pc.pending.is_empty())
	}

	/// Take in a request for access. None when it is asked already.
	pub fn request_grant(&self, request: GrantRequest) -> Result<Option<PendingGrant>, String> {
		if !is_uuid(&request.grant_id) || request.session_id.is_empty() || request.server.is_empty() {
			return Err("Invalid PC approval request".into());
		}
		let new = self.with(|pc| pc.pending.insert(request.grant_id.clone()));
		Ok(new.then(|| PendingGrant { machine: self.clone(), request }))
	}

	pub fn end_grant(&self, session_id: &str, grant_id: &str) {
		self.with(|pc| {
			pc.pending.remove(grant_id);
			if pc.grants.get(session_id).is_some_and(|grant| grant.id == grant_id) {
				pc.grants.remove(session_id);
				pc.end_runs(Some(session_id));
			}
		});
	}

	/// Take in a run, or say why this PC will not do it. From here a lost connection, a revoked
	/// grant and `cancel` all stop it, also before `execute`.
	pub fn begin_run(&self, request: RunRequest) -> Result<Result<Run, Value>, String> {
		if !is_uuid(&request.request_id) {
			return Err("Invalid PC run request".into());
		}
		Ok(self.with(|pc| {
			let granted =
				pc.grants.get(&request.session_id).is_some_and(|grant| grant.id == request.grant_id);
			if !granted {
				return Err(json!({ "status": "no-grant" }));
			}
			let short = request.operation.is_short();
			let full = !short && pc.runs.values().filter(|run| !run.short).count() >= MAX_RUNS;
			if full || pc.runs.contains_key(&request.request_id) {
				return Err(json!({ "status": "busy" }));
			}
			let control = Arc::new(RunControl {
				machine: self.clone(),
				session_id: request.session_id.clone(),
				cancelled: AtomicBool::new(false),
				short,
			});
			pc.runs.insert(request.request_id.clone(), Arc::clone(&control));
			Ok(Run { request, control })
		}))
	}

	/// Stop a run, or give up a copy that is named by its own id.
	pub fn cancel(&self, request_id: &str) {
		self.with(|pc| {
			pc.copies.remove(request_id);
			if let Some(run) = pc.runs.get(request_id) {
				run.cancelled.store(true, Ordering::Release);
			}
		});
	}
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantRequest {
	session_id: String,
	grant_id: String,
	/// The project's name when `project` is set, and `session_id` then stands for all of it.
	session_title: String,
	#[serde(default)]
	project: bool,
	expires_at: u64,
	server: String,
}

/// Who answers a request for access.
pub enum Approval {
	/// The user, in a native dialog.
	Ask,
	/// The user did in advance, on this PC. Never for a caller to take from the server.
	Always,
}

/// A request for access that waits for its answer. Ending it makes the answer void.
pub struct PendingGrant {
	machine: Machine,
	request: GrantRequest,
}

impl Drop for PendingGrant {
	fn drop(&mut self) {
		self.machine.with(|pc| pc.pending.remove(&self.request.grant_id));
	}
}

impl PendingGrant {
	/// Blocks for as long as the dialog is open.
	pub fn resolve(self, approval: Approval) -> bool {
		let Self { machine, request } = &self;
		let allowed = match approval {
			Approval::Ask => {
				let prompt = native::GrantPrompt {
					title: request.session_title.chars().take(200).collect(),
					project: request.project,
					server: request.server.clone(),
					account: account(),
				};
				let is_open = || machine.with(|pc| pc.pending.contains(&request.grant_id));
				native::consent(&prompt, request.expires_at, &is_open) && now_ms() < request.expires_at
			}
			Approval::Always => true,
		};
		machine.with(|pc| {
			if !pc.pending.remove(&request.grant_id) || !allowed {
				return false;
			}
			pc.end_runs(Some(&request.session_id));
			pc.grants.insert(
				request.session_id.clone(),
				Grant { id: request.grant_id.clone(), granted_at: now_ms() },
			);
			true
		})
	}
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Operation {
	Shell {
		command: String,
		cwd: String,
		#[serde(rename = "timeoutMs")]
		timeout_ms: u64,
	},
	Read {
		path: String,
		offset: Option<usize>,
		limit: Option<usize>,
	},
	Write {
		path: String,
		content: String,
	},
	Edit {
		path: String,
		#[serde(rename = "oldText")]
		old_text: String,
		#[serde(rename = "newText")]
		new_text: String,
		#[serde(rename = "replaceAll", default)]
		replace_all: bool,
	},
	#[serde(rename = "copy-read")]
	CopyRead {
		path: String,
		offset: u64,
		length: usize,
	},
	#[serde(rename = "copy-open", rename_all = "camelCase")]
	CopyOpen {
		copy_id: String,
		path: String,
		size: u64,
	},
	#[serde(rename = "copy-write", rename_all = "camelCase")]
	CopyWrite {
		copy_id: String,
		offset: u64,
		data: String,
	},
	#[serde(rename = "copy-finish", rename_all = "camelCase")]
	CopyFinish {
		copy_id: String,
		sha256: String,
	},
	#[cfg(feature = "screen")]
	#[serde(untagged)]
	Screen(screen::Operation),
}

impl Operation {
	fn is_short(&self) -> bool {
		!matches!(
			self,
			Self::Shell { .. } | Self::Read { .. } | Self::Write { .. } | Self::Edit { .. }
		)
	}
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRequest {
	session_id: String,
	grant_id: String,
	request_id: String,
	operation: Operation,
}

/// An operation that holds one of this PC's slots until it is dropped.
pub struct Run {
	request: RunRequest,
	control: Arc<RunControl>,
}

impl Drop for Run {
	fn drop(&mut self) {
		self.control.machine.with(|pc| pc.runs.remove(&self.request.request_id));
	}
}

impl Run {
	/// Blocks until the operation ends.
	pub fn execute(self, on_output: impl FnMut(String)) -> Value {
		let result =
			execute(&self.request.request_id, &self.request.operation, &self.control, on_output);
		// A change that landed before the cancel is reported as done, not as cancelled.
		if self.control.cancelled.load(Ordering::Acquire) && result["status"] != "ok" {
			json!({ "status": "cancelled" })
		} else {
			result
		}
	}
}

pub fn pick_folder(owner: isize) -> Option<String> {
	native::pick_folder(owner)
}

fn execute(
	request_id: &str,
	operation: &Operation,
	control: &RunControl,
	on_output: impl FnMut(String),
) -> Value {
	match operation {
		Operation::Shell { command, cwd, timeout_ms } => {
			if !is_drive_path(cwd) || command.is_empty() {
				return json!({ "status": "failed" });
			}
			native::shell(request_id, command, Path::new(cwd), *timeout_ms, control, on_output)
		}
		Operation::Read { path, offset, limit } => {
			file_result(read(Path::new(path), offset.unwrap_or(1), limit.unwrap_or(DEFAULT_READ_LINES)))
		}
		Operation::Write { path, content } => file_result(write(Path::new(path), content, control)),
		Operation::Edit { path, old_text, new_text, replace_all } => {
			file_result(edit(Path::new(path), old_text, new_text, *replace_all, control))
		}
		Operation::CopyRead { path, offset, length } => {
			file_result(copy::read(Path::new(path), *offset, *length))
		}
		Operation::CopyOpen { copy_id, path, size } => {
			file_result(copy::open(copy_id, Path::new(path), *size, control))
		}
		Operation::CopyWrite { copy_id, offset, data } => {
			file_result(copy::write(copy_id, *offset, data, control))
		}
		Operation::CopyFinish { copy_id, sha256 } => {
			file_result(copy::finish(copy_id, sha256, control))
		}
		#[cfg(feature = "screen")]
		Operation::Screen(operation) => file_result(screen::execute(operation, control)),
	}
}

fn file_result(result: Result<Value, String>) -> Value {
	result.unwrap_or_else(|message| {
		json!({ "status": "error", "message": message.chars().take(MAX_MESSAGE_CHARS).collect::<String>() })
	})
}

/// Change a file only while the run still holds its grant. Revoking takes the same lock,
/// so it lands wholly before or after the change.
fn unless_cancelled(control: &RunControl, change: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
	control.machine.with(|_| {
		if control.cancelled.load(Ordering::Acquire) {
			Err("Cancelled before the change was made.".to_owned())
		} else {
			change()
		}
	})
}

fn read(path: &Path, offset: usize, limit: usize) -> Result<Value, String> {
	let shown = path.display();
	if !is_drive_path(&path.to_string_lossy()) || offset == 0 || limit == 0 {
		return Err(format!("Cannot read {shown}."));
	}
	let metadata = std::fs::metadata(path).map_err(|error| format!("Cannot read {shown}: {error}"))?;
	let text = if metadata.is_dir() {
		let mut entries: Vec<String> = std::fs::read_dir(path)
			.map_err(|error| format!("Cannot list {shown}: {error}"))?
			.filter_map(Result::ok)
			.map(|entry| {
				let name = entry.file_name().to_string_lossy().into_owned();
				if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
					format!("{name}\\")
				} else {
					name
				}
			})
			.collect();
		entries.sort_by_key(|name| name.to_lowercase());
		entries.join("\n")
	} else {
		if metadata.len() > MAX_READ_BYTES {
			return Err(format!("{shown} is {} bytes, too large to read.", metadata.len()));
		}
		let bytes = std::fs::read(path).map_err(|error| format!("Cannot read {shown}: {error}"))?;
		if bytes.iter().take(8 * 1024).any(|&byte| byte == 0) {
			return Err(format!("{shown} looks like a binary file."));
		}
		String::from_utf8_lossy(&bytes).into_owned()
	};
	let (content, total_lines, truncated) = window_lines(&text, offset, limit, READ_CHARS);
	Ok(json!({
		"status": "ok",
		"op": "read",
		"content": content,
		"totalLines": total_lines,
		"truncated": truncated,
	}))
}

fn write(path: &Path, content: &str, control: &RunControl) -> Result<Value, String> {
	let shown = path.display();
	if !is_drive_path(&path.to_string_lossy()) {
		return Err(format!("Cannot write {shown}."));
	}
	unless_cancelled(control, || {
		if let Some(parent) = path.parent() {
			std::fs::create_dir_all(parent)
				.map_err(|error| format!("Cannot create {}: {error}", parent.display()))?;
		}
		std::fs::write(path, content).map_err(|error| format!("Cannot write {shown}: {error}"))
	})?;
	Ok(json!({ "status": "ok", "op": "write", "bytes": content.len() }))
}

fn edit(
	path: &Path,
	old_text: &str,
	new_text: &str,
	replace_all: bool,
	control: &RunControl,
) -> Result<Value, String> {
	let shown = path.display();
	if !is_drive_path(&path.to_string_lossy()) {
		return Err(format!("Cannot edit {shown}."));
	}
	let mut count = 0;
	unless_cancelled(control, || {
		let bytes = std::fs::read(path).map_err(|error| format!("Cannot read {shown}: {error}"))?;
		let text = String::from_utf8(bytes).map_err(|_| format!("{shown} is not UTF-8 text."))?;
		let (next, replacements) = apply_edit(&text, old_text, new_text, replace_all)
			.map_err(|error| format!("{error} in {shown}"))?;
		std::fs::write(path, next).map_err(|error| format!("Cannot write {shown}: {error}"))?;
		count = replacements;
		Ok(())
	})?;
	Ok(json!({ "status": "ok", "op": "edit", "replacements": count }))
}

/// Replace exact text. A file with CRLF endings also matches text written with LF.
fn apply_edit(
	text: &str,
	old_text: &str,
	new_text: &str,
	replace_all: bool,
) -> Result<(String, usize), String> {
	let crlf = |value: &str| value.replace("\r\n", "\n").replace('\n', "\r\n");
	let (old, new) = if text.contains(old_text) || !text.contains("\r\n") {
		(old_text.to_owned(), new_text.to_owned())
	} else {
		(crlf(old_text), crlf(new_text))
	};
	match text.matches(old.as_str()).count() {
		0 => Err("oldText was not found".into()),
		1 => Ok((text.replacen(old.as_str(), &new, 1), 1)),
		count if replace_all => Ok((text.replace(old.as_str(), &new), count)),
		count => Err(format!("oldText matches {count} times; include more context or set replaceAll")),
	}
}

/// The requested lines, capped at `max_chars`, with the file's line count.
fn window_lines(text: &str, offset: usize, limit: usize, max_chars: usize) -> (String, usize, bool) {
	let lines: Vec<&str> = text.lines().collect();
	let total = lines.len();
	let start = (offset - 1).min(total);
	let end = start.saturating_add(limit).min(total);
	let mut content = String::new();
	let mut units = 0;
	let mut truncated = start > 0 || end < total;
	// Counted in UTF-16 units, as the protocol measures the result.
	for (index, line) in lines[start..end].iter().enumerate() {
		let separator = usize::from(index > 0);
		let length = line.encode_utf16().count();
		if units + separator + length > max_chars {
			truncated = true;
			if index == 0 {
				let mut taken = 0;
				content = line
					.chars()
					.take_while(|character| {
						taken += character.len_utf16();
						taken <= max_chars
					})
					.collect();
			}
			break;
		}
		if index > 0 {
			content.push('\n');
		}
		content.push_str(line);
		units += separator + length;
	}
	(content, total, truncated)
}

/// An absolute drive path, as the protocol accepts: `C:\...`, never a share.
fn is_drive_path(path: &str) -> bool {
	let bytes = path.as_bytes();
	bytes.len() >= 3
		&& path.chars().count() <= MAX_PATH_CHARS
		&& bytes[0].is_ascii_alphabetic()
		&& bytes[1] == b':'
		&& bytes[2] == b'\\'
		&& !path.contains('\0')
}

fn is_uuid(id: &str) -> bool {
	id.len() == 36
		&& id.bytes().enumerate().all(|(index, byte)| match index {
			8 | 13 | 18 | 23 => byte == b'-',
			_ => byte.is_ascii_hexdigit(),
		})
}

fn now_ms() -> u64 {
	std::time::SystemTime::now()
		.duration_since(std::time::UNIX_EPOCH)
		.map_or(0, |elapsed| elapsed.as_millis() as u64)
}

/// The last `limit` bytes of a stream, and whether anything before them was dropped.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
struct Tail {
	bytes: Vec<u8>,
	limit: usize,
	truncated: bool,
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
impl Tail {
	fn new(limit: usize) -> Self {
		Self { bytes: Vec::new(), limit, truncated: false }
	}

	fn push(&mut self, chunk: &[u8]) {
		self.bytes.extend_from_slice(chunk);
		if self.bytes.len() > self.limit {
			let drop = self.bytes.len() - self.limit;
			self.bytes.drain(..drop);
			self.truncated = true;
		}
	}

	fn text(&self) -> String {
		// A cut can land inside a character; start at the next whole one.
		let start = if self.truncated {
			self.bytes.iter().take(3).take_while(|&&byte| byte & 0xC0 == 0x80).count()
		} else {
			0
		};
		String::from_utf8_lossy(&self.bytes[start..]).into_owned()
	}
}

/// Decodes UTF-8 that arrives in pieces, holding back a character split across two.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
#[derive(Default)]
struct Utf8Stream {
	carry: Vec<u8>,
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
impl Utf8Stream {
	fn push(&mut self, bytes: &[u8]) -> String {
		self.carry.extend_from_slice(bytes);
		let complete = self.carry.len() - incomplete_suffix(&self.carry);
		let text = String::from_utf8_lossy(&self.carry[..complete]).into_owned();
		self.carry.drain(..complete);
		text
	}

	fn finish(&mut self) -> String {
		let text = String::from_utf8_lossy(&self.carry).into_owned();
		self.carry.clear();
		text
	}
}

fn incomplete_suffix(bytes: &[u8]) -> usize {
	for back in 1..=bytes.len().min(3) {
		let byte = bytes[bytes.len() - back];
		if byte & 0xC0 == 0x80 {
			continue;
		}
		let needed = match byte {
			0xF0.. => 4,
			0xE0.. => 3,
			0xC0.. => 2,
			_ => 1,
		};
		return if needed > back { back } else { 0 };
	}
	0
}

/// Runs the script file so multi-line commands parse as a whole, and reports a native
/// command's exit code rather than PowerShell's own.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn wrapper(script: &Path) -> String {
	let path = script.to_string_lossy().replace('\'', "''");
	format!(
		"$ProgressPreference = 'SilentlyContinue'\n\
		 [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false\n\
		 $OutputEncoding = [Console]::OutputEncoding\n\
		 $global:LASTEXITCODE = 0\n\
		 & '{path}'\n\
		 if ($LASTEXITCODE) {{ exit $LASTEXITCODE }}\n\
		 if (-not $?) {{ exit 1 }}\n"
	)
}

#[cfg(windows)]
mod native {
	use super::{json, now_ms, wrapper, RunControl, Tail, Utf8Stream, Value};
	use std::ffi::OsString;
	use std::io::Read;
	use std::os::windows::{ffi::OsStringExt, io::AsRawHandle, process::CommandExt};
	use std::path::{Path, PathBuf};
	use std::process::{Command, Stdio};
	use std::sync::atomic::Ordering;
	use std::sync::{mpsc, Mutex};
	use std::time::{Duration, Instant};
	use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, HWND};
	use windows_sys::Win32::System::Com::{CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED};
	use windows_sys::Win32::System::Diagnostics::ToolHelp::{
		CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
	};
	use windows_sys::Win32::System::JobObjects::{
		AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
		SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
		JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
	};
	use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
	use windows_sys::Win32::System::Threading::{
		OpenThread, ResumeThread, CREATE_NO_WINDOW, CREATE_SUSPENDED, THREAD_SUSPEND_RESUME,
	};
	#[cfg(not(test))]
	use windows_sys::Win32::UI::Controls::TaskDialogIndirect;
	use windows_sys::Win32::UI::Controls::{
		TASKDIALOGCONFIG, TASKDIALOG_BUTTON, TDF_CALLBACK_TIMER, TDM_CLICK_BUTTON,
		TDN_CREATED, TDN_TIMER, TD_WARNING_ICON,
	};
	use windows_sys::Win32::UI::Shell::{
		IsUserAnAdmin, SHBrowseForFolderW, SHGetPathFromIDListW, BIF_NEWDIALOGSTYLE, BIF_RETURNONLYFSDIRS, BROWSEINFOW,
	};
	use windows_sys::Win32::UI::WindowsAndMessaging::{
		SendMessageW, SetWindowPos, HWND_TOPMOST, IDCANCEL, SWP_NOMOVE, SWP_NOSIZE,
	};

	/// Windows only has the real one for a program with our manifest, and would not start the tests.
	#[cfg(test)]
	#[allow(non_snake_case)]
	unsafe fn TaskDialogIndirect(
		_: *const TASKDIALOGCONFIG,
		_: *mut i32,
		_: *mut i32,
		_: *mut windows_sys::core::BOOL,
	) -> i32 {
		-1
	}

	const OUTPUT_TAIL: usize = 64 * 1024;
	const FLUSH_BYTES: usize = 8 * 1024;
	const FLUSH_INTERVAL: Duration = Duration::from_millis(200);
	const POLL: Duration = Duration::from_millis(100);
	/// Background processes can hold the pipes open after the command itself exits.
	const DRAIN_GRACE: Duration = Duration::from_millis(500);
	const ALLOW: i32 = 100;

	pub(super) struct GrantPrompt {
		pub(super) title: String,
		pub(super) project: bool,
		pub(super) server: String,
		pub(super) account: String,
	}

	/// One question at a time, whichever server asks.
	static DIALOG: Mutex<()> = Mutex::new(());

	/// The time ran out, or whoever asked no longer waits.
	struct Question<'a> {
		expires_at: u64,
		is_open: &'a dyn Fn() -> bool,
	}

	impl Question<'_> {
		fn is_over(&self) -> bool {
			now_ms() >= self.expires_at || !(self.is_open)()
		}
	}

	unsafe extern "system" fn dialog_callback(
		hwnd: HWND,
		event: u32,
		_: usize,
		_: isize,
		question: isize,
	) -> i32 {
		// Windows opens a dialog of a program without a window behind the others.
		if event as i32 == TDN_CREATED {
			unsafe {
				SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
			}
		}
		if matches!(event as i32, TDN_CREATED | TDN_TIMER) {
			unsafe {
				if (*(question as *const Question)).is_over() {
					SendMessageW(hwnd, TDM_CLICK_BUTTON as u32, IDCANCEL as usize, 0);
				}
			}
		}
		0
	}

	fn wide(text: &str) -> Vec<u16> {
		text.encode_utf16().chain([0]).collect()
	}

	/// One approval for the whole session or project. Deny is the default and what a timeout picks.
	pub(super) fn consent(prompt: &GrantPrompt, expires_at: u64, is_open: &dyn Fn() -> bool) -> bool {
		let Ok(_open) = DIALOG.lock() else { return false };
		let question = Question { expires_at, is_open };
		if question.is_over() || expires_at - now_ms() > super::MAX_GRANT_WINDOW_MS {
			return false;
		}
		let window_title = wide("mica");
		let (kind, who, scope, allow) = if prompt.project {
			(
				"the project ",
				"Agents",
				"in any conversation of this project",
				"Allow for this project",
			)
		} else {
			("", "An agent", "during this session", "Allow for this session")
		};
		let instruction =
			wide(&format!("Let {kind}\u{201c}{}\u{201d} work on this PC?", prompt.title));
		let administrator = if unsafe { IsUserAnAdmin() } != 0 {
			"That includes actions that need administrator rights."
		} else {
			"Actions that need administrator rights still show a Windows prompt."
		};
		let content = wide(&format!(
			"{who} from {} will run PowerShell commands and change files as {}, without asking again {scope}. It can do anything this Windows account can do. {administrator}",
			prompt.server, prompt.account,
		));
		let allow = wide(allow);
		let deny = wide("Deny");
		let buttons = [
			TASKDIALOG_BUTTON { nButtonID: ALLOW, pszButtonText: allow.as_ptr() },
			TASKDIALOG_BUTTON { nButtonID: IDCANCEL, pszButtonText: deny.as_ptr() },
		];
		let mut config: TASKDIALOGCONFIG = unsafe { std::mem::zeroed() };
		config.cbSize = std::mem::size_of::<TASKDIALOGCONFIG>() as u32;
		config.dwFlags = TDF_CALLBACK_TIMER;
		config.pszWindowTitle = window_title.as_ptr();
		config.Anonymous1.pszMainIcon = TD_WARNING_ICON;
		config.pszMainInstruction = instruction.as_ptr();
		config.pszContent = content.as_ptr();
		config.cButtons = buttons.len() as u32;
		config.pButtons = buttons.as_ptr();
		config.nDefaultButton = IDCANCEL;
		config.pfCallback = Some(dialog_callback);
		config.lpCallbackData = &raw const question as isize;
		let mut button = 0;
		let hr = unsafe {
			TaskDialogIndirect(&config, &mut button, std::ptr::null_mut(), std::ptr::null_mut())
		};
		hr >= 0 && button == ALLOW && !question.is_over()
	}

	pub(super) fn pick_folder(owner: isize) -> Option<String> {
		unsafe {
			let initialized = CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32) >= 0;
			let title = wide("Choose a folder");
			let mut info: BROWSEINFOW = std::mem::zeroed();
			info.hwndOwner = owner as HWND;
			info.lpszTitle = title.as_ptr();
			info.ulFlags = BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE;
			let list = SHBrowseForFolderW(&info);
			let mut path = None;
			if !list.is_null() {
				let mut buffer = [0u16; 1024];
				if SHGetPathFromIDListW(list, buffer.as_mut_ptr()) != 0 {
					let length = buffer.iter().position(|&unit| unit == 0).unwrap_or(0);
					path = Some(String::from_utf16_lossy(&buffer[..length]));
				}
				CoTaskMemFree(list as *const _);
			}
			if initialized {
				CoUninitialize();
			}
			path.filter(|path| super::is_drive_path(path))
		}
	}

	/// Kills every process the command started when timed out or cancelled, and when this
	/// program itself is killed. A server it started in the background outlives a command
	/// that finished normally.
	struct Job(HANDLE);
	unsafe impl Send for Job {}

	impl Job {
		fn end_with_this_program(&self, end: bool) {
			let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
			if end {
				limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
			}
			unsafe {
				SetInformationJobObject(
					self.0,
					JobObjectExtendedLimitInformation,
					(&raw const limits).cast(),
					std::mem::size_of_val(&limits) as u32,
				);
			}
		}

		fn terminate(&self) {
			unsafe {
				TerminateJobObject(self.0, 1);
			}
		}
	}

	impl Drop for Job {
		fn drop(&mut self) {
			unsafe {
				CloseHandle(self.0);
			}
		}
	}

	fn powershell_path() -> Option<PathBuf> {
		let mut directory = [0u16; 260];
		let length =
			unsafe { GetSystemDirectoryW(directory.as_mut_ptr(), directory.len() as u32) } as usize;
		if length == 0 || length >= directory.len() {
			return None;
		}
		Some(PathBuf::from(OsString::from_wide(&directory[..length])).join(r"WindowsPowerShell\v1.0\powershell.exe"))
	}

	/// Resume a process started suspended. std hands back no thread handle, so find its
	/// threads; a new process has only its main thread.
	fn resume(pid: u32) -> bool {
		let mut resumed = false;
		unsafe {
			let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
			if snapshot.is_null() || snapshot as isize == -1 {
				return false;
			}
			let mut entry: THREADENTRY32 = std::mem::zeroed();
			entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
			let mut more = Thread32First(snapshot, &mut entry) != 0;
			while more {
				if entry.th32OwnerProcessID == pid {
					let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
					if !thread.is_null() {
						resumed |= ResumeThread(thread) != u32::MAX;
						CloseHandle(thread);
					}
				}
				more = Thread32Next(snapshot, &mut entry) != 0;
			}
			CloseHandle(snapshot);
		}
		resumed
	}

	fn failed(message: String) -> Value {
		json!({ "status": "error", "message": message })
	}

	pub(super) fn shell(
		request_id: &str,
		command: &str,
		cwd: &Path,
		timeout_ms: u64,
		control: &RunControl,
		mut send: impl FnMut(String),
	) -> Value {
		if !cwd.is_dir() {
			return failed(format!("The folder {} does not exist on this PC.", cwd.display()));
		}
		let Some(powershell) = powershell_path() else { return json!({ "status": "failed" }) };
		let directory = std::env::temp_dir().join("mica");
		let script = directory.join(format!("{request_id}.ps1"));
		let outer = directory.join(format!("{request_id}-run.ps1"));
		// The BOM is how Windows PowerShell 5.1 knows a script is UTF-8.
		let save = |path: &Path, text: &str| std::fs::write(path, format!("\u{FEFF}{text}"));
		let saved = std::fs::create_dir_all(&directory)
			.and_then(|()| save(&script, command))
			.and_then(|()| save(&outer, &wrapper(&script)));
		let result = if saved.is_ok() {
			run(&powershell, &outer, cwd, timeout_ms, control, &mut send)
		} else {
			json!({ "status": "failed" })
		};
		let _ = std::fs::remove_file(&script);
		let _ = std::fs::remove_file(&outer);
		result
	}

	fn run(
		powershell: &Path,
		script: &Path,
		cwd: &Path,
		timeout_ms: u64,
		control: &RunControl,
		send: &mut impl FnMut(String),
	) -> Value {
		let started = Instant::now();
		let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
		if job.is_null() {
			return json!({ "status": "failed" });
		}
		let job = Job(job);
		job.end_with_this_program(true);
		let child = Command::new(powershell)
			// Given as -EncodedCommand, it would print its errors as XML.
			.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"])
			.arg(script)
			.env("PATH", crate::user::path())
			.current_dir(cwd)
			// Suspended until it is in the job, so nothing it starts can escape a kill.
			.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
			.stdin(Stdio::null())
			.stdout(Stdio::piped())
			.stderr(Stdio::piped())
			.spawn();
		let Ok(mut child) = child else { return json!({ "status": "failed" }) };
		let contained = unsafe { AssignProcessToJobObject(job.0, child.as_raw_handle() as HANDLE) } != 0;
		if !contained || !resume(child.id()) {
			let _ = child.kill();
			let _ = child.wait();
			return json!({ "status": "failed" });
		}
		let (sender, receiver) = mpsc::channel::<Vec<u8>>();
		let pipes: [Box<dyn Read + Send>; 2] = [
			Box::new(child.stdout.take().unwrap()),
			Box::new(child.stderr.take().unwrap()),
		];
		for mut pipe in pipes {
			let sender = sender.clone();
			let _ = std::thread::Builder::new().spawn(move || {
				let mut buffer = [0u8; 4096];
				while let Ok(read) = pipe.read(&mut buffer) {
					if read == 0 || sender.send(buffer[..read].to_vec()).is_err() {
						break;
					}
				}
			});
		}
		drop(sender);

		let deadline = started + Duration::from_millis(timeout_ms);
		let mut tail = Tail::new(OUTPUT_TAIL);
		let mut stream = Utf8Stream::default();
		let mut pending = String::new();
		let mut flushed = Instant::now();
		let mut exit: Option<Option<i32>> = None;
		let mut drain_until: Option<Instant> = None;
		let stopped = loop {
			if control.cancelled.load(Ordering::Acquire) {
				break Some("cancelled");
			}
			if exit.is_none() && Instant::now() >= deadline {
				break Some("timeout");
			}
			match receiver.recv_timeout(POLL) {
				Ok(bytes) => {
					tail.push(&bytes);
					pending.push_str(&stream.push(&bytes));
				}
				Err(mpsc::RecvTimeoutError::Disconnected) if exit.is_some() => break None,
				Err(_) => (),
			}
			if pending.len() >= FLUSH_BYTES || flushed.elapsed() >= FLUSH_INTERVAL {
				if !pending.is_empty() {
					send(std::mem::take(&mut pending));
				}
				flushed = Instant::now();
			}
			if exit.is_none() {
				match child.try_wait() {
					Ok(Some(status)) => {
						exit = Some(status.code());
						drain_until = Some(Instant::now() + DRAIN_GRACE);
					}
					Ok(None) => (),
					Err(_) => break Some("failed"),
				}
			}
			if drain_until.is_some_and(|until| Instant::now() >= until) {
				break None;
			}
		};
		if let Some(status) = stopped {
			job.terminate();
			let _ = child.wait();
			return json!({ "status": status });
		}
		job.end_with_this_program(false);
		pending.push_str(&stream.finish());
		if !pending.is_empty() {
			send(pending);
		}
		json!({
			"status": "ok",
			"op": "shell",
			"exitCode": exit.flatten(),
			"output": tail.text(),
			"truncated": tail.truncated,
			"durationMs": started.elapsed().as_millis() as u64,
		})
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn only_absolute_drive_paths_are_accepted() {
		assert!(is_drive_path(r"C:\Users\you"));
		assert!(is_drive_path(r"d:\"));
		for path in [r"\\server\share", "C:relative", "C:/x", "", "C:\\a\0b"] {
			assert!(!is_drive_path(path), "{path:?}");
		}
	}

	#[test]
	fn an_edit_must_match_once_unless_all_are_replaced() {
		assert_eq!(apply_edit("a b a", "b", "c", false), Ok(("a c a".into(), 1)));
		assert!(apply_edit("a b a", "a", "c", false).unwrap_err().contains("2 times"));
		assert_eq!(apply_edit("a b a", "a", "c", true), Ok(("c b c".into(), 2)));
		assert!(apply_edit("a", "x", "y", false).is_err());
	}

	#[test]
	fn an_lf_edit_matches_a_crlf_file_and_keeps_its_endings() {
		assert_eq!(
			apply_edit("one\r\ntwo\r\nthree", "one\ntwo", "1\n2", false),
			Ok(("1\r\n2\r\nthree".into(), 1)),
		);
	}

	#[test]
	fn a_read_window_reports_the_whole_file_and_what_it_left_out() {
		let text = "a\nb\nc\nd";
		assert_eq!(window_lines(text, 1, 10, 100), ("a\nb\nc\nd".into(), 4, false));
		assert_eq!(window_lines(text, 2, 2, 100), ("b\nc".into(), 4, true));
		assert_eq!(window_lines(text, 9, 2, 100), (String::new(), 4, true));
		assert_eq!(window_lines(text, 1, 10, 3), ("a\nb".into(), 4, true));
		assert_eq!(window_lines("\nb", 1, 10, 100), ("\nb".into(), 2, false));
		// Two UTF-16 units each, as the protocol counts them.
		assert_eq!(window_lines("😀😀😀", 1, 10, 5), ("😀😀".into(), 1, true));
	}

	#[test]
	fn the_tail_keeps_the_end_and_starts_on_a_whole_character() {
		let mut tail = Tail::new(5);
		tail.push("ab".as_bytes());
		tail.push("é!".as_bytes());
		assert_eq!((tail.text(), tail.truncated), ("abé!".into(), false));
		tail.push(b"x");
		assert_eq!((tail.text(), tail.truncated), ("bé!x".into(), true));
		tail.push(b"yz");
		assert_eq!(tail.text(), "!xyz");
	}

	#[test]
	fn a_character_split_across_reads_is_decoded_once_whole() {
		let mut stream = Utf8Stream::default();
		let bytes = "aé€😀".as_bytes();
		let mut out = String::new();
		for byte in bytes {
			out.push_str(&stream.push(&[*byte]));
		}
		out.push_str(&stream.finish());
		assert_eq!(out, "aé€😀");
		assert!(!out.contains('\u{FFFD}'));
	}

	#[test]
	fn the_wrapper_quotes_the_script_path() {
		let script = wrapper(Path::new(r"C:\Users\o'neil\x.ps1"));
		assert!(script.contains(r"& 'C:\Users\o''neil\x.ps1'"));
	}

	#[test]
	fn saved_settings_round_trip_without_an_absent_clone_folder() {
		let saved = r#"{"home":"C:\\Users\\a","roots":["D:\\src"]}"#;
		let settings: Settings = serde_json::from_str(saved).unwrap();
		assert!(settings.is_valid());
		assert_eq!(serde_json::to_string(&settings).unwrap(), saved);
	}

	#[test]
	fn one_server_cannot_end_or_use_what_another_was_given() {
		let (own, other) = (Machine::new(Settings::default()), Machine::new(Settings::default()));
		let id = "00000000-0000-4000-8000-000000000001";
		let request = || GrantRequest {
			session_id: "s".into(),
			grant_id: id.into(),
			session_title: "Build".into(),
			project: false,
			expires_at: u64::MAX,
			server: "a.example".into(),
		};
		assert!(own.request_grant(request()).unwrap().unwrap().resolve(Approval::Always));
		let run = || {
			let operation = Operation::Read { path: "C:\\".into(), offset: None, limit: None };
			RunRequest { session_id: "s".into(), grant_id: id.into(), request_id: id.into(), operation }
		};
		assert!(other.begin_run(run()).unwrap().is_err());
		let held = own.begin_run(run()).unwrap().unwrap();
		other.cancel(id);
		other.end_grant("s", id);
		other.end_all_grants();
		assert!(!held.control.cancelled.load(Ordering::Acquire));
		assert!(!own.is_idle());
		own.end_all_grants();
		assert!(held.control.cancelled.load(Ordering::Acquire));
		drop(held);
		assert!(own.is_idle());
	}
}
