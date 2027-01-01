//! What the runner keeps in `%LOCALAPPDATA%\mica-runner`: which servers may use this PC and how,
//! what it says about them while it runs, and a log.

use std::cell::RefCell;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::time::Duration;

use mica_pc::Settings;
use serde::{Deserialize, Serialize};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

const LOG_BYTES: u64 = 1024 * 1024;
const CONFIG: &str = "servers.bin";
/// The one pairing and its confirmation mode, as runners before `servers.bin` kept them.
const OLD_PAIRING: &str = "pairing.bin";
const OLD_CONFIRMATION: &str = "confirmation";

/// A server this PC is paired with. Sealed as one, so that no part can be swapped alone.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct Server {
	pub server: String,
	pub device: String,
	pub credential: String,
	/// Agents of this server may work here.
	pub allowed: bool,
	/// Nobody is asked before they get access. Only `mica-runner allow always` sets it.
	pub always: bool,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Config {
	pub servers: Vec<Server>,
	/// None until the user chose folders.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub settings: Option<Settings>,
}

impl Config {
	pub fn server(&self, server: &str) -> Option<&Server> {
		self.servers.iter().find(|entry| entry.server == server)
	}

	/// Add a server that was just paired, or give a known one its new credential.
	pub fn paired(&mut self, server: &str, device: String, credential: String) {
		let always = self.server(server).is_some_and(|entry| entry.always);
		self.servers.retain(|entry| entry.server != server);
		self.servers.push(Server { server: server.into(), device, credential, allowed: true, always });
	}

	pub fn is_used(&self) -> bool {
		self.servers.iter().any(|entry| entry.allowed)
	}
}

/// What a running runner last learned about a server, for the desktop app to show.
#[derive(Serialize, Deserialize, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Status {
	/// Under which id the server offers this PC.
	#[serde(skip_serializing_if = "Option::is_none")]
	pub device_id: Option<String>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub problem: Option<String>,
	/// Only pairing again helps.
	pub refused: bool,
}

/// What is true for as long as a process of this user holds a file open.
#[derive(Clone, Copy)]
pub enum Fact<'a> {
	Running,
	/// The running one is new enough to change with its own file, `servers.bin` and the rest.
	Follows,
	/// It may still have something running for this server.
	Serving(&'a str),
	/// The server took this machine as a PC and still answers.
	Connected(&'a str),
	Saving,
}

impl Fact<'_> {
	fn file(self) -> String {
		match self {
			Self::Running => "running".into(),
			Self::Follows => "follows".into(),
			Self::Serving(server) => file_for("serving", server),
			Self::Connected(server) => file_for("connected", server),
			Self::Saving => "saving".into(),
		}
	}
}

fn file_for(kind: &str, server: &str) -> String {
	let plain = |letter: char| letter.is_ascii_alphanumeric() || matches!(letter, '.' | '-');
	format!("{kind}-{}", server.replace(|letter| !plain(letter), "_"))
}

pub struct Store {
	folder: PathBuf,
	/// Read many times a minute, and Windows decrypts it each time.
	last: RefCell<Option<(Vec<u8>, Config)>>,
}

impl Store {
	pub fn open() -> Result<Self, String> {
		let folder = std::env::var_os("LOCALAPPDATA").ok_or("LOCALAPPDATA is not set")?;
		Self::at(PathBuf::from(folder).join("mica-runner"))
	}

	fn at(folder: PathBuf) -> Result<Self, String> {
		fs::create_dir_all(&folder)
			.map_err(|error| format!("Cannot create {}: {error}", folder.display()))?;
		Ok(Self { folder, last: RefCell::new(None) })
	}

	pub fn read(&self) -> Result<Config, String> {
		// Somebody may replace it at this moment.
		for _ in 0..5 {
			match fs::read(self.folder.join(CONFIG)) {
				Ok(sealed) => return self.unseal(sealed),
				Err(error) if error.kind() == std::io::ErrorKind::NotFound => return self.read_old(),
				Err(_) => std::thread::sleep(Duration::from_millis(20)),
			}
		}
		Err(format!("Cannot read {}", self.folder.join(CONFIG).display()))
	}

	fn unseal(&self, sealed: Vec<u8>) -> Result<Config, String> {
		if let Some((_, config)) = self.last.borrow().as_ref().filter(|(last, _)| *last == sealed) {
			return Ok(config.clone());
		}
		let config: Config = open_sealed(&sealed)?;
		*self.last.borrow_mut() = Some((sealed, config.clone()));
		Ok(config)
	}

	fn read_old(&self) -> Result<Config, String> {
		#[derive(Deserialize)]
		struct Pairing {
			server: String,
			device: String,
			credential: String,
		}
		let Ok(sealed) = fs::read(self.folder.join(OLD_PAIRING)) else { return Ok(Config::default()) };
		let Pairing { server, device, credential } = open_sealed(&sealed)?;
		// Anything but the exact word means ask.
		let always =
			fs::read(self.folder.join(OLD_CONFIRMATION)).is_ok_and(|mode| mode == b"always");
		let server = Server { server, device, credential, allowed: true, always };
		Ok(Config { servers: vec![server], settings: None })
	}

