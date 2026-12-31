//! What the runner keeps in `%LOCALAPPDATA%\mica-runner`: the pairing, whether to ask before
//! agents get access, and a log.

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

const LOG_BYTES: u64 = 1024 * 1024;

#[derive(Serialize, Deserialize)]
pub struct Pairing {
	pub server: String,
	pub device: String,
	pub credential: String,
}

/// What is true for as long as this user's runner holds a file open.
#[derive(Clone, Copy)]
pub enum Fact {
	Running,
	/// The server took this machine as a PC and still answers.
	Connected,
}

impl Fact {
	fn file(self) -> &'static str {
		match self {
			Self::Running => "running",
			Self::Connected => "connected",
		}
	}
}

pub struct Store(PathBuf);

impl Store {
	pub fn open() -> Result<Self, String> {
		let folder = std::env::var_os("LOCALAPPDATA").ok_or("LOCALAPPDATA is not set")?;
		Self::at(PathBuf::from(folder).join("mica-runner"))
	}

	fn at(folder: PathBuf) -> Result<Self, String> {
		fs::create_dir_all(&folder)
			.map_err(|error| format!("Cannot create {}: {error}", folder.display()))?;
		Ok(Self(folder))
	}

	/// The saved pairing as it is on disk, to notice another one.
	pub fn sealed(&self) -> Option<Vec<u8>> {
		fs::read(self.0.join("pairing.bin")).ok()
	}

	/// The server and its credential are sealed as one, so neither can be swapped alone.
	pub fn unseal(sealed: &[u8]) -> Result<Pairing, String> {
		os::unprotect(sealed)
			.and_then(|bytes| serde_json::from_slice(&bytes).ok())
			.ok_or_else(|| "This Windows account cannot read the saved pairing. Pair again.".into())
	}

	pub fn save_pairing(&self, pairing: &Pairing) -> Result<(), String> {
		let bytes = serde_json::to_vec(pairing).map_err(|error| error.to_string())?;
		self.replace("pairing.bin", &os::protect(&bytes).ok_or("Windows could not encrypt the pairing")?)
	}

	/// Anything but the exact word, also a file that cannot be read, means ask.
	pub fn always_allow(&self) -> bool {
		fs::read(self.0.join("confirmation")).is_ok_and(|mode| mode == b"always")
	}

	pub fn set_always_allow(&self, always: bool) -> Result<(), String> {
		// A runner that reads just while the file is replaced would see ask and end all access.
		if always && self.always_allow() {
			return Ok(());
		}
		self.replace("confirmation", if always { b"always" } else { b"ask" })
	}

	fn replace(&self, name: &str, bytes: &[u8]) -> Result<(), String> {
		let path = self.0.join(name);
		let next = self.0.join(format!("{name}.new"));
		fs::write(&next, bytes)
			.and_then(|()| fs::rename(&next, &path))
			.map_err(|error| format!("Cannot save {}: {error}", path.display()))
	}

	/// None when another process holds this. Windows releases it when the holder ends, however
	/// that happens, so it never says more than is true.
	pub fn hold(&self, fact: Fact) -> Option<File> {
		os::hold(&self.0.join(fact.file()))
	}

	pub fn is_held(&self, fact: Fact) -> bool {
		os::is_held(&self.0.join(fact.file()))
	}

	pub fn log(&self, line: &str) {
		let at = OffsetDateTime::now_utc().replace_nanosecond(0).ok();
		let at = at.and_then(|at| at.format(&Rfc3339).ok()).unwrap_or_default();
		let line = format!("{at} {line}\n");
		let _ = std::io::stderr().write_all(line.as_bytes());
		let path = self.0.join("runner.log");
		if fs::metadata(&path).is_ok_and(|file| file.len() >= LOG_BYTES) {
			let _ = fs::rename(&path, self.0.join("runner.old.log"));
		}
		let _ = OpenOptions::new()
			.create(true)
			.append(true)
			.open(&path)
			.and_then(|mut file| file.write_all(line.as_bytes()));
	}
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

	#[test]
	fn it_asks_until_the_user_says_always_and_after_anything_else() {
		let store = store("mode");
		assert!(!store.always_allow());
		store.set_always_allow(true).unwrap();
		assert!(store.always_allow());
		store.set_always_allow(false).unwrap();
		assert!(!store.always_allow());
		fs::write(store.0.join("confirmation"), "always?").unwrap();
		assert!(!store.always_allow());
		fs::remove_dir_all(store.0).unwrap();
	}

	#[test]
	fn a_pairing_comes_back_as_saved_and_a_damaged_one_is_refused() {
		let store = store("pairing");
		assert!(store.sealed().is_none());
		let pairing = Pairing {
			server: "https://mica.example".into(),
			device: "VM".into(),
			credential: "pch_secret".into(),
		};
		store.save_pairing(&pairing).unwrap();
		let sealed = store.sealed().unwrap();
		if cfg!(windows) {
			assert!(!sealed.windows(6).any(|bytes| bytes == b"secret"));
		}
		let back = Store::unseal(&sealed).unwrap();
		assert_eq!(back.server, pairing.server);
		assert_eq!(back.credential, pairing.credential);
		assert!(Store::unseal(&sealed[1..]).is_err());
		fs::remove_dir_all(store.0).unwrap();
	}

	#[test]
	fn a_fact_is_held_by_one_and_ends_with_the_holder() {
		let store = store("facts");
		assert!(!store.is_held(Fact::Running));
		let running = store.hold(Fact::Running).unwrap();
		assert!(store.is_held(Fact::Running));
		assert!(!store.is_held(Fact::Connected));
		assert!(store.hold(Fact::Running).is_none());
		drop(running);
		assert!(!store.is_held(Fact::Running));
		fs::remove_dir_all(store.0).unwrap();
	}

	#[test]
	fn the_log_keeps_one_older_file_and_stays_small() {
		let store = store("log");
		let line = "x".repeat(LOG_BYTES as usize / 2);
		for _ in 0..7 {
			store.log(&line);
		}
		let size = |name: &str| fs::metadata(store.0.join(name)).unwrap().len();
		assert!(size("runner.log") < 2 * LOG_BYTES);
		assert!(size("runner.old.log") < 2 * LOG_BYTES);
		fs::remove_dir_all(store.0).unwrap();
	}
}
