//! A newer mica: looking for it, downloading it, and with one click bringing first the server on this
//! PC and then the app to it.
//!
//! The installer replaces the program that starts it. So a copy of this program, in a folder of its
//! own, runs it, sees how it ends and opens mica again.

use std::fs::File;
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use mica_pc::SignIn;
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Config, Manager};
use tokio::sync::Notify;

use crate::local::{self, blocking, hidden, is_hidden, unexpected, Problem, Server};
use crate::pc;
use crate::release::{self, Checked, Release, BUNDLE, SETUP};
use crate::MAIN_WINDOW;

/// Given to the copy of this program.
pub(crate) const INSTALL_UPDATE: &str = "--install-update";
const HELPER: &str = "mica-update.exe";
/// With the mark, Windows takes it away only when the program has ended, not before it starts.
const RUN_ONCE_VALUE: &str = "!ai.mica.update";
const LOOK_AFTER: Duration = Duration::from_secs(24 * 60 * 60);
const RETRY_AFTER: Duration = Duration::from_secs(60 * 60);
const HELPER_LIMIT: Duration = Duration::from_secs(10);
const IN_USE_LIMIT: Duration = Duration::from_secs(30);
/// Each time the PC went off in the middle, or something ended the helper.
const MAX_TRIES: u32 = 3;
const GONE: &str = "gone";
/// What the page of this app speaks. `build.rs` reads it from the protocol package.
const PROTOCOL: &str = env!("MICA_PROTOCOL");

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "kebab-case", deny_unknown_fields)]
pub(crate) enum Request {
	State {},
	Check {},
	/// Also over a connection that costs money.
	Download {},
	Update {},
	/// Leave a server alone that cannot be updated. The new app may be what repairs it.
	UpdateApp {},
	/// The user has read why the last update failed.
	Seen {},
}

/// What must outlive this program.
#[derive(Serialize, Deserialize, Clone, Default, PartialEq, Debug)]
#[serde(default)]
struct Saved {
	attempt: Option<Attempt>,
	failed: Option<Failed>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
struct Attempt {
	version: Version,
	server: Option<Before>,
	app: Option<Install>,
}

/// The server as it was before it was touched.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
struct Before {
	protocol: Option<u64>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
struct Install {
	home: PathBuf,
	signature: String,
	/// Somebody was looking at mica, so it opens again.
	open: bool,
	tries: u32,
	end: Option<Result<(), Problem>>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
struct Failed {
	version: Version,
	problem: Problem,
	/// The server on this PC runs, and fits this app.
	works: bool,
}

#[derive(Serialize, Clone, Copy, Default, PartialEq, Debug)]
#[serde(rename_all = "kebab-case")]
enum Phase {
	#[default]
	Unknown,
	Current,
	/// The connection costs money.
	Waiting,
	Downloading,
	Ready,
	Server,
	App,
	Back,
}

#[derive(Serialize, Clone, Default)]
struct View {
	phase: Phase,
	looking: bool,
	version: Option<Version>,
	/// What the page of that version speaks, where its release says so.
	protocol: Option<u64>,
	/// A server on this PC is a part of it, and the app.
	server: bool,
	app: bool,
	done: u64,
	total: u64,
	problem: Option<Problem>,
}

#[derive(Clone)]
struct Plan {
	release: Release,
	protocol: Option<u64>,
	app: bool,
	server: bool,
}

impl Plan {
	fn names(&self) -> Vec<&'static str> {
		let mut names = Vec::new();
		if self.app {
			names.push(SETUP);
		}
		if self.server {
			names.push(BUNDLE);
		}
		names
	}

	fn is_same(&self, other: &Self) -> bool {
		self.release.version == other.release.version && self.names() == other.names()
	}

