//! The mica server on this PC: setting it up, and what Settings does with it afterwards. What is done
//! to it is in `mica-local.ps1`; `docs/local-server.md` describes the commands.
//!
//! The page asks for one of the operations in `Request`. It never names an address, a file or how
//! agents are allowed: those are kept here, in a file only this writes.

use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use mica_pc::SignIn;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::Notify;

use crate::git::{self, Identity};
use crate::pc;
use crate::release::{self, Failure, Release, BASE, BUNDLE};
use crate::update::Update;
use crate::MAIN_WINDOW;

/// Given to this program at sign-in.
pub(crate) const START_SERVER: &str = "--start-server";
const RUN_VALUE: &str = "ai.mica.server";
const RUN_ONCE_VALUE: &str = "ai.mica.desktop";
const RETRY_AFTER: Duration = Duration::from_secs(5);
/// How long this stays without a window for something that may never come.
const HIDDEN_LIMIT: Duration = Duration::from_secs(10 * 60);
/// The page pairs within seconds, or not at all.
const PAIRING_LIMIT: Duration = Duration::from_secs(2 * 60);
const GIT_LIMIT: Duration = Duration::from_secs(10 * 60);
const SERVER_LOG: &str = r"\\wsl.localhost\mica-server\home\mica\.mica\server\logs\stderr.log";
const LOG_BYTES: u64 = 64 * 1024;
const LOG_LINES: usize = 20;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "kebab-case", rename_all_fields = "camelCase", deny_unknown_fields)]
pub(crate) enum Request {
	State,
	Check,
	Status,
	/// The answers from before a setup.
	Setup { access: bool, name: String, email: String, install_git: bool },
	/// Go on with a setup, or try again now.
	Resume,
	StopSetup,
	/// Let agents use this PC without being asked about each conversation.
	Allow,
	/// The page is paired and has done its part.
	Finish,
	Start,
	/// The page has taken the app's connection and the runner to the new address.
	Moved,
	Stop,
	Remove { wipe: bool },
	RestartPc,
	StorageSettings,
}

/// What must outlive this program.
#[derive(Serialize, Deserialize, Clone, Default, PartialEq, Debug)]
#[serde(rename_all = "camelCase", default)]
struct Saved {
	url: Option<String>,
	setup: Option<Setup>,
	moving: Option<Moving>,
	/// Stays after a removal, because a "Yes" from the page counts only before the very first setup.
	was_set_up: bool,
}

#[derive(Serialize, Deserialize, Clone, Default, PartialEq, Debug)]
#[serde(rename_all = "camelCase", default)]
struct Setup {
	access: bool,
	/// The answer needs no second question from Windows.
	granted: bool,
	with_wsl: bool,
	with_restart: bool,
	identity: Identity,
	with_git: bool,
	git_tried: bool,
	git_failed: bool,
}

/// The server has another address, and the page or the runner may not know it yet.
#[derive(Serialize, Deserialize, Clone, Default, PartialEq, Debug)]
struct Moving {
	to: String,
	always: bool,
}

#[derive(Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "kebab-case")]
enum Phase {
	Wsl,
	Restart,
	Git,
	Download,
	Start,
	Ready,
}

#[derive(Serialize, Deserialize, Clone, Default, PartialEq, Debug)]
pub(crate) struct Problem {
	pub(crate) code: String,
	/// Also what the notification says when the window is closed.
	title: String,
	pub(crate) message: String,
}

/// Where a setup stands, for the page to show.
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct View {
	phase: Option<Phase>,
	done: u64,
	total: u64,
	stopping: bool,
	problem: Option<Problem>,
	pairing: Option<Value>,
}

enum End {
	Stopped,
	Problem(Problem),
}

impl From<Problem> for End {
	fn from(problem: Problem) -> Self {
		Self::Problem(problem)
	}
}

impl Problem {
	pub(crate) fn new(code: &str, message: impl Into<String>) -> Self {
		let title = match code {
			"windows_too_old" => "This version of Windows is too old".into(),
			"unsupported_processor" => "The server cannot run on this processor".into(),
			"virtualization_off" => "Virtualization is turned off".into(),
			"disk_full" => format!("Not enough space on drive {}", drive()),
			"wsl_blocked" => "Your organization blocks WSL".into(),
			"administrator_declined" => "Permission was refused".into(),
			"offline" => "No internet connection".into(),
			"download_damaged" | "bundle_damaged" => "The download is damaged".into(),
			"wsl_install_failed" | "windows_feature_failed" => "Windows could not install WSL".into(),
			"start_failed" | "no_free_port" | "not_reachable_from_windows" => "The server does not start".into(),
			_ => "The server could not be set up".into(),
		};
		Self { code: code.into(), title, message: message.into() }
	}
}

