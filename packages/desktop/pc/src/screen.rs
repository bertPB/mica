//! Operating this machine's screen, with agent-desktop as the driver.
//!
//! Only `mica-runner` is built with this. The desktop app has no code for it, so that agents
//! cannot take over the screen of the person who uses it. The runner offers it only where
//! `Setup-MicaVm.ps1` put the driver: a folder that takes an administrator to write to.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use base64::prelude::{Engine, BASE64_STANDARD};
use image::{codecs::jpeg::JpegEncoder, imageops::FilterType, DynamicImage, ImageFormat};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{is_drive_path, RunControl};

/// agent-desktop 1.4.1, as `Setup-MicaVm.ps1` installs it.
#[cfg(windows)]
const DRIVER_SHA256: &str = "48a53a92809ea506985ae67d3961327474670964899307e0657ca65ae811192c";
const DRIVER_LIMIT: Duration = Duration::from_secs(60);
/// A driver that is stopped halfway leaves a mouse button or a key down, so it may finish first.
const DRIVER_GRACE: Duration = Duration::from_secs(8);
/// The most the protocol lets a result carry.
const MAX_OUTPUT: u64 = 2 * 1024 * 1024;
/// Above this a picture holds photos or gradients, which PNG stores badly.
const MAX_PNG: usize = 400 * 1024;
const HOME_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);

static READY: AtomicBool = AtomicBool::new(false);
/// One mouse and one keyboard.
static ACTING: Mutex<()> = Mutex::new(());

#[derive(Deserialize)]
pub(super) struct Region {
	x: i64,
	y: i64,
	width: u32,
	height: u32,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all_fields = "camelCase")]
pub(super) enum Operation {
	#[serde(rename = "screen-driver")]
	Driver { thread: String, args: Vec<String> },
	/// A window, or without one the whole screen. `region` is in the picture's own pixels.
	#[serde(rename = "screen-picture")]
	Picture { thread: String, window_id: Option<String>, region: Option<Region>, max_edge: u32 },
	#[serde(rename = "screen-start")]
	Start {
		path: String,
		#[serde(default)]
		args: Vec<String>,
		#[serde(default)]
		env: HashMap<String, String>,
		cwd: Option<String>,
	},
}

fn driver() -> Option<PathBuf> {
	Some(PathBuf::from(std::env::var_os("ProgramFiles")?).join(r"mica-screen").join("agent-desktop.exe"))
}

/// Whether this machine is one that agents may operate. Looks at the disk again on every call.
pub fn screen_ready() -> bool {
	let ready = driver().is_some_and(|path| is_pinned(&path));
	READY.store(ready, Ordering::Release);
	ready
}

#[cfg(windows)]
fn is_pinned(path: &Path) -> bool {
	std::fs::read(path).is_ok_and(|bytes| format!("{:x}", Sha256::digest(bytes)) == DRIVER_SHA256)
}

/// Tests bring a script of their own.
#[cfg(not(windows))]
fn is_pinned(path: &Path) -> bool {
	std::fs::read(path).is_ok_and(|bytes| !Sha256::digest(bytes).is_empty())
}

pub(super) fn execute(operation: &Operation, control: &RunControl) -> Result<Value, String> {
	if !READY.load(Ordering::Acquire) {
		return Err("The screen driver is not installed on this machine.".into());
	}
	match operation {
		Operation::Driver { thread, args } => {
			let output = run_driver(thread, args, control)?;
			Ok(json!({ "status": "ok", "op": "screen-driver", "output": output }))
		}
		Operation::Picture { thread, window_id, region, max_edge } => {
			picture(thread, window_id.as_deref(), region.as_ref(), *max_edge, control)
		}
		Operation::Start { path, args, env, cwd } => {
			if cwd.as_deref().is_some_and(|cwd| !is_drive_path(cwd) || !Path::new(cwd).is_dir()) {
				return Err("The folder to start in does not exist on this machine.".into());
			}
			start::start(path, args, env, cwd.as_deref())?;
			Ok(json!({ "status": "ok", "op": "screen-start" }))
		}
	}
}