	fn view(&self, phase: Phase) -> View {
		View {
			phase,
			version: Some(self.release.version.clone()),
			protocol: self.protocol,
			server: self.server,
			app: self.app,
			..View::default()
		}
	}
}

/// What to bring to which version. A server never goes to an older one.
fn plan(own: &Release, newest: Option<release::Newer>, server: &Server) -> Option<Plan> {
	let older = |than: &Version| match server {
		Server::Missing => false,
		Server::Unknown(_) => true,
		Server::There { version, .. } => version < than,
	};
	match newest {
		Some(newer) => Some(Plan {
			server: newer.has_server && older(&newer.release.version),
			app: true,
			protocol: newer.protocol,
			release: newer.release,
		}),
		// Somebody ran a newer installer by hand, or updated the app alone.
		None if !matches!(server, Server::Unknown(_)) && older(&own.version) => {
			Some(Plan { release: own.clone(), protocol: None, app: false, server: true })
		}
		None => None,
	}
}

struct Ready {
	plan: Plan,
	files: Vec<Checked>,
}

impl Ready {
	fn file(&self, name: &str) -> Result<&Checked, Problem> {
		self.files.iter().find(|file| file.name == name).ok_or_else(|| unexpected(format!("{name} is missing")))
	}
}

#[derive(Default)]
pub(crate) struct Update {
	view: Mutex<View>,
	ready: Mutex<Option<Arc<Ready>>>,
	busy: AtomicBool,
	despite_cost: AtomicBool,
	look_now: Notify,
}

impl Update {
	fn view<T>(&self, change: impl FnOnce(&mut View) -> T) -> T {
		change(&mut self.view.lock().expect("the update lock was poisoned"))
	}

	fn ready(&self) -> Option<Arc<Ready>> {
		self.ready.lock().expect("the update lock was poisoned").clone()
	}

	fn keep(&self, ready: Option<Ready>) {
		*self.ready.lock().expect("the update lock was poisoned") = ready.map(Arc::new);
	}

	/// Something is being changed. Closing the window then only hides it.
	pub(crate) fn is_busy(&self) -> bool {
		self.busy.load(Ordering::Acquire)
	}