pub(crate) fn unexpected(message: impl std::fmt::Display) -> Problem {
	Problem::new("unexpected", message.to_string())
}

impl From<Failure> for Problem {
	fn from(failure: Failure) -> Self {
		match failure {
			Failure::Offline => Self::new("offline", ""),
			Failure::Refused(message) => Self::new("download_failed", message),
			Failure::DiskFull => Self::new("disk_full", ""),
			Failure::Damaged => Self::new("download_damaged", ""),
		}
	}
}

fn drive() -> String {
	let folder = std::env::var("LOCALAPPDATA").unwrap_or_default();
	folder.get(..2).unwrap_or("C:").to_owned()
}

/// A program of ours never shows a console.
pub(crate) fn hidden(program: &Path) -> Command {
	#[allow(unused_mut)]
	let mut command = Command::new(program);
	#[cfg(windows)]
	{
		use std::os::windows::process::CommandExt;
		const CREATE_NO_WINDOW: u32 = 0x0800_0000;
		command.creation_flags(CREATE_NO_WINDOW);
	}
	command
}

fn system(program: &str) -> PathBuf {
	let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
	PathBuf::from(root).join("System32").join(program)
}

/// Run a command of `mica-local.ps1`. Not in a job object: what it starts has to outlive this program.
fn script(
	args: &[&str],
	started: impl FnOnce(Arc<Mutex<Child>>),
	mut on_step: impl FnMut(&Value),
) -> Result<Value, Problem> {
	let file = std::env::current_exe().map_err(unexpected)?.with_file_name("mica-local.ps1");
	let mut child = hidden(&system(r"WindowsPowerShell\v1.0\powershell.exe"))
		.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"])
		.arg(file)
		.args(args)
		// Windows PowerShell fails on the modules of a newer one that started this program.
		.env_remove("PSModulePath")
		.stdin(Stdio::null())
		.stdout(Stdio::piped())
		.stderr(Stdio::null())
		.spawn()
		.map_err(unexpected)?;
	let output = BufReader::new(child.stdout.take().expect("piped"));
	let child = Arc::new(Mutex::new(child));
	started(child.clone());
	// Up to the answer and not to the end of the output, which something it started may hold open.
	let mut answer = None;
	for line in output.split(b'\n') {
		let Ok(line) = line else { break };
		let Ok(value) = serde_json::from_slice::<Value>(&line) else { continue };
		if value.get("ok").is_some() {
			answer = Some(value);
			break;
		}
		on_step(&value);
	}
	let answer = answer.ok_or_else(|| unexpected(format!("mica-local.ps1 {} gave no answer", args[0])))?;
	let _ = child.lock().expect("the script lock was poisoned").wait();
	if answer["ok"] == true {
		return Ok(answer);
	}
	let code = answer["error"].as_str().unwrap_or("unexpected");
	let mut message = answer["message"].as_str().unwrap_or_default().to_owned();
	if matches!(code, "start_failed" | "update_rolled_back") {
		if let Some(log) = server_log() {
			message = format!("{message}\n\n{log}");
		}
	}
	Err(Problem::new(code, message))
}

/// The end of it. On a thread of its own, because Windows can wait long for a distribution.
fn server_log() -> Option<String> {
	let (sender, receiver) = std::sync::mpsc::channel();
	std::thread::spawn(move || {
		let read = || -> std::io::Result<String> {
			let mut file = std::fs::File::open(SERVER_LOG)?;
			let length = file.metadata()?.len();
			file.seek(SeekFrom::Start(length.saturating_sub(LOG_BYTES)))?;
			let mut bytes = Vec::new();
			file.take(LOG_BYTES).read_to_end(&mut bytes)?;
			Ok(what_matters(&String::from_utf8_lossy(&bytes)))
		};
		let _ = sender.send(read());
	});
	receiver.recv_timeout(Duration::from_secs(10)).ok()?.ok().filter(|log| !log.is_empty())
}

