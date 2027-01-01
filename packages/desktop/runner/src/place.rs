//! Where the runner lives, and how it gets there, starts, is replaced and goes.
//!
//! There is one per Windows user. `Setup-MicaVm.ps1` uses the same place. The desktop app brings a
//! copy in its own folder, which only puts itself there and answers the app.

use std::fs::{self, Metadata};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use mica_pc::SignIn;

use crate::store::{Fact, Store};

/// Later in a newer one. See `build.rs`.
const BUILD: &str = env!("MICA_RUNNER_BUILD");
/// Says that uninstalling the desktop app removes the runner too.
const MARKER: &str = "installed-by-app";
const RUN_VALUE: &str = "ai.mica.runner";
/// A file that is being replaced is gone for an instant.
const GONE: u8 = 3;

pub fn version() -> String {
	format!("mica-runner {} build {BUILD}", env!("MICA_VERSION"))
}

fn folder() -> Result<PathBuf, String> {
	let base = std::env::var_os("LOCALAPPDATA").ok_or("LOCALAPPDATA is not set")?;
	Ok(PathBuf::from(base).join("Programs").join("mica-runner"))
}

fn place() -> Result<PathBuf, String> {
	Ok(folder()?.join(format!("mica-runner{}", std::env::consts::EXE_SUFFIX)))
}

fn own_path() -> Result<PathBuf, String> {
	std::env::current_exe().map_err(|error| format!("Cannot find this program: {error}"))
}

/// Zero for one from before it could say so.
fn build_of(program: &Path) -> u64 {
	let mut command = Command::new(program);
	let printed = hidden(command.arg("version")).stdin(Stdio::null()).output().ok();
	printed
		.and_then(|output| String::from_utf8(output.stdout).ok())
		.and_then(|text| text.trim().rsplit_once("build ")?.1.parse().ok())
		.unwrap_or(0)
}

fn own_build() -> u64 {
	BUILD.parse().unwrap_or(0)
}

pub fn is_installed() -> bool {
	place().is_ok_and(|place| place.exists())
}

/// The runner in its place, if that one is newer than this one.
pub fn newer() -> Option<PathBuf> {
	let (own, place) = (own_path().ok()?, place().ok()?);
	// A copy has the same time, which saves asking it on every request.
	let is_this = own == place || stamp(&own) == stamp(&place);
	(!is_this && build_of(&place) > own_build()).then_some(place)
}

/// Put this program in the place of an older one, or where there is none yet.
pub fn install(store: &Store) -> Result<(), String> {
	let (own, place, folder) = (own_path()?, place()?, folder()?);
	if own == place {
		return Ok(());
	}
	let failed = |error: std::io::Error| format!("Cannot install mica-runner in {}: {error}", folder.display());
	let found = place.exists();
	if !found || build_of(&place) < own_build() {
		fs::create_dir_all(&folder).map_err(failed)?;
		if !found {
			fs::write(folder.join(MARKER), "").map_err(failed)?;
		}
		for entry in fs::read_dir(&folder).map_err(failed)?.flatten() {
			if entry.path().extension().is_some_and(|extension| extension == "old") {
				let _ = fs::remove_file(entry.path());
			}
		}
		let next = folder.join("mica-runner.new");
		fs::copy(&own, &next).map_err(failed)?;
		// Windows lets a running program be renamed, not overwritten.
		let old = aside(&folder);
		if found {
			fs::rename(&place, &old).map_err(failed)?;
		}
		if let Err(error) = fs::rename(&next, &place) {
			let _ = fs::rename(&old, &place);
			return Err(failed(error));
		}
		store.log(&format!("Installed {}", version()));
	}
	if store.is_held(Fact::Running) && !store.is_held(Fact::Follows) {
		end_processes(&folder);
		if !store.becomes(Fact::Running, false, Duration::from_secs(5)) {
			return Err(
				"An older mica-runner is running that mica cannot stop. It has administrator rights, or it is \
				 not in the folder Programs\\mica-runner. End it and what starts it, or restart this PC"
					.into(),
			);
		}
	}
	Ok(())
}

fn aside(folder: &Path) -> PathBuf {
	let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis());
	folder.join(format!("{now}.old"))
}

/// Run now and at every sign-in, while a server may use this PC.
pub fn start(store: &Store) -> Result<(), String> {
	if !store.read()?.is_used() {
		return Ok(());
	}
	let place = place()?;
	let task = os::has_task(&place);
	if !task {
		let command = format!("\"{}\" run", place.display());
		mica_pc::run_at_sign_in(SignIn::Always, RUN_VALUE, Some(&command))
			.map_err(|error| format!("Windows refused to start mica-runner at sign-in ({error})"))?;
	}
	if store.is_held(Fact::Running) {
		return Ok(());
	}
	if !(task && os::run_task()) {
		spawn(&place)?;
	}
	if store.becomes(Fact::Running, true, Duration::from_secs(10)) {
		Ok(())
	} else {
		Err("mica-runner did not start".into())
	}
}

/// The runner ends by itself once no server may use this PC.
pub fn do_not_start() {
	let _ = mica_pc::run_at_sign_in(SignIn::Always, RUN_VALUE, None);
}

/// When the running one cannot be told to end.
pub fn stop_now() {
	if let Ok(folder) = folder() {
		end_processes(&folder);
	}
}