	/// Change what is saved. Two programs that do so at once take turns.
	pub fn update(&self, change: impl FnOnce(&mut Config)) -> Result<Config, String> {
		let _turn = self.hold_soon(Fact::Saving).ok_or("Another program is changing the settings")?;
		let mut config = self.read()?;
		change(&mut config);
		let bytes = serde_json::to_vec(&config).map_err(|error| error.to_string())?;
		self.replace(CONFIG, &os::protect(&bytes).ok_or("Windows could not encrypt the settings")?)?;
		for old in [OLD_PAIRING, OLD_CONFIRMATION] {
			let _ = fs::remove_file(self.folder.join(old));
		}
		Ok(config)
	}

	/// Before pairing, which is the way out when Windows can no longer decrypt what is saved.
	pub fn drop_unreadable(&self) {
		for name in [CONFIG, OLD_PAIRING] {
			let path = self.folder.join(name);
			if fs::read(&path).is_ok_and(|sealed| os::unprotect(&sealed).is_none()) {
				let _ = fs::remove_file(path);
			}
		}
	}

	pub fn status(&self, server: &str) -> Status {
		fs::read(self.folder.join(file_for("status", server)))
			.ok()
			.and_then(|bytes| serde_json::from_slice(&bytes).ok())
			.unwrap_or_default()
	}

	pub fn set_status(&self, server: &str, status: &Status) {
		if *status != self.status(server) {
			let _ = self.replace(&file_for("status", server), &serde_json::to_vec(status).unwrap_or_default());
		}
	}

	pub fn remove(&self) {
		let _ = fs::remove_dir_all(&self.folder);
	}

	fn replace(&self, name: &str, bytes: &[u8]) -> Result<(), String> {
		let path = self.folder.join(name);
		let next = self.folder.join(format!("{name}.new"));
		fs::write(&next, bytes)
			.and_then(|()| fs::rename(&next, &path))
			.map_err(|error| format!("Cannot save {}: {error}", path.display()))
	}

	/// None when another process holds this. Windows releases it when the holder ends, however
	/// that happens, so it never says more than is true.
	pub fn hold(&self, fact: Fact) -> Option<File> {
		os::hold(&self.folder.join(fact.file()))
	}

	/// A process that looks at this moment is in the way for an instant.
	pub fn hold_soon(&self, fact: Fact) -> Option<File> {
		(0..20).find_map(|_| {
			self.hold(fact).or_else(|| {
				std::thread::sleep(Duration::from_millis(50));
				None
			})
		})
	}

	pub fn is_held(&self, fact: Fact) -> bool {
		os::is_held(&self.folder.join(fact.file()))
	}

	/// Wait until the fact is so, or is no longer so.
	pub fn becomes(&self, fact: Fact, held: bool, within: Duration) -> bool {
		let until = std::time::Instant::now() + within;
		while self.is_held(fact) != held {
			if std::time::Instant::now() >= until {
				return false;
			}
			std::thread::sleep(Duration::from_millis(50));
		}
		true
	}

	pub fn log(&self, line: &str) {
		let at = OffsetDateTime::now_utc().replace_nanosecond(0).ok();
		let at = at.and_then(|at| at.format(&Rfc3339).ok()).unwrap_or_default();
		let line = format!("{at} {line}\n");
		let _ = std::io::stderr().write_all(line.as_bytes());
		let path = self.folder.join("runner.log");
		if fs::metadata(&path).is_ok_and(|file| file.len() >= LOG_BYTES) {
			let _ = fs::rename(&path, self.folder.join("runner.old.log"));
		}
		let _ = OpenOptions::new()
			.create(true)
			.append(true)
			.open(&path)
			.and_then(|mut file| file.write_all(line.as_bytes()));
	}
}

fn open_sealed<T: serde::de::DeserializeOwned>(sealed: &[u8]) -> Result<T, String> {
	os::unprotect(sealed)
		.and_then(|bytes| serde_json::from_slice(&bytes).ok())
		.ok_or_else(|| "This Windows account cannot read the saved pairing. Pair again".into())
}

#[cfg(windows)]
mod os {
	use std::fs::{File, OpenOptions};
	use std::os::windows::fs::OpenOptionsExt;
	use std::path::Path;
	use std::ptr::{null, null_mut};
	use windows_sys::Win32::Foundation::{LocalFree, ERROR_SHARING_VIOLATION};
	use windows_sys::Win32::Security::Cryptography::{
		CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
	};