/// Without what the server writes at any time, which would hide the reason and name conversations.
fn what_matters(log: &str) -> String {
	let lines: Vec<_> = log.lines().filter(|line| !line.contains(r#""level":"info""#)).collect();
	lines[lines.len().saturating_sub(LOG_LINES)..].join("\n").trim().to_owned()
}

fn ask_script(args: &[&str]) -> Result<Value, Problem> {
	script(args, drop, |_| ())
}

/// Another command of the script can be at work, such as the start at sign-in.
fn in_turn(run: impl Fn() -> Result<Value, Problem>) -> Result<Value, Problem> {
	for _ in 0..4 {
		match run() {
			Err(problem) if problem.code == "busy" => {}
			result => return result,
		}
	}
	run()
}

pub(crate) fn script_in_turn(args: &[&str]) -> Result<Value, Problem> {
	in_turn(|| ask_script(args))
}

pub(crate) async fn blocking<T: Send + 'static>(
	work: impl FnOnce() -> Result<T, Problem> + Send + 'static,
) -> Result<T, Problem> {
	tauri::async_runtime::spawn_blocking(work).await.map_err(unexpected)?
}

fn start_at_sign_in() -> Result<(), Problem> {
	let own = std::env::current_exe().map_err(unexpected)?;
	let command = format!("\"{}\" {START_SERVER}", own.display());
	mica_pc::run_at_sign_in(SignIn::Always, RUN_VALUE, Some(&command)).map_err(unexpected)
}

/// What Windows runs at sign-in: no window, and no console as with the script itself. Only the app
/// looks at the address, because it has to take its connection along.
pub(crate) fn start_without_window() {
	let _ = script_in_turn(&["start"]);
}

fn runner(args: &[&str]) -> Result<(), Problem> {
	let output = hidden(&pc::bundled_runner().map_err(unexpected)?).args(args).stdin(Stdio::null()).output().map_err(unexpected)?;
	if output.status.success() {
		Ok(())
	} else {
		Err(unexpected(format!("mica-runner: {}", String::from_utf8_lossy(&output.stderr).trim())))
	}
}

fn runner_state(url: &str) -> Result<Value, Problem> {
	let state = pc::ask_runner(&json!({ "op": "state", "server": url })).map_err(unexpected)?;
	match state.get("error").and_then(Value::as_str) {
		Some(error) => Err(unexpected(error)),
		None => Ok(state),
	}
}

/// `always` belongs to an address. A later server there would get it without a question.
fn unpair(url: &str) -> Result<(), Problem> {
	if runner_state(url)?["paired"] == true {
		runner(&["unpair", "--server", url])
	} else {
		Ok(())
	}
}

fn allow_always(url: &str) -> Result<(), Problem> {
	runner(&["allow", "always", "--server", url])
}

#[derive(Default)]
pub(crate) struct Local {
	view: Mutex<View>,
	/// Held while the saved file is read, changed and written.
	saving: Mutex<()>,
	running: AtomicBool,
	stop: AtomicBool,
	/// Something to look at: the user wants to stop, or to try again now.
	nudge: Notify,
	/// Set only while it downloads. Nothing else of it may be cut off.
	can_kill: Mutex<Option<Arc<Mutex<Child>>>>,
	may_restart: AtomicBool,
}

impl Local {
	fn view<T>(&self, change: impl FnOnce(&mut View) -> T) -> T {
		change(&mut self.view.lock().expect("the setup lock was poisoned"))
	}

	fn is_stopped(&self) -> bool {
		self.stop.load(Ordering::Acquire)
	}

	fn is_running(&self) -> bool {
		self.running.load(Ordering::Acquire)
	}

	/// Closing the window then only hides it.
	pub(crate) fn needs_the_program(&self) -> bool {
		self.is_running() || self.view(|view| view.phase == Some(Phase::Ready))
	}
}

fn folder(app: &AppHandle) -> Result<PathBuf, Problem> {
	app.path().app_local_data_dir().map_err(unexpected)
}

fn downloads(app: &AppHandle) -> Result<PathBuf, Problem> {
	Ok(folder(app)?.join("server-downloads"))
}

fn read(path: &Path) -> Result<Saved, Problem> {
	match std::fs::read(path) {
		Ok(bytes) => serde_json::from_slice(&bytes).map_err(unexpected),
		Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Saved::default()),
		Err(error) => Err(unexpected(error)),
	}
}

/// A power cut can keep the new name and lose the content that was written just before.
pub(crate) fn replace(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
	let next = path.with_extension("new");
	let mut file = std::fs::File::create(&next)?;
	file.write_all(bytes)?;
	file.sync_all()?;
	drop(file);
	std::fs::rename(next, path)
}

fn saved(app: &AppHandle) -> Result<Saved, Problem> {
	save(app, |_| ())
}

fn save(app: &AppHandle, change: impl FnOnce(&mut Saved)) -> Result<Saved, Problem> {
	let local = app.state::<Local>();
	let _turn = local.saving.lock().expect("the saving lock was poisoned");
	let path = folder(app)?.join("local-server.json");
	let before = read(&path)?;
	let mut saved = before.clone();
	change(&mut saved);
	if saved != before {
		let bytes = serde_json::to_vec(&saved).map_err(unexpected)?;
		std::fs::create_dir_all(folder(app)?).and_then(|()| replace(&path, &bytes)).map_err(unexpected)?;
	}
	Ok(saved)
}