pub fn spawn(program: &Path) -> Result<(), String> {
	let mut command = Command::new(program);
	command.arg("run").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
	if let Some(home) = std::env::var_os("USERPROFILE").filter(|home| Path::new(home).is_dir()) {
		command.current_dir(home);
	}
	// It would keep them open, and who waits for the end of this program's output would wait for it.
	os::keep_own_streams();
	hidden(&mut command).spawn().map(drop).map_err(|error| format!("Cannot start mica-runner: {error}"))
}

/// What uninstalling the desktop app takes away again.
pub fn uninstall(store: &Store, with_data: bool) -> Result<(), String> {
	do_not_start();
	let (folder, place) = (folder()?, place()?);
	if !folder.join(MARKER).exists() {
		return Ok(());
	}
	// The one that runs sees it go and ends.
	let _ = fs::rename(&place, aside(&folder));
	if !store.becomes(Fact::Running, false, Duration::from_secs(20)) {
		end_processes(&folder);
		store.becomes(Fact::Running, false, Duration::from_secs(5));
	}
	for _ in 0..20 {
		if fs::remove_dir_all(&folder).is_ok() || !folder.exists() {
			break;
		}
		std::thread::sleep(Duration::from_millis(100));
	}
	if with_data {
		store.remove();
	}
	if folder.exists() {
		Err(format!("Could not remove {}", folder.display()))
	} else {
		Ok(())
	}
}

pub enum Change {
	None,
	Replaced,
	Removed,
}

/// The file this process was started from, to notice what happens to it.
pub struct Own {
	path: PathBuf,
	stamp: Option<(u64, SystemTime)>,
	missing: std::cell::Cell<u8>,
}

impl Own {
	pub fn now() -> Result<Self, String> {
		let path = own_path()?;
		Ok(Self { stamp: stamp(&path), path, missing: std::cell::Cell::new(0) })
	}

	pub fn change(&self) -> Change {
		let now = stamp(&self.path);
		let missing = if now.is_none() { self.missing.get().saturating_add(1) } else { 0 };
		self.missing.set(missing);
		match now {
			None if missing >= GONE => Change::Removed,
			Some(_) if now != self.stamp => Change::Replaced,
			_ => Change::None,
		}
	}

	pub fn start_again(&self) -> Result<(), String> {
		spawn(&self.path)
	}
}

fn stamp(path: &Path) -> Option<(u64, SystemTime)> {
	let metadata: Metadata = fs::metadata(path).ok()?;
	Some((metadata.len(), metadata.modified().ok()?))
}

#[cfg(windows)]
fn hidden(command: &mut Command) -> &mut Command {
	use std::os::windows::process::CommandExt;
	command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW)
}

#[cfg(not(windows))]
fn hidden(command: &mut Command) -> &mut Command {
	command
}

/// End what runs from this folder, by path, so that no other program of the same name is meant.
fn end_processes(folder: &Path) {
	let mut command = Command::new(os::system("WindowsPowerShell\\v1.0\\powershell.exe"));
	command
		.args(["-NoProfile", "-NonInteractive", "-Command"])
		.arg(
			"Get-Process | Where-Object { $_.Id -ne $env:MICA_SELF -and $_.Path -and \
			 $_.Path.StartsWith($env:MICA_FOLDER + '\\', 'OrdinalIgnoreCase') } | Stop-Process -Force",
		)
		.env("MICA_SELF", std::process::id().to_string())
		.env("MICA_FOLDER", folder);
	let _ = hidden(&mut command).stdin(Stdio::null()).output();
}

#[cfg(windows)]
mod os {
	use super::{hidden, Command, Path, PathBuf, Stdio};
	use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
	use windows_sys::Win32::System::Console::{
		GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
	};

	/// As `Setup-MicaVm.ps1` calls it.
	const TASK: &str = "mica-runner";

	pub fn system(program: &str) -> PathBuf {
		let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
		PathBuf::from(root).join("System32").join(program)
	}

	fn tasks(args: &[&str]) -> Option<String> {
		let mut command = Command::new(system("schtasks.exe"));
		let output = hidden(command.args(args)).stdin(Stdio::null()).output().ok()?;
		output.status.success().then(|| String::from_utf8_lossy(&output.stdout).into_owned())
	}

	/// Whether the user has a task that starts this same program.
	pub fn has_task(program: &Path) -> bool {
		let program = comparable(&program.to_string_lossy());
		tasks(&["/Query", "/TN", TASK, "/XML"]).is_some_and(|xml| comparable(&xml).contains(&program))
	}

	/// Without what the code page of the output and XML write in another way, as in `C:\Users\Jörg`.
	/// Code pages with two bytes for a letter can still hide a task. Then it is not used.
	fn comparable(text: &str) -> String {
		let text = text.replace("&amp;", "&").replace("&apos;", "'");
		text.chars().filter(char::is_ascii).collect::<String>().to_ascii_lowercase()
	}

	pub fn run_task() -> bool {
		tasks(&["/Run", "/TN", TASK]).is_some()
	}

	pub fn keep_own_streams() {
		for stream in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
			unsafe {
				SetHandleInformation(GetStdHandle(stream), HANDLE_FLAG_INHERIT, 0);
			}
		}
	}
}

/// For the tests: nothing of the system that runs them is touched.
#[cfg(not(windows))]
mod os {
	use super::{Path, PathBuf};

	pub fn system(program: &str) -> PathBuf {
		PathBuf::from(program)
	}

	pub fn has_task(_: &Path) -> bool {
		false
	}

	pub fn run_task() -> bool {
		false
	}

	pub fn keep_own_streams() {}
}