/// The driver keeps the snapshots its refs point into here. Threads would evict each other's.
fn home_of(thread: &str) -> Result<PathBuf, String> {
	let named = !thread.is_empty()
		&& thread.len() <= 128
		&& thread.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'));
	let base = std::env::var_os("LOCALAPPDATA").filter(|_| named).ok_or("Invalid thread")?;
	let homes = PathBuf::from(base).join("mica-runner").join("screen");
	let home = homes.join(thread);
	if !home.is_dir() {
		std::fs::create_dir_all(&home).map_err(|error| format!("Cannot use {}: {error}", home.display()))?;
		for old in std::fs::read_dir(&homes).into_iter().flatten().flatten() {
			let modified = old.metadata().and_then(|metadata| metadata.modified());
			if modified.is_ok_and(|at| SystemTime::now().duration_since(at).is_ok_and(|age| age > HOME_AGE)) {
				let _ = std::fs::remove_dir_all(old.path());
			}
		}
	}
	Ok(home)
}

/// One call of the driver. It prints a JSON envelope, also when it fails.
fn run_driver(thread: &str, args: &[String], control: &RunControl) -> Result<String, String> {
	let home = home_of(thread)?;
	let acting = args.iter().any(|arg| arg == "--headed");
	let _turn = acting.then(|| ACTING.lock().unwrap_or_else(|poisoned| poisoned.into_inner()));
	if control.cancelled.load(Ordering::Acquire) {
		return Err("Cancelled.".into());
	}
	let mut command = Command::new(driver().ok_or("The screen driver is gone.")?);
	command
		.args(args)
		.env("AGENT_DESKTOP_HOME", &home)
		.stdin(Stdio::null())
		.stdout(Stdio::piped())
		.stderr(Stdio::null());
	#[cfg(windows)]
	std::os::windows::process::CommandExt::creation_flags(
		&mut command,
		windows_sys::Win32::System::Threading::CREATE_NO_WINDOW,
	);
	let mut child = command.spawn().map_err(|error| format!("The screen driver did not start: {error}"))?;
	let mut pipe = child.stdout.take().unwrap().take(MAX_OUTPUT + 1);
	let (sender, printed) = mpsc::channel();
	std::thread::spawn(move || {
		let mut output = Vec::new();
		let _ = pipe.read_to_end(&mut output);
		let _ = sender.send(output);
	});
	let mut until = Instant::now() + DRIVER_LIMIT;
	let mut stopping = false;
	let output = loop {
		if !stopping && control.cancelled.load(Ordering::Acquire) {
			stopping = true;
			until = until.min(Instant::now() + if acting { DRIVER_GRACE } else { Duration::ZERO });
		}
		match printed.recv_timeout(Duration::from_millis(50)) {
			Ok(output) => break output,
			Err(_) if Instant::now() < until => {}
			Err(_) => {
				let _ = child.kill();
				let _ = child.wait();
				return Err("The screen driver did not answer in time.".into());
			}
		}
	};
	if output.len() as u64 > MAX_OUTPUT {
		let _ = child.kill();
		let _ = child.wait();
		return Err("This window has too many elements to read. Look at a picture of it.".into());
	}
	let _ = child.wait();
	String::from_utf8(output).map_err(|_| "The screen driver answered with something unreadable.".into())
}

fn picture(
	thread: &str,
	window_id: Option<&str>,
	region: Option<&Region>,
	max_edge: u32,
	control: &RunControl,
) -> Result<Value, String> {
	let file = home_of(thread)?.join("picture.png");
	let _ = std::fs::remove_file(&file);
	let mut args = vec!["screenshot".to_owned()];
	match window_id {
		Some(id) => args.extend(["--window-id".into(), id.into()]),
		None => args.extend(["--screen".into(), "0".into()]),
	}
	args.push(file.to_string_lossy().into_owned());
	let answer = run_driver(thread, &args, control)?;
	let taken = std::fs::read(&file);
	let _ = std::fs::remove_file(&file);
	let Ok(png) = taken else {
		let answer: Value = serde_json::from_str(&answer).unwrap_or_default();
		return Err(answer["error"]["message"].as_str().unwrap_or("The picture was not taken.").into());
	};
	let failed = |error: image::ImageError| format!("The picture cannot be used: {error}");
	let mut image = image::load_from_memory_with_format(&png, ImageFormat::Png).map_err(failed)?;
	if let Some(region) = region {
		image = crop(&image, region)?;
	}
	let cropped = image.width().max(image.height());
	if cropped > max_edge.max(1) {
		image = image.resize(max_edge.max(1), max_edge.max(1), FilterType::CatmullRom);
	}
	let mut data = std::io::Cursor::new(Vec::new());
	let mut mime = "image/png";
	image.to_rgb8().write_to(&mut data, ImageFormat::Png).map_err(failed)?;
	if data.get_ref().len() > MAX_PNG {
		data = std::io::Cursor::new(Vec::new());
		mime = "image/jpeg";
		image.to_rgb8().write_with_encoder(JpegEncoder::new_with_quality(&mut data, 85)).map_err(failed)?;
	}
	Ok(json!({
		"status": "ok",
		"op": "screen-picture",
		"data": BASE64_STANDARD.encode(data.into_inner()),
		"mimeType": mime,
		"width": image.width(),
		"height": image.height(),
	}))
}