/// What an update has to know about the server on this PC.
pub(crate) enum Server {
	Missing,
	There { version: semver::Version, protocol: Option<u64> },
	/// There is one, and nothing more can be said now.
	Unknown(Problem),
}

pub(crate) async fn server(app: &AppHandle) -> Server {
	match saved(app) {
		Ok(saved) if saved.url.is_none() && !saved.was_set_up => return Server::Missing,
		Ok(_) => {}
		Err(problem) => return Server::Unknown(problem),
	}
	match blocking(|| ask_script(&["status"])).await {
		Ok(status) => server_in(&status),
		Err(problem) if problem.code == "wsl_missing" => Server::Missing,
		Err(problem) => Server::Unknown(problem),
	}
}

fn server_in(status: &Value) -> Server {
	if status["state"] == "missing" {
		return Server::Missing;
	}
	match status["version"].as_str().and_then(release::version) {
		Some(version) => Server::There { version, protocol: status["protocolVersion"].as_u64() },
		None => Server::Unknown(unexpected("The server has no version")),
	}
}

pub(crate) fn is_setting_up(app: &AppHandle) -> Result<bool, Problem> {
	Ok(app.state::<Local>().is_running() || saved(app)?.setup.is_some())
}

fn save_setup(app: &AppHandle, change: impl FnOnce(&mut Setup)) -> Result<(), Problem> {
	save(app, |saved| {
		if let Some(setup) = &mut saved.setup {
			change(setup);
		}
	})
	.map(drop)
}

#[tauri::command]
pub(crate) async fn local_server(window: tauri::WebviewWindow, request: Request) -> Result<Value, Problem> {
	pc::guard(&window).map_err(unexpected)?;
	let app = window.app_handle().clone();
	let local = app.state::<Local>();
	if !matches!(request, Request::State | Request::Status) && app.state::<Update>().is_busy() {
		return Err(Problem::new("busy", "An update is under way"));
	}
	match request {
		Request::State => state(&app),
		Request::Check => check(app.clone()).await,
		Request::Status => blocking(|| ask_script(&["status"])).await,
		Request::Setup { access, name, email, install_git } => {
			if Release::of(app.config()).is_none() || local.is_running() {
				return Err(unexpected("The server cannot be set up now"));
			}
			let status = blocking(|| ask_script(&["status"])).await;
			let is_missing = status.is_ok_and(|status| status["state"] == "missing");
			save(&app, |saved| {
				saved.setup = Some(Setup {
					access,
					granted: access && is_missing && !saved.was_set_up,
					identity: Identity { name, email }.cleaned(),
					with_git: access && install_git,
					..Setup::default()
				});
			})?;
			set_up(&app)
		}
		Request::Resume => {
			if Release::of(app.config()).is_none() || saved(&app)?.setup.is_none() {
				return Err(unexpected("No setup is under way"));
			}
			set_up(&app)
		}
		Request::StopSetup => {
			local.view(|view| view.stopping = true);
			local.stop.store(true, Ordering::Release);
			if let Some(child) = local.can_kill.lock().expect("the script lock was poisoned").take() {
				let _ = child.lock().expect("the script lock was poisoned").kill();
			}
			local.nudge.notify_one();
			if !local.is_running() {
				stopped(&app)?;
			}
			state(&app)
		}
		Request::Allow => {
			let saved = saved(&app)?;
			let url = saved.url.ok_or_else(|| unexpected("There is no server on this PC"))?;
			if !saved.setup.is_some_and(|setup| setup.granted) && !ask_to_allow(&window).await {
				return Ok(json!(false));
			}
			blocking(move || allow_always(&url)).await?;
			save_setup(&app, |setup| setup.granted = false)?;
			Ok(json!(true))
		}
		Request::Finish => {
			save(&app, |saved| saved.setup = None)?;
			local.view(|view| *view = View::default());
			app.state::<Update>().look_again();
			if is_hidden(&app) {
				notify("The server on this PC is ready");
				app.exit(0);
			}
			Ok(Value::Null)
		}
		Request::Start => start(app.clone()).await,
		Request::Moved => {
			let saved = saved(&app)?;
			if let (Some(moving), Some(old)) = (saved.moving, saved.url) {
				let to = moving.to.clone();
				blocking(move || {
					if moving.always {
						allow_always(&moving.to)?;
					}
					unpair(&old)
				})
				.await?;
				save(&app, |saved| {
					saved.url = Some(to);
					saved.moving = None;
				})?;
			}
			state(&app)
		}
		Request::Stop => blocking(|| script_in_turn(&["stop"])).await,
		Request::Remove { wipe } => {
			let saved = saved(&app)?;
			blocking(move || {
				for url in saved.url.into_iter().chain(saved.moving.map(|moving| moving.to)) {
					unpair(&url)?;
				}
				mica_pc::run_at_sign_in(SignIn::Always, RUN_VALUE, None).map_err(unexpected)?;
				script_in_turn(if wipe { &["remove"] } else { &["remove", "-KeepData"] })
			})
			.await?;
			let _ = std::fs::remove_dir_all(downloads(&app)?);
			save(&app, |saved| *saved = Saved { was_set_up: true, ..Saved::default() })?;
			app.state::<Update>().look_again();
			state(&app)
		}
		Request::RestartPc => {
			if !local.may_restart.load(Ordering::Acquire) {
				return Err(unexpected("Nothing waits for a restart"));
			}
			restart().map_err(unexpected)?;
			Ok(Value::Null)
		}
		Request::StorageSettings => {
			app.opener().open_url("ms-settings:storagesense", None::<&str>).map_err(unexpected)?;
			Ok(Value::Null)
		}
	}
}