	/// Encrypted with a key only this Windows account has.
	pub fn protect(bytes: &[u8]) -> Option<Vec<u8>> {
		convert(bytes, |from, to| unsafe {
			CryptProtectData(from, null(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, to)
		})
	}

	pub fn unprotect(bytes: &[u8]) -> Option<Vec<u8>> {
		convert(bytes, |from, to| unsafe {
			CryptUnprotectData(from, null_mut(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, to)
		})
	}

	fn convert(
		bytes: &[u8],
		call: impl FnOnce(*const CRYPT_INTEGER_BLOB, *mut CRYPT_INTEGER_BLOB) -> i32,
	) -> Option<Vec<u8>> {
		let from =
			CRYPT_INTEGER_BLOB { cbData: bytes.len() as u32, pbData: bytes.as_ptr().cast_mut() };
		let mut to = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
		if call(&from, &mut to) == 0 || to.pbData.is_null() {
			return None;
		}
		unsafe {
			let out = std::slice::from_raw_parts(to.pbData, to.cbData as usize).to_vec();
			LocalFree(to.pbData.cast());
			Some(out)
		}
	}

	pub fn hold(path: &Path) -> Option<File> {
		OpenOptions::new().create(true).truncate(false).write(true).share_mode(0).open(path).ok()
	}

	pub fn is_held(path: &Path) -> bool {
		File::open(path).is_err_and(|error| {
			error.raw_os_error() == Some(ERROR_SHARING_VIOLATION as i32)
		})
	}
}

#[cfg(not(windows))]
mod os {
	use std::fs::File;
	use std::path::Path;

	pub fn protect(bytes: &[u8]) -> Option<Vec<u8>> {
		Some(bytes.to_vec())
	}

	pub fn unprotect(bytes: &[u8]) -> Option<Vec<u8>> {
		Some(bytes.to_vec())
	}

	pub fn hold(path: &Path) -> Option<File> {
		File::create(path).ok().filter(|file| file.try_lock().is_ok())
	}

	pub fn is_held(path: &Path) -> bool {
		File::open(path).is_ok_and(|file| file.try_lock().is_err())
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn store(name: &str) -> Store {
		let folder = std::env::temp_dir().join(format!("mica-runner-{name}-{}", std::process::id()));
		let _ = fs::remove_dir_all(&folder);
		Store::at(folder).unwrap()
	}

	fn done(store: Store) {
		fs::remove_dir_all(store.folder).unwrap();
	}

	#[test]
	fn a_pairing_from_before_keeps_its_always_and_can_be_used_by_the_old_program_until_a_change() {
		let store = store("old");
		let old = r#"{"server":"https://a.example","device":"VM","credential":"pch_secret"}"#;
		let seal = || fs::write(store.folder.join(OLD_PAIRING), os::protect(old.as_bytes()).unwrap());
		seal().unwrap();
		for (mode, always) in [(None, false), (Some("always"), true), (Some("always?"), false)] {
			if let Some(mode) = mode {
				fs::write(store.folder.join(OLD_CONFIRMATION), mode).unwrap();
			}
			let config = store.read().unwrap();
			assert!(matches!(&config.servers[..], [server] if server.allowed && server.always == always
				&& server.server == "https://a.example" && server.credential == "pch_secret"));
		}
		fs::write(store.folder.join(OLD_CONFIRMATION), "always").unwrap();
		assert!(store.folder.join(OLD_PAIRING).exists());
		store.update(|config| config.settings = Some(Settings::default())).unwrap();
		assert!(!store.folder.join(OLD_PAIRING).exists());
		assert!(!store.folder.join(OLD_CONFIRMATION).exists());
		assert!(store.read().unwrap().servers[0].always);
		done(store);
	}

	#[test]
	fn each_server_is_kept_sealed_and_a_new_one_is_asked_about() {
		let store = store("servers");
		store.update(|config| config.paired("https://a.example", "PC".into(), "pch_secret".into())).unwrap();
		store.update(|config| config.servers[0].always = true).unwrap();
		store.update(|config| config.paired("https://b.example", "PC".into(), "pch_b".into())).unwrap();
		let config = store.update(|config| config.paired("https://a.example", "PC".into(), "pch_new".into())).unwrap();
		let of = |server: &str| config.server(server).unwrap();
		assert_eq!(config.servers.len(), 2);
		assert!(of("https://a.example").always && of("https://a.example").credential == "pch_new");
		assert!(!of("https://b.example").always);
		let sealed = fs::read(store.folder.join(CONFIG)).unwrap();
		if cfg!(windows) {
			assert!(!sealed.windows(4).any(|bytes| bytes == b"pch_"));
		}
		fs::write(store.folder.join(CONFIG), &sealed[1..]).unwrap();
		assert!(store.read().is_err());
		assert!(store.update(|_| {}).is_err());
		done(store);
	}

	#[test]
	fn a_fact_is_held_by_one_and_ends_with_the_holder() {
		let store = store("facts");
		assert!(!store.is_held(Fact::Running));
		let running = store.hold(Fact::Running).unwrap();
		assert!(store.is_held(Fact::Running));
		assert!(!store.is_held(Fact::Serving("https://a.example")));
		assert!(store.hold(Fact::Running).is_none());
		drop(running);
		assert!(!store.is_held(Fact::Running));
		done(store);
	}

	#[test]
	fn the_log_keeps_one_older_file_and_stays_small() {
		let store = store("log");
		let line = "x".repeat(LOG_BYTES as usize / 2);
		for _ in 0..7 {
			store.log(&line);
		}
		let size = |name: &str| fs::metadata(store.folder.join(name)).unwrap().len();
		assert!(size("runner.log") < 2 * LOG_BYTES);
		assert!(size("runner.old.log") < 2 * LOG_BYTES);
		done(store);
	}
}