/// What of `region` is in the picture.
fn crop(image: &DynamicImage, region: &Region) -> Result<DynamicImage, String> {
	let span = |start: i64, length: u32, limit: u32| {
		let from = start.clamp(0, limit.into());
		let to = (start + i64::from(length)).clamp(from, limit.into());
		(from as u32, (to - from) as u32)
	};
	let (x, width) = span(region.x, region.width, image.width());
	let (y, height) = span(region.y, region.height, image.height());
	if width == 0 || height == 0 {
		return Err("That part is outside the picture.".into());
	}
	Ok(image.crop_imm(x, y, width, height))
}

/// Quotes as the C runtime takes a command line apart again.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn quoted(arg: &str) -> String {
	if !arg.is_empty() && !arg.contains([' ', '\t', '\n', '"']) {
		return arg.to_owned();
	}
	let mut quoted = String::from('"');
	let mut slashes = 0;
	for character in arg.chars() {
		match character {
			'\\' => slashes += 1,
			'"' => {
				quoted.push_str(&"\\".repeat(slashes + 1));
				slashes = 0;
			}
			_ => slashes = 0,
		}
		quoted.push(character);
	}
	quoted.push_str(&"\\".repeat(slashes));
	quoted.push('"');
	quoted
}

#[cfg(not(windows))]
mod start {
	use std::collections::HashMap;

	pub(super) fn start(
		path: &str,
		args: &[String],
		env: &HashMap<String, String>,
		cwd: Option<&str>,
	) -> Result<(), String> {
		eprintln!("start: {path} {args:?} {env:?} {cwd:?}");
		Ok(())
	}
}