fn state(app: &AppHandle) -> Result<Value, Problem> {
	let saved = saved(app)?;
	let local = app.state::<Local>();
	let pending = saved.setup.is_some();
	let setup = saved.setup.unwrap_or_default();
	let view = local.view(|view| view.clone());
	Ok(json!({
		"offered": Release::of(app.config()).is_some(),
		"url": saved.url,
		"movingTo": saved.moving.map(|moving| moving.to),
		"running": local.is_running(),
		"access": setup.access,
		"withWsl": setup.with_wsl,
		"withRestart": setup.with_restart,
		"withGit": setup.with_git,
		"gitFailed": setup.git_failed,
		"amd": std::env::var("PROCESSOR_IDENTIFIER").is_ok_and(|name| name.contains("AuthenticAMD")),
		"pending": pending,
		"setup": view,
	}))
}

/// What has to be known before the questions.
async fn check(app: AppHandle) -> Result<Value, Problem> {
	blocking(move || {
		let mut answer = ask_script(&["check"])?;
		let git = git::identity();
		let more = json!({
			"problem": blocked(&app, &answer),
			"git": { "found": git::find().is_some(), "name": git.name, "email": git.email },
		});
		answer.as_object_mut().expect("an answer").extend(more.as_object().expect("made here").clone());
		Ok(answer)
	})
	.await
}

fn blocked(app: &AppHandle, check: &Value) -> Option<Problem> {
	let code = check["problems"].get(0)?.as_str()?;
	if code == "virtualization_off" {
		app.state::<Local>().may_restart.store(true, Ordering::Release);
	}
	Some(Problem::new(code, ""))
}

/// Start the server, which does nothing when it runs, and say when it has another address.
async fn start(app: AppHandle) -> Result<Value, Problem> {
	blocking(move || {
		let report = script_in_turn(&["start"])?;
		start_at_sign_in()?;
		let url = report["url"].as_str().ok_or_else(|| unexpected("The server has no address"))?.to_owned();
		let known = saved(&app)?;
		let from = known.url.filter(|old| *old != url);
		let always = match (&from, known.moving) {
			// By now the page may have turned the old address off.
			(Some(_), Some(moving)) => moving.always,
			(Some(old), None) => {
				let state = runner_state(old)?;
				state["allowed"] == true && state["always"] == true
			}
			(None, _) => false,
		};
		save(&app, |saved| {
			saved.moving = from.as_ref().map(|_| Moving { to: url.clone(), always });
			if from.is_none() {
				saved.url = Some(url.clone());
			}
		})?;
		Ok(json!({ "url": url, "from": from, "version": report["version"] }))
	})
	.await
}

fn restart() -> std::io::Result<()> {
	let own = std::env::current_exe()?;
	mica_pc::run_at_sign_in(SignIn::Once, RUN_ONCE_VALUE, Some(&format!("\"{}\"", own.display())))?;
	let status = hidden(&system("shutdown.exe")).args(["/r", "/t", "0"]).status()?;
	if status.success() {
		Ok(())
	} else {
		Err(std::io::Error::other("Windows did not restart"))
	}
}

