//! What Windows keeps for the signed-in user: what starts at sign-in, and the PATH.

use std::ffi::OsString;
use std::path::PathBuf;

/// When a program is started.
#[derive(Clone, Copy)]
pub enum SignIn {
	Always,
	/// The next time only.
	Once,
}

/// Start a command line when the user signs in, or no longer with None. Needs no administrator.
pub fn run_at_sign_in(when: SignIn, name: &str, command: Option<&str>) -> std::io::Result<()> {
	os::run_at_sign_in(when, name, command)
}

/// The PATH as it is saved now, then what this process has besides. A program that runs for days
/// would otherwise not see what was installed meanwhile, such as Git.
pub(crate) fn path() -> OsString {
	let own = std::env::var_os("PATH").unwrap_or_default();
	let Some(saved) = os::saved_path() else { return own };
	let mut folders: Vec<PathBuf> = Vec::new();
	for folder in std::env::split_paths(&saved).chain(std::env::split_paths(&own)) {
		if !folder.as_os_str().is_empty() && !folders.contains(&folder) {
			folders.push(folder);
		}
	}
	std::env::join_paths(folders).unwrap_or(own)
}

/// The program an agent's command would start.
pub fn find_program(file: &str) -> Option<PathBuf> {
	std::env::split_paths(&path())
		.filter(|folder| folder.is_absolute())
		.map(|folder| folder.join(file))
		.find(|program| program.is_file())
}

#[cfg(windows)]
mod os {
	use super::SignIn;
	use std::ffi::OsString;
	use std::os::windows::ffi::OsStringExt;
	use windows_sys::Win32::Foundation::{CloseHandle, ERROR_FILE_NOT_FOUND};
	use windows_sys::Win32::Security::{TOKEN_DUPLICATE, TOKEN_QUERY};
	use windows_sys::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock};
	use windows_sys::Win32::System::Registry::{
		RegDeleteKeyValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ,
	};
	use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

	fn wide(text: &str) -> Vec<u16> {
		text.encode_utf16().chain([0]).collect()
	}

	pub fn run_at_sign_in(when: SignIn, name: &str, command: Option<&str>) -> std::io::Result<()> {
		let key = wide(match when {
			SignIn::Always => r"Software\Microsoft\Windows\CurrentVersion\Run",
			SignIn::Once => r"Software\Microsoft\Windows\CurrentVersion\RunOnce",
		});
		let name = wide(name);
		let code = unsafe {
			match command.map(wide) {
				Some(command) => RegSetKeyValueW(
					HKEY_CURRENT_USER,
					key.as_ptr(),
					name.as_ptr(),
					REG_SZ,
					command.as_ptr().cast(),
					(command.len() * 2) as u32,
				),
				None => match RegDeleteKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr()) {
					ERROR_FILE_NOT_FOUND => 0,
					code => code,
				},
			}
		};
		if code == 0 {
			Ok(())
		} else {
			Err(std::io::Error::from_raw_os_error(code as i32))
		}
	}

	pub fn saved_path() -> Option<OsString> {
		unsafe {
			let mut token = std::ptr::null_mut();
			if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE, &mut token) == 0 {
				return None;
			}
			let mut block = std::ptr::null_mut();
			let made = CreateEnvironmentBlock(&mut block, token, 0);
			CloseHandle(token);
			if made == 0 {
				return None;
			}
			let mut at = block as *const u16;
			let mut path = None;
			while *at != 0 {
				let length = (0..).take_while(|&index| *at.add(index) != 0).count();
				let entry = std::slice::from_raw_parts(at, length);
				if String::from_utf16_lossy(&entry[..length.min(5)]).eq_ignore_ascii_case("path=") {
					path = Some(OsString::from_wide(&entry[5..]));
				}
				at = at.add(length + 1);
			}
			DestroyEnvironmentBlock(block);
			path
		}
	}
}

#[cfg(not(windows))]
mod os {
	use super::SignIn;
	use std::ffi::OsString;

	pub fn run_at_sign_in(_: SignIn, _: &str, _: Option<&str>) -> std::io::Result<()> {
		Ok(())
	}

	pub fn saved_path() -> Option<OsString> {
		None
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_program_is_found_by_its_full_path_and_the_path_has_no_folder_twice() {
		let file = if cfg!(windows) { "cmd.exe" } else { "sh" };
		assert!(find_program(file).unwrap().is_absolute());
		assert!(find_program("mica-no-such-program.exe").is_none());
		let path = path();
		let folders: Vec<_> = std::env::split_paths(&path).collect();
		assert!(!folders.is_empty());
		for (index, folder) in folders.iter().enumerate() {
			assert!(!folders[..index].contains(folder), "{folder:?}");
		}
	}
}