#[cfg(windows)]
mod start {
	use super::quoted;
	use std::collections::{BTreeMap, HashMap};
	use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, HANDLE};
	use windows_sys::Win32::Security::{
		DuplicateTokenEx, SecurityImpersonation, TokenPrimary, TOKEN_ADJUST_DEFAULT, TOKEN_ADJUST_SESSIONID,
		TOKEN_ASSIGN_PRIMARY, TOKEN_DUPLICATE, TOKEN_QUERY,
	};
	use windows_sys::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock};
	use windows_sys::Win32::System::Threading::{
		CreateProcessWithTokenW, OpenProcess, OpenProcessToken, CREATE_UNICODE_ENVIRONMENT,
		PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION, STARTUPINFOW,
	};
	use windows_sys::Win32::UI::WindowsAndMessaging::{GetShellWindow, GetWindowThreadProcessId};

	struct Handle(HANDLE);
	impl Drop for Handle {
		fn drop(&mut self) {
			unsafe {
				CloseHandle(self.0);
			}
		}
	}

	fn wide(text: &str) -> Vec<u16> {
		text.encode_utf16().chain([0]).collect()
	}

	/// The rights File Explorer runs with. This program is elevated, and Windows lets no file be
	/// dragged from Explorer into an elevated app.
	fn explorers_token() -> Option<Handle> {
		unsafe {
			let mut id = 0;
			GetWindowThreadProcessId(GetShellWindow(), &mut id);
			let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, id);
			if process.is_null() {
				return None;
			}
			let process = Handle(process);
			let mut token = std::ptr::null_mut();
			if OpenProcessToken(process.0, TOKEN_DUPLICATE, &mut token) == 0 {
				return None;
			}
			let token = Handle(token);
			let mut own = std::ptr::null_mut();
			let access = TOKEN_QUERY
				| TOKEN_DUPLICATE
				| TOKEN_ASSIGN_PRIMARY
				| TOKEN_ADJUST_DEFAULT
				| TOKEN_ADJUST_SESSIONID;
			(DuplicateTokenEx(token.0, access, std::ptr::null(), SecurityImpersonation, TokenPrimary, &mut own) != 0)
				.then(|| Handle(own))
		}
	}

	/// The user's own variables with `extra` on top, as Windows wants them: sorted, without case.
	fn environment(token: &Handle, extra: &HashMap<String, String>) -> Option<Vec<u16>> {
		let mut variables = BTreeMap::new();
		unsafe {
			let mut block = std::ptr::null_mut();
			if CreateEnvironmentBlock(&mut block, token.0, 0) == 0 {
				return None;
			}
			let mut at = block as *const u16;
			while *at != 0 {
				let length = (0..).take_while(|&index| *at.add(index) != 0).count();
				let entry = String::from_utf16_lossy(std::slice::from_raw_parts(at, length));
				// A name can start with "=": that is how Windows keeps the folder of each drive.
				if let Some(split) = entry.char_indices().skip(1).find(|&(_, c)| c == '=').map(|(at, _)| at) {
					variables.insert(entry[..split].to_uppercase(), entry.clone());
				}
				at = at.add(length + 1);
			}
			DestroyEnvironmentBlock(block);
		}
		for (name, value) in extra {
			variables.insert(name.to_uppercase(), format!("{name}={value}"));
		}
		Some(variables.values().flat_map(|entry| wide(entry)).chain([0]).collect())
	}

	/// Starts a program. Anything else, such as a document, a shortcut or `ms-settings:`, goes to
	/// Explorer, which knows what opens it.
	pub(super) fn start(
		path: &str,
		args: &[String],
		env: &HashMap<String, String>,
		cwd: Option<&str>,
	) -> Result<(), String> {
		let token = explorers_token().ok_or("File Explorer is not running, so nothing can be started as the user.")?;
		let environment = environment(&token, env).ok_or("The user's environment cannot be read.")?;
		let name = path.rsplit(['\\', '/']).next().unwrap_or(path);
		let program = path.to_ascii_lowercase().ends_with(".exe") || !name.contains(['.', ':']);
		let words = (!program).then_some("explorer.exe").into_iter().chain([path]);
		let line: Vec<String> = words.chain(args.iter().map(String::as_str)).map(quoted).collect();
		let mut line = wide(&line.join(" "));
		let cwd = cwd.map(wide);
		unsafe {
			let mut startup: STARTUPINFOW = std::mem::zeroed();
			startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
			let mut process: PROCESS_INFORMATION = std::mem::zeroed();
			let started = CreateProcessWithTokenW(
				token.0,
				0,
				std::ptr::null(),
				line.as_mut_ptr(),
				CREATE_UNICODE_ENVIRONMENT,
				environment.as_ptr().cast(),
				cwd.as_ref().map_or(std::ptr::null(), |cwd| cwd.as_ptr()),
				&startup,
				&mut process,
			);
			if started == 0 {
				let error = std::io::Error::from_raw_os_error(GetLastError() as i32);
				return Err(format!("{path} did not start: {error}"));
			}
			CloseHandle(process.hThread);
			CloseHandle(process.hProcess);
		}
		Ok(())
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn arguments_are_quoted_as_windows_reads_them() {
		assert_eq!(quoted("plain"), "plain");
		assert_eq!(quoted(""), r#""""#);
		assert_eq!(quoted(r"C:\a b\"), r#""C:\a b\\""#);
		assert_eq!(quoted(r#"say "hi\""#), r#""say \"hi\\\"""#);
	}

	#[test]
	fn a_part_is_cut_to_what_the_picture_has() {
		let image = DynamicImage::new_rgb8(100, 50);
		let region = |x, y, width, height| Region { x, y, width, height };
		let cut = crop(&image, &region(-10, 40, 60, 60)).unwrap();
		assert_eq!((cut.width(), cut.height()), (50, 10));
		assert!(crop(&image, &region(100, 0, 10, 10)).is_err());
	}

	#[test]
	fn a_thread_cannot_name_a_folder_elsewhere() {
		for thread in ["", "..", "a/b", r"a\b", "C:"] {
			assert!(home_of(thread).is_err(), "{thread:?}");
		}
	}
}