/// Run the setup, or wake the one that waits for a connection.
fn set_up(app: &AppHandle) -> Result<Value, Problem> {
	let local = app.state::<Local>();
	if local.running.swap(true, Ordering::AcqRel) {
		local.view(|view| view.problem = None);
		local.nudge.notify_one();
		return state(app);
	}
	local.stop.store(false, Ordering::Release);
	local.view(|view| *view = View::default());
	let handle = app.clone();
	tauri::async_runtime::spawn(async move {
		let end = steps(&handle).await;
		let local = handle.state::<Local>();
		match end {
			Ok(()) => {}
			Err(_) if local.is_stopped() => drop(stopped(&handle)),
			Err(End::Stopped) => {}
			Err(End::Problem(problem)) => {
				// The question is asked again, and then nothing of this answer may be left.
				if problem.code == "administrator_declined" {
					let _ = save(&handle, |saved| saved.setup = None);
				}
				local.view(|view| view.problem = Some(problem));
			}
		}
		local.running.store(false, Ordering::Release);
		changed(&handle);
		end_without_window(&handle).await;
	});
	state(app)
}

/// What was downloaded stays.
fn stopped(app: &AppHandle) -> Result<(), Problem> {
	app.state::<Local>().view(|view| *view = View::default());
	save(app, |saved| saved.setup = None)?;
	app.state::<Update>().look_again();
	Ok(())
}

/// The page looks by itself too, but one that is not on screen may do so only once a minute.
fn changed(app: &AppHandle) {
	if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
		let _ = window.eval("window.dispatchEvent(new Event('mica-local-server'))");
	}
}

pub(crate) fn is_hidden(app: &AppHandle) -> bool {
	app.get_webview_window(MAIN_WINDOW).is_some_and(|window| !window.is_visible().unwrap_or(true))
}

/// Setup is over or waits for a person, and there is no tray icon to leave behind.
async fn end_without_window(app: &AppHandle) {
	let local = app.state::<Local>();
	let message = match local.view(|view| (view.phase, view.problem.clone())) {
		(_, Some(problem)) => Some(problem.title),
		(Some(Phase::Restart), _) => Some("Restart this PC to go on with mica".into()),
		(Some(Phase::Ready), _) => {
			let mut shown = Instant::now();
			while local.view(|view| view.phase == Some(Phase::Ready)) && shown.elapsed() < PAIRING_LIMIT {
				if !is_hidden(app) {
					shown = Instant::now();
				}
				tokio::time::sleep(Duration::from_secs(1)).await;
			}
			if local.view(|view| view.phase != Some(Phase::Ready)) {
				return;
			}
			Some("The server on this PC is ready".into())
		}
		_ => None,
	};
	if is_hidden(app) {
		if let Some(message) = message {
			notify(&message);
		}
		app.exit(0);
	}
}

fn enter(app: &AppHandle, phase: Phase) -> Result<(), End> {
	let local = app.state::<Local>();
	if local.is_stopped() {
		return Err(End::Stopped);
	}
	local.view(|view| *view = View { phase: Some(phase), ..View::default() });
	changed(app);
	Ok(())
}

async fn steps(app: &AppHandle) -> Result<(), End> {
	let release = Release::of(app.config()).ok_or_else(|| unexpected("This app has no release"))?;
	let folder = downloads(app)?.join(release.version.to_string());
	let local = app.state::<Local>();
	let mut last = String::new();
	loop {
		if local.is_stopped() {
			return Err(End::Stopped);
		}
		let check = blocking(|| ask_script(&["check"])).await?;
		if let Some(problem) = blocked(app, &check) {
			return Err(problem.into());
		}
		let next = check["next"].as_str().unwrap_or_default().to_owned();
		if next == last {
			return Err(unexpected(format!("The step {next} changed nothing")).into());
		}
		match next.as_str() {
			"enable-wsl" => {
				save_setup(app, |setup| setup.with_wsl = true)?;
				enter(app, Phase::Wsl)?;
				online(app, || enable_wsl(app)).await?;
			}
			"restart" => {
				save_setup(app, |setup| setup.with_restart = true)?;
				enter(app, Phase::Restart)?;
				local.may_restart.store(true, Ordering::Release);
				return Ok(());
			}
			"install" => {
				install_git(app, &folder).await?;
				enter(app, Phase::Download)?;
				let names: &[&str] = if check["needsBase"] == false { &[BUNDLE] } else { &[BUNDLE, BASE] };
				let report = |done, total| amount(app, done, total);
				let files =
					online(app, || until_stopped(app, release.files(names, &folder, &report))).await?;
				enter(app, Phase::Start)?;
				blocking(move || {
					let paths: Vec<_> = files.iter().map(|file| file.path.to_string_lossy()).collect();
					let mut args = vec!["install", "-Bundle", &paths[0]];
					if let Some(base) = paths.get(1) {
						args.extend(["-Base", base]);
					}
					script_in_turn(&args)
				})
				.await?;
				save(app, |saved| saved.was_set_up = true)?;
				let _ = std::fs::remove_dir_all(&folder);
			}
			"start" | "running" => {
				install_git(app, &folder).await?;
				enter(app, Phase::Start)?;
				return hand_over(app).await;
			}
			_ => return Err(unexpected(format!("Unknown step: {next}")).into()),
		}
		last = next;
	}
}