	/// There is a server now, or there is none any more.
	pub(crate) fn look_again(&self) {
		self.look_now.notify_one();
	}
}

fn folder(config: &Config) -> Result<PathBuf, Problem> {
	let local = std::env::var_os("LOCALAPPDATA").ok_or_else(|| unexpected("There is no LOCALAPPDATA"))?;
	Ok(PathBuf::from(local).join(&config.identifier))
}

fn updates(config: &Config) -> Result<PathBuf, Problem> {
	Ok(folder(config)?.join("updates"))
}

/// One that cannot be read must not stop updates for good.
fn read(path: &Path) -> Saved {
	std::fs::read(path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}

fn save(config: &Config, change: impl FnOnce(&mut Saved)) -> Result<Saved, Problem> {
	static TURN: Mutex<()> = Mutex::new(());
	let _turn = TURN.lock().expect("the saving lock was poisoned");
	let path = folder(config)?.join("update.json");
	let before = read(&path);
	let mut saved = before.clone();
	change(&mut saved);
	if saved != before {
		local::replace(&path, &serde_json::to_vec(&saved).map_err(unexpected)?).map_err(unexpected)?;
	}
	Ok(saved)
}

fn saved(config: &Config) -> Result<Saved, Problem> {
	save(config, |_| ())
}

#[tauri::command]
pub(crate) async fn update(window: tauri::WebviewWindow, request: Request) -> Result<Value, Problem> {
	pc::guard(&window).map_err(unexpected)?;
	let app = window.app_handle().clone();
	let Some(own) = Release::of(app.config()) else { return Ok(Value::Null) };
	let update = app.state::<Update>();
	match request {
		Request::State {} => {}
		Request::Check {} => {
			update.view(|view| view.looking = true);
			update.look_again();
		}
		Request::Download {} => {
			update.despite_cost.store(true, Ordering::Release);
			update.look_again();
		}
		Request::Update {} => click(&app, false)?,
		Request::UpdateApp {} => click(&app, true)?,
		Request::Seen {} => drop(save(app.config(), |saved| saved.failed = None)?),
	}
	let mut state = serde_json::to_value(update.view(|view| view.clone())).map_err(unexpected)?;
	state["own"] = json!(own.version);
	state["busy"] = json!(update.is_busy());
	state["failed"] = json!(saved(app.config())?.failed);
	Ok(state)
}

/// The page looks by itself too, but one that is not on screen may do so only once a minute.
fn changed(app: &AppHandle) {
	if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
		let _ = window.eval("window.dispatchEvent(new Event('mica-update'))");
	}
}

fn show(app: &AppHandle, view: View) {
	app.state::<Update>().view(|now| *now = view);
	changed(app);
}

/// Before this program does anything: the helper still has the update, or has to take it up again.
/// Also at sign-in, where a server that starts would keep this program in use.
pub(crate) fn goes_on_elsewhere(config: &Config) -> bool {
	let Some(own) = Release::of(config) else { return false };
	let Ok(Saved { attempt: Some(attempt), .. }) = saved(config) else { return false };
	// Also when this is the new version already: the PC can have gone off between two files.
	if own.version > attempt.version || !attempt.app.is_some_and(|install| install.end.is_none()) {
		return false;
	}
	updates(config).is_ok_and(|folder| is_locked(&folder) || start_helper(&folder).is_ok())
}

pub(crate) fn begin(app: &AppHandle) {
	let Some(own) = Release::of(app.config()) else { return };
	let update = app.state::<Update>();
	// Now, or the page would start the server while this looks after it.
	update.busy.store(true, Ordering::Release);
	let app = app.clone();
	tauri::async_runtime::spawn(async move {
		if let Err(problem) = recover(&app, &own).await {
			eprintln!("the last update could not be looked after: {}", problem.message);
		}
		let update = app.state::<Update>();
		update.busy.store(false, Ordering::Release);
		changed(&app);
		leave_if_hidden(&app);
		loop {
			let next = if update.is_busy() { RETRY_AFTER } else { look(&app, &own).await };
			tokio::select! {
				() = tokio::time::sleep(next) => {}
				() = update.look_now.notified() => {}
			}
		}
	});
}

/// Look once, and say when to look again.
async fn look(app: &AppHandle, own: &Release) -> Duration {
	let update = app.state::<Update>();
	update.view(|view| view.looking = true);
	changed(app);
	let result = fetch(app, own).await;
	let waits = update.view(|view| {
		view.looking = false;
		if !update.is_busy() {
			view.problem = result.as_ref().err().cloned();
			if result.is_err() && view.phase == Phase::Downloading {
				view.phase = Phase::Unknown;
			}
		}
		view.phase == Phase::Waiting
	});
	changed(app);
	if result.is_err() || waits {
		RETRY_AFTER
	} else {
		LOOK_AFTER
	}
}

async fn fetch(app: &AppHandle, own: &Release) -> Result<(), Problem> {
	let update = app.state::<Update>();
	let despite_cost = update.despite_cost.swap(false, Ordering::AcqRel);
	if local::is_setting_up(app)? {
		update.keep(None);
		update.view(|view| *view = View::default());
		return Ok(());
	}
	let newest = own.latest().await?;
	let server = local::server(app).await;
	let Some(plan) = plan(own, newest, &server) else {
		if !update.is_busy() {
			update.keep(None);
			update.view(|view| *view = View { phase: Phase::Current, looking: true, ..View::default() });
			clean(app.config(), None);
		}
		return Ok(());
	};
	let has = update.ready();
	if has.as_ref().is_some_and(|ready| ready.plan.is_same(&plan)) {
		return Ok(());
	}
	// An offer that is there stays until there is a better one.
	let show = |phase| {
		if has.is_none() && !update.is_busy() {
			update.view(|view| *view = View { looking: true, ..plan.view(phase) });
			changed(app);
		}
	};
	if plan.server && !despite_cost && costs_money() {
		show(Phase::Waiting);
		return Ok(());
	}
	show(Phase::Downloading);
	let files = download(app, &plan).await?;
	if !update.is_busy() {
		let version = plan.release.version.clone();
		update.view(|view| *view = plan.view(Phase::Ready));
		update.keep(Some(Ready { plan, files }));
		clean(app.config(), Some(&version));
	}
	Ok(())
}

async fn download(app: &AppHandle, plan: &Plan) -> Result<Vec<Checked>, Problem> {
	let folder = updates(app.config())?.join(plan.release.version.to_string());
	let report = |done, total| {
		app.state::<Update>().view(|view| {
			if view.phase == Phase::Downloading {
				(view.done, view.total) = (done, total);
			}
		});
	};
	Ok(plan.release.files(&plan.names(), &folder, &report).await?)
}

/// The copy that just opened this app can still be running. It goes the next time.
fn clean(config: &Config, keep: Option<&Version>) {
	let home = std::env::current_exe().ok().and_then(|own| files_in(own.parent()?).ok());
	for path in home.unwrap_or_default().iter().filter(|path| path.extension().is_some_and(|extension| extension == GONE)) {
		let _ = std::fs::remove_file(path);
	}
	let keep = keep.map(|version| version.to_string());
	let Ok(entries) = updates(config).and_then(|folder| std::fs::read_dir(folder).map_err(unexpected)) else { return };
	for entry in entries.flatten() {
		if keep.as_deref().is_some_and(|keep| entry.file_name() == keep) {
			continue;
		}
		let _ = std::fs::remove_dir_all(entry.path()).or_else(|_| std::fs::remove_file(entry.path()));
	}
}

#[cfg(windows)]
fn costs_money() -> bool {
	use windows::Networking::Connectivity::{NetworkCostType, NetworkInformation};
	NetworkInformation::GetInternetConnectionProfile()
		.and_then(|profile| profile.GetConnectionCost())
		.and_then(|cost| cost.NetworkCostType())
		.is_ok_and(|kind| kind == NetworkCostType::Fixed || kind == NetworkCostType::Variable)
}

#[cfg(not(windows))]
fn costs_money() -> bool {
	false
}

fn click(app: &AppHandle, only_app: bool) -> Result<(), Problem> {
	let update = app.state::<Update>();
	if update.busy.swap(true, Ordering::AcqRel) {
		return Ok(());
	}
	let ready = update.ready();
	let refused = match local::is_setting_up(app) {
		Err(problem) => Some(problem),
		Ok(true) => Some(unexpected("The server on this PC is being set up")),
		Ok(false) if ready.is_none() && !only_app => Some(unexpected("No update is ready")),
		Ok(false) => None,
	};
	if let Some(problem) = refused {
		update.busy.store(false, Ordering::Release);
		return Err(problem);
	}
	update.view(|view| {
		*view = match &ready {
			Some(ready) if ready.plan.server && !only_app => ready.plan.view(Phase::Server),
			Some(ready) => View { server: false, ..ready.plan.view(Phase::App) },
			None => View { phase: Phase::Downloading, server: false, problem: None, ..view.clone() },
		}
	});
	let app = app.clone();
	tauri::async_runtime::spawn(async move {
		let result = async {
			save(app.config(), |saved| saved.failed = None)?;
			let ready = match ready {
				Some(ready) => ready,
				None => Arc::new(fetch_app(&app).await?),
			};
			install(&app, &ready, only_app).await
		};
		if let Err(problem) = result.await {
			let attempt = saved(app.config()).ok().and_then(|saved| saved.attempt);
			let version = app.state::<Update>().view(|view| view.version.clone());
			if let Some(version) = version {
				let attempt = attempt.unwrap_or(Attempt { version, server: None, app: None });
				settle(&app, attempt, Some(problem)).await;
			}
		}
		let update = app.state::<Update>();
		update.view(|view| match update.ready() {
			Some(ready) => *view = ready.plan.view(Phase::Ready),
			None => *view = View::default(),
		});
		update.busy.store(false, Ordering::Release);
		update.look_again();
		changed(&app);
		leave_if_hidden(&app);
	});
	Ok(())
}

/// The installer alone, when the files of the server are what cannot be had.
async fn fetch_app(app: &AppHandle) -> Result<Ready, Problem> {
	let own = Release::of(app.config()).ok_or_else(|| unexpected("This app has no release"))?;
	let newest = own.latest().await?.ok_or_else(|| unexpected("There is no newer version"))?;
	let plan = Plan { release: newest.release, protocol: newest.protocol, app: true, server: false };
	show(app, plan.view(Phase::Downloading));
	let files = download(app, &plan).await?;
	Ok(Ready { plan, files })
}

/// Comes back after the server alone, or when something failed. With the app, this program ends.
async fn install(app: &AppHandle, ready: &Arc<Ready>, only_app: bool) -> Result<(), Problem> {
	let plan = &ready.plan;
	let version = plan.release.version.clone();
	let mut attempt = Attempt { version: version.clone(), server: None, app: None };
	if plan.server && !only_app {
		let before = match local::server(app).await {
			Server::Missing => None,
			Server::Unknown(problem) => return Err(problem),
			Server::There { version: has, protocol } => (has < version).then_some(protocol),
		};
		if let Some(protocol) = before {
			attempt.server = Some(Before { protocol });
			save(app.config(), |saved| saved.attempt = Some(attempt.clone()))?;
			let with = ready.clone();
			blocking(move || {
				let bundle = with.file(BUNDLE)?.path.to_string_lossy();
				local::script_in_turn(&["update", "-Bundle", &bundle])
			})
			.await?;
		}
	}
	if !plan.app {
		save(app.config(), |saved| saved.attempt = None)?;
		app.state::<Update>().keep(None);
		return Ok(());
	}
	app.state::<Update>().view(|view| view.phase = Phase::App);
	changed(app);
	let own = std::env::current_exe().map_err(unexpected)?;
	let home = own.parent().ok_or_else(|| unexpected("This program is in no folder"))?.to_owned();
	attempt.app = Some(Install {
		home: home.clone(),
		signature: ready.file(SETUP)?.signature.clone(),
		open: !is_hidden(app),
		tries: 0,
		end: None,
	});
	let config = app.config().clone();
	blocking(move || {
		let folder = updates(&config)?;
		copy_files(&home, &folder.join("old")).map_err(unexpected)?;
		copy_file(&own, &folder.join(HELPER)).map_err(unexpected)?;
		save(&config, |saved| saved.attempt = Some(attempt))?;
		let command = format!("\"{}\" {INSTALL_UPDATE}", folder.join(HELPER).display());
		mica_pc::run_at_sign_in(SignIn::Once, RUN_ONCE_VALUE, Some(&command)).map_err(unexpected)?;
		flush_registry();
		start_helper(&folder)
	})
	.await?;
	app.exit(0);
	std::future::pending().await
}

/// Windows would do it within a minute. Without it, a power cut leaves no way back at the next sign-in.
fn flush_registry() {
	#[cfg(windows)]
	unsafe {
		use windows::Win32::System::Registry::{RegFlushKey, HKEY_CURRENT_USER};
		let _ = RegFlushKey(HKEY_CURRENT_USER);
	}
}

fn flush(path: &Path) -> std::io::Result<()> {
	File::options().write(true).open(path)?.sync_all()
}

/// One that is the same already can be in use.
fn copy_file(from: &Path, to: &Path) -> std::io::Result<()> {
	if std::fs::read(to).is_ok_and(|there| std::fs::read(from).is_ok_and(|new| new == there)) {
		return Ok(());
	}
	std::fs::copy(from, to)?;
	flush(to)
}

/// The files of a folder, without the folders in it. One that fails does not stop the others.
fn copy_files(from: &Path, to: &Path) -> std::io::Result<()> {
	std::fs::create_dir_all(to)?;
	let mut result = Ok(());
	for path in files_in(from)? {
		result = result.and(copy_file(&path, &to.join(path.file_name().unwrap_or_default())));
	}
	result
}

fn files_in(folder: &Path) -> std::io::Result<Vec<PathBuf>> {
	Ok(std::fs::read_dir(folder)?.flatten().map(|entry| entry.path()).filter(|path| path.is_file()).collect())
}

/// After something failed or was cut off. Leaves a server that works with this app, and says what
/// happened.
async fn settle(app: &AppHandle, attempt: Attempt, problem: Option<Problem>) {
	let _ = mica_pc::run_at_sign_in(SignIn::Once, RUN_ONCE_VALUE, None);
	let mut works = true;
	let mut problem = problem;
	if let Some(before) = attempt.server.clone() {
		app.state::<Update>().view(|view| view.phase = Phase::Back);
		changed(app);
		match blocking(move || back(&before)).await {
			Ok(version) => {
				// The server was all there was to do, and it got there after all.
				if problem.is_none() && version.is_some_and(|version| version >= attempt.version) && !is_newer(app, &attempt) {
					let _ = save(app.config(), |saved| saved.attempt = None);
					return;
				}
			}
			Err(found) => {
				works = false;
				problem = problem.or(Some(found));
			}
		}
	}
	let problem = problem.unwrap_or_else(|| Problem::new("interrupted", ""));
	let failed = Failed { version: attempt.version, problem, works };
	if let Err(problem) = save(app.config(), |saved| *saved = Saved { attempt: None, failed: Some(failed) }) {
		eprintln!("the failed update could not be saved: {}", problem.message);
	}
}

fn is_newer(app: &AppHandle, attempt: &Attempt) -> bool {
	Release::of(app.config()).is_some_and(|own| attempt.version > own.version)
}

/// `start` ends an update that was cut off. A new server that this app can talk to stays: going back
/// would cut off running commands once more, and can lose what was set since.
fn back(before: &Before) -> Result<Option<Version>, Problem> {
	let mut report = local::script_in_turn(&["start"])?;
	if must_go_back(before, &report) {
		report = local::script_in_turn(&["rollback"])?;
	}
	Ok(report["version"].as_str().and_then(release::version))
}

fn must_go_back(before: &Before, now: &Value) -> bool {
	let fits = |protocol: Option<u64>| protocol.map(|number| number.to_string()).as_deref() == Some(PROTOCOL);
	fits(before.protocol) && !fits(now["protocolVersion"].as_u64()) && now["previousVersion"].is_string()
}

/// What the last run of this program, or the helper, left behind.
async fn recover(app: &AppHandle, own: &Release) -> Result<(), Problem> {
	let Some(attempt) = saved(app.config())?.attempt else { return Ok(()) };
	if is_done(&own.version, &attempt) {
		let _ = mica_pc::run_at_sign_in(SignIn::Once, RUN_ONCE_VALUE, None);
		return save(app.config(), |saved| *saved = Saved::default()).map(drop);
	}
	let problem = match &attempt.app {
		None | Some(Install { end: None, .. }) => None,
		Some(Install { end: Some(Ok(())), .. }) => Some(Problem::new("install_failed", "The old version is still there")),
		Some(Install { end: Some(Err(problem)), .. }) => Some(problem.clone()),
	};
	// This program is the new one, but not every file beside it has to be. Only the installer helps.
	let problem = if attempt.app.is_some() && own.version == attempt.version {
		Some(Problem::new("install_failed", problem.map_or_else(String::new, |problem| problem.message)))
	} else {
		problem
	};
	app.state::<Update>().view(|view| {
		*view = View { version: Some(attempt.version.clone()), app: attempt.app.is_some(), ..View::default() };
	});
	settle(app, attempt, problem).await;
	Ok(())
}

/// The new program alone does not say so: the PC can have gone off between two files.
fn is_done(own: &Version, attempt: &Attempt) -> bool {
	let installed = attempt.app.as_ref().is_some_and(|install| install.end == Some(Ok(())));
	own > &attempt.version || (installed && own == &attempt.version)
}

/// The window was closed meanwhile, and there is no tray icon to leave behind.
fn leave_if_hidden(app: &AppHandle) {
	if !is_hidden(app) {
		return;
	}
	if let Ok(Saved { failed: Some(failed), .. }) = saved(app.config()) {
		local::notify(&format!("The update to mica {} failed", failed.version));
	}
	app.exit(0);
}

fn lock(folder: &Path) -> std::io::Result<File> {
	let mut options = File::options();
	options.create(true).write(true).truncate(false);
	#[cfg(windows)]
	{
		use std::os::windows::fs::OpenOptionsExt;
		options.share_mode(0);
	}
	options.open(folder.join("lock"))
}

fn is_locked(folder: &Path) -> bool {
	const ERROR_SHARING_VIOLATION: i32 = 32;
	lock(folder).is_err_and(|error| error.raw_os_error() == Some(ERROR_SHARING_VIOLATION))
}

/// Returns once it has taken over. Something that stops it, such as a virus scanner, shows here while
/// the app is still open.
fn start_helper(folder: &Path) -> Result<(), Problem> {
	let mut helper: Child = hidden(&folder.join(HELPER))
		.arg(INSTALL_UPDATE)
		.current_dir(folder)
		.stdin(Stdio::null())
		.stdout(Stdio::null())
		.stderr(Stdio::null())
		.spawn()
		.map_err(|error| Problem::new("install_failed", error.to_string()))?;
	let started = Instant::now();
	while started.elapsed() < HELPER_LIMIT {
		if let Ok(Some(status)) = helper.try_wait() {
			return Err(Problem::new("install_failed", format!("{HELPER}: {status}")));
		}
		if is_locked(folder) {
			return Ok(());
		}
		std::thread::sleep(Duration::from_millis(100));
	}
	let _ = helper.kill();
	Err(Problem::new("install_failed", format!("{HELPER} did not start")))
}

/// What the copy does, without a window: run the installer, and open mica again.
pub(crate) fn install_without_window(config: &Config) {
	let Some(own) = Release::of(config) else { return };
	let Ok(folder) = updates(config) else { return };
	// The app looks at it at the same time.
	let taken = (0..50).find_map(|_| {
		lock(&folder).map_err(|_| std::thread::sleep(Duration::from_millis(50))).ok()
	});
	let Some(taken) = taken else { return };
	let Ok(Saved { attempt: Some(attempt), .. }) = saved(config) else { return };
	let Some(install) = attempt.app.clone().filter(|install| install.end.is_none()) else { return };
	let note = |change: &dyn Fn(&mut Install)| {
		let save = || {
			save(config, |saved| {
				if let Some(install) = saved.attempt.as_mut().and_then(|attempt| attempt.app.as_mut()) {
					change(install);
				}
			})
		};
		// A virus scanner can have the file open for a moment.
		(0..20).any(|_| save().is_ok() || {
			std::thread::sleep(Duration::from_millis(100));
			false
		})
	};
	let counted = note(&|install| install.tries += 1);
	let end = if !counted || install.tries >= MAX_TRIES {
		Err(Problem::new("interrupted", ""))
	} else {
		run_setup(&own, &folder, &attempt.version, &install)
	};
	// The installer can have written some of its files.
	let end = end.map_err(|problem| match restore(&folder.join("old"), &install.home) {
		Ok(()) => problem,
		Err(error) => Problem::new(&problem.code, format!("{}\n{error}", problem.message)),
	});
	if !note(&|install| install.end = Some(end.clone())) {
		// On a full disk, for example. mica does not open before an attempt has ended.
		let _ = std::fs::remove_file(folder.with_file_name("update.json"));
	}
	let _ = mica_pc::run_at_sign_in(SignIn::Once, RUN_ONCE_VALUE, None);
	drop(taken);
	let mut mica = std::process::Command::new(install.home.join("mica-desktop.exe"));
	if !install.open {
		// What Windows started at sign-in made way for this.
		mica.arg(local::START_SERVER);
	}
	let _ = mica.current_dir(&install.home).spawn();
}

fn restore(old: &Path, home: &Path) -> std::io::Result<()> {
	let started = Instant::now();
	loop {
		match copy_files(old, home) {
			Err(_) if started.elapsed() < IN_USE_LIMIT => std::thread::sleep(Duration::from_millis(200)),
			result => return result,
		}
		// Nobody can write a program in use, but it can move. Windows holds one that it cannot start for as
		// long as its message about that is open, which at sign-in is until somebody closes it.
		for name in files_in(old)?.iter().filter_map(|path| path.file_name()) {
			let path = home.join(name);
			if is_in_use(&path) {
				let _ = std::fs::rename(&path, path.with_extension(GONE));
			}
		}
	}
}

fn is_in_use(path: &Path) -> bool {
	path.is_file() && File::options().write(true).open(path).is_err()
}

fn run_setup(own: &Release, folder: &Path, version: &Version, install: &Install) -> Result<(), Problem> {
	let release = own.newer(version.clone()).ok_or_else(|| unexpected("This version is not newer"))?;
	wait_until_free(&install.home)?;
	let path = folder.join(version.to_string()).join(SETUP);
	let setup = release.check(path, SETUP.into(), install.signature.clone())?;
	let status = hidden(&setup.path)
		.args(["/P", "/UPDATE"])
		.current_dir(folder)
		.status()
		.map_err(|error| Problem::new("install_failed", error.to_string()))?;
	if status.success() {
		for path in files_in(&install.home).unwrap_or_default() {
			let _ = flush(&path);
		}
		Ok(())
	} else {
		Err(Problem::new("install_failed", format!("{SETUP}: {status}")))
	}
}

/// The app itself ends, and so does what it asked of the bundled `mica-runner.exe`. The installer
/// would stop in the middle on a file that is in use.
fn wait_until_free(home: &Path) -> Result<(), Problem> {
	let started = Instant::now();
	loop {
		let used = files_in(home).map_err(unexpected)?.into_iter().find(|path| {
			path.extension().is_some_and(|extension| extension == "exe") && is_in_use(path)
		});
		match used {
			None => return Ok(()),
			Some(path) if started.elapsed() > IN_USE_LIMIT => {
				return Err(Problem::new("in_use", path.display().to_string()));
			}
			Some(_) => std::thread::sleep(Duration::from_millis(200)),
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::release::tests::release;
	use crate::release::Newer;

	fn there(version: &str) -> Server {
		Server::There { version: Version::parse(version).unwrap(), protocol: Some(1) }
	}

	fn newer(version: &str, has_server: bool) -> Option<Newer> {
		Some(Newer { release: release(version), protocol: None, has_server })
	}

	#[test]
	fn the_page_can_name_no_version_file_or_address() {
		let parse = |value: Value| serde_json::from_value::<Request>(value).is_ok();
		for op in ["state", "check", "download", "update", "update-app", "seen"] {
			assert!(parse(json!({ "op": op })), "{op}");
			for more in ["version", "url", "file", "bundle", "signature"] {
				assert!(!parse(json!({ "op": op, more: "x" })), "{op} {more}");
			}
		}
	}

	#[test]
	fn the_server_comes_along_when_it_is_older_and_never_goes_back() {
		let own = release("1.1.0");
		let unknown = || Server::Unknown(unexpected(""));
		let made = |newest, server: Server| {
			plan(&own, newest, &server).map(|plan| (plan.release.version.to_string(), plan.names()))
		};
		let to = |version: &str, names: &[&'static str]| Some((version.to_owned(), names.to_vec()));
		assert_eq!(made(newer("1.2.0", true), Server::Missing), to("1.2.0", &[SETUP]));
		assert_eq!(made(newer("1.2.0", true), there("1.1.0")), to("1.2.0", &[SETUP, BUNDLE]));
		assert_eq!(made(newer("1.2.0", true), there("1.2.0")), to("1.2.0", &[SETUP]));
		assert_eq!(made(newer("1.2.0", true), unknown()), to("1.2.0", &[SETUP, BUNDLE]));
		assert_eq!(made(newer("1.2.0", false), there("1.1.0")), to("1.2.0", &[SETUP]));
		assert_eq!(made(None, there("1.0.0")), to("1.1.0", &[BUNDLE]));
		assert_eq!(made(None, there("1.1.0")), None);
		assert_eq!(made(None, there("1.3.0")), None);
		assert_eq!(made(None, unknown()), None);
		assert_eq!(made(None, Server::Missing), None);
	}

	#[test]
	fn only_a_server_that_no_longer_fits_goes_back() {
		let own: u64 = PROTOCOL.parse().unwrap();
		let now = |protocol: u64, previous: Value| json!({ "protocolVersion": protocol, "previousVersion": previous });
		let before = |protocol| Before { protocol: Some(protocol) };
		assert!(must_go_back(&before(own), &now(own + 1, json!("1.0.0"))));
		assert!(!must_go_back(&before(own), &now(own, json!("1.0.0"))));
		assert!(!must_go_back(&before(own), &now(own + 1, Value::Null)));
		assert!(!must_go_back(&before(own - 1), &now(own, json!("1.0.0"))));
		assert!(!must_go_back(&before(own - 1), &now(own + 1, json!("1.0.0"))));
	}

	#[test]
	fn only_an_installer_that_finished_is_an_update() {
		let with = |end| {
			let app = Install { home: "x".into(), signature: "s".into(), open: true, tries: 1, end };
			Attempt { version: Version::new(1, 2, 0), server: None, app: Some(app) }
		};
		let (old, new, later) = (Version::new(1, 1, 0), Version::new(1, 2, 0), Version::new(1, 3, 0));
		assert!(is_done(&new, &with(Some(Ok(())))) && !is_done(&old, &with(Some(Ok(())))));
		for end in [None, Some(Err(Problem::new("interrupted", "")))] {
			assert!(!is_done(&new, &with(end.clone())) && is_done(&later, &with(end)));
		}
		assert!(!is_done(&new, &Attempt { app: None, ..with(None) }));
	}

	#[test]
	fn the_old_files_come_back_although_one_is_in_use() {
		let folder = std::env::temp_dir().join(format!("mica-restore-{}", std::process::id()));
		let (old, home) = (folder.join("old"), folder.join("home"));
		for (path, text) in [(&old, "old"), (&home, "cut off")] {
			std::fs::create_dir_all(path).unwrap();
			std::fs::write(path.join("mica-desktop.exe"), text).unwrap();
		}
		let mut used = File::options();
		used.read(true);
		#[cfg(windows)]
		std::os::windows::fs::OpenOptionsExt::share_mode(&mut used, 1 | 4);
		let _used = used.open(home.join("mica-desktop.exe")).unwrap();
		restore(&old, &home).unwrap();
		assert_eq!(std::fs::read(home.join("mica-desktop.exe")).unwrap(), b"old");
		std::fs::remove_dir_all(folder).unwrap();
	}

	#[test]
	fn what_is_saved_comes_back_and_a_broken_file_counts_as_nothing() {
		let path = std::env::temp_dir().join(format!("mica-update-{}.json", std::process::id()));
		let problem = Problem::new("install_failed", "x");
		let install = Install { home: "C:\\mica".into(), signature: "s".into(), open: true, tries: 1, end: Some(Err(problem)) };
		let attempt = Attempt { version: Version::new(1, 2, 0), server: Some(Before { protocol: Some(44) }), app: Some(install) };
		let saved = Saved { attempt: Some(attempt), failed: None };
		std::fs::write(&path, serde_json::to_vec(&saved).unwrap()).unwrap();
		assert_eq!(read(&path), saved);
		std::fs::write(&path, "{").unwrap();
		assert_eq!(read(&path), Saved::default());
		std::fs::remove_file(path).unwrap();
	}
}