/// From here on the page goes on, because it has the app's credential.
async fn hand_over(app: &AppHandle) -> Result<(), End> {
	let Saved { url: old, setup, .. } = saved(app)?;
	let setup = setup.unwrap_or_default();
	let made = blocking(move || {
		let url = script_in_turn(&["start"])?["url"].as_str().unwrap_or_default().to_owned();
		start_at_sign_in()?;
		unpair(&url)?;
		if let Some(old) = old.filter(|old| *old != url) {
			unpair(&old)?;
		}
		let windows = git::identity();
		let identity = if windows.is_complete() { windows } else { setup.identity };
		if setup.access {
			git::complete(&identity);
		}
		let pairing = script_in_turn(&["pair"])?;
		let identity = identity.is_complete().then_some(identity);
		Ok(json!({ "code": pairing["code"], "url": url, "identity": identity }))
	})
	.await?;
	save(app, |saved| {
		saved.url = made["url"].as_str().map(str::to_owned);
		saved.moving = None;
	})?;
	if local_is_stopped(app) {
		return Err(End::Stopped);
	}
	app.state::<Local>().view(|view| {
		*view = View { phase: Some(Phase::Ready), pairing: Some(made), ..View::default() };
	});
	Ok(())
}

fn local_is_stopped(app: &AppHandle) -> bool {
	app.state::<Local>().is_stopped()
}

/// The server is worth more than Git on Windows, so this never ends the setup. The page tells at
/// the end when it failed.
async fn install_git(app: &AppHandle, folder: &Path) -> Result<(), End> {
	let setup = saved(app)?.setup.unwrap_or_default();
	if !setup.with_git || setup.git_tried || git::find().is_some() {
		return Ok(());
	}
	enter(app, Phase::Git)?;
	let report = |done, total| amount(app, done, total);
	let attempts = async {
		for _ in 0..3 {
			match git::install(folder, &report).await {
				Err(Failure::Offline) => tokio::time::sleep(RETRY_AFTER).await,
				result => return result,
			}
		}
		Err(Failure::Offline)
	};
	let worked = until_stopped(app, async { Ok(tokio::time::timeout(GIT_LIMIT, attempts).await) }).await?;
	save_setup(app, |setup| {
		setup.git_tried = true;
		setup.git_failed = !matches!(worked, Ok(Ok(())));
	})?;
	Ok(())
}

fn amount(app: &AppHandle, done: u64, total: u64) {
	app.state::<Local>().view(|view| {
		view.done = done;
		view.total = total;
		view.problem = None;
	});
}

/// For work that can be dropped at any moment.
async fn until_stopped<T>(
	app: &AppHandle,
	work: impl std::future::Future<Output = Result<T, Failure>>,
) -> Result<T, End> {
	let local = app.state::<Local>();
	tokio::pin!(work);
	while !local.is_stopped() {
		tokio::select! {
			done = &mut work => return done.map_err(|failure| End::Problem(failure.into())),
			() = local.nudge.notified() => {}
		}
	}
	Err(End::Stopped)
}

/// Try again for as long as there is no connection.
async fn online<T, F>(app: &AppHandle, mut attempt: impl FnMut() -> F) -> Result<T, End>
where
	F: std::future::Future<Output = Result<T, End>>,
{
	let local = app.state::<Local>();
	let mut shown = Instant::now();
	while !local.is_stopped() {
		let problem = match attempt().await {
			Err(End::Problem(problem)) if problem.code == "offline" => problem,
			other => return other,
		};
		// Whatever arrived since has taken the last problem away.
		if !is_hidden(app) || local.view(|view| view.problem.is_none()) {
			shown = Instant::now();
		} else if shown.elapsed() > HIDDEN_LIMIT {
			return Err(problem.into());
		}
		local.view(|view| view.problem = Some(problem));
		changed(app);
		tokio::select! {
			() = tokio::time::sleep(RETRY_AFTER) => {}
			() = local.nudge.notified() => {}
		}
	}
	Err(End::Stopped)
}

async fn enable_wsl(app: &AppHandle) -> Result<(), End> {
	let handle = app.clone();
	let result = blocking(move || {
		let local = handle.state::<Local>();
		let can_kill = |child| *local.can_kill.lock().expect("the script lock was poisoned") = child;
		let answer = in_turn(|| {
			let running = Mutex::new(None);
			script(
				&["enable-wsl"],
				|child| *running.lock().expect("used here only") = Some(child),
				|step| {
					let downloads = step["step"] == "download-wsl";
					can_kill(running.lock().expect("used here only").clone().filter(|_| downloads));
					let bytes = |name: &str| step[name].as_u64().filter(|_| downloads).unwrap_or(0);
					amount(&handle, bytes("done"), bytes("total"));
				},
			)
		});
		can_kill(None);
		answer
	})
	.await;
	// One that was ended gives no answer.
	if local_is_stopped(app) {
		return Err(End::Stopped);
	}
	result.map(drop).map_err(End::Problem)
}

#[cfg(windows)]
async fn ask_to_allow(window: &tauri::WebviewWindow) -> bool {
	use windows::core::w;
	use windows::Win32::Foundation::HWND;
	use windows::Win32::UI::WindowsAndMessaging::{
		MessageBoxW, IDYES, MB_DEFBUTTON2, MB_ICONWARNING, MB_YESNO,
	};
	let Ok(owner) = pc::owner(window) else { return false };
	tauri::async_runtime::spawn_blocking(move || unsafe {
		MessageBoxW(
			Some(HWND(owner as *mut _)),
			w!("Let agents of the server on this PC use your Windows folders without asking?\n\nThey can read, change and delete your files and run commands on Windows, with the same rights as you."),
			w!("mica"),
			MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2,
		) == IDYES
	})
	.await
	.unwrap_or(false)
}

#[cfg(not(windows))]
async fn ask_to_allow(_: &tauri::WebviewWindow) -> bool {
	false
}

/// A click opens mica, also when this program has ended: Windows follows the link itself.
#[cfg(windows)]
pub(crate) fn notify(title: &str) {
	use windows::core::{h, HSTRING};
	use windows::Data::Xml::Dom::XmlDocument;
	use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};
	let show = || -> windows::core::Result<()> {
		let toast = XmlDocument::new()?;
		toast.LoadXml(&HSTRING::from(format!(
			"<toast activationType=\"protocol\" launch=\"mica://open\"><visual><binding template=\"ToastGeneric\">\
			 <text>{title}</text></binding></visual></toast>"
		)))?;
		ToastNotificationManager::CreateToastNotifierWithId(h!("ai.mica.desktop"))?
			.Show(&ToastNotification::CreateToastNotification(&toast)?)
	};
	if let Err(error) = show() {
		eprintln!("no notification: {error}");
	}
}

#[cfg(not(windows))]
pub(crate) fn notify(_: &str) {}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn the_page_can_name_no_address_file_or_mode() {
		let parse = |value: Value| serde_json::from_value::<Request>(value).is_ok();
		assert!(parse(json!({ "op": "allow" })));
		assert!(parse(json!({ "op": "remove", "wipe": false })));
		let setup = json!({ "op": "setup", "access": true, "name": "", "email": "", "installGit": true });
		assert!(parse(setup.clone()));
		for more in ["url", "server", "always", "granted", "bundle", "base"] {
			let mut setup = setup.clone();
			setup[more] = json!("x");
			assert!(!parse(setup), "{more}");
		}
		assert!(!parse(json!({ "op": "install" })));
	}

	#[test]
	fn a_log_shows_the_reason_and_no_routine() {
		let log = "half a li\",\"level\":\"info\"}\n{\"level\":\"info\",\"event\":\"a\"}\nunknown migration 48\n{\"level\":\"error\"}\n";
		assert_eq!(what_matters(log), "unknown migration 48\n{\"level\":\"error\"}");
	}

	#[test]
	fn only_a_server_that_is_not_there_counts_as_missing() {
		assert!(matches!(server_in(&json!({ "state": "missing" })), Server::Missing));
		assert!(matches!(server_in(&json!({ "state": "stopped", "version": null })), Server::Unknown(_)));
		let status = json!({ "state": "running", "version": "1.1.0", "protocolVersion": 44 });
		assert!(matches!(server_in(&status), Server::There { protocol: Some(44), .. }));
	}

	#[test]
	fn a_saved_answer_without_a_grant_is_asked_about() {
		let path = std::env::temp_dir().join(format!("mica-local-{}.json", std::process::id()));
		let _ = std::fs::remove_file(&path);
		assert!(read(&path).is_ok_and(|saved| saved == Saved::default()));
		std::fs::write(&path, r#"{"url":"http://127.0.0.1:30141","setup":{"access":true}}"#).unwrap();
		assert!(read(&path).is_ok_and(|saved| saved.setup.is_some_and(|setup| setup.access && !setup.granted)));
		std::fs::write(&path, "{").unwrap();
		assert!(read(&path).is_err());
		std::fs::remove_file(path).unwrap();
	}
}
