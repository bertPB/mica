//! Git on Windows, which agents use in the user's folders: who its commits are from, and putting it
//! there when it is missing.

use std::path::{Path, PathBuf};
use std::process::Stdio;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::local::hidden;
use crate::release::{client, download, read_all, Failure};

/// Not through winget: that can be missing or not ready yet in a new account, and it would bring
/// a version nobody has tried with mica.
const FILE: &str = "Git-2.56.1.2-64-bit.exe";
const FROM: &str = "https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2";
const SHA256: &str = "4666c08263a3d9e2b2631cc27a4b4b4fac67ce9815470b8fe10219dc09bd8b1f";
const BYTES: u64 = 75_244_576;

/// As the protocol takes it for the server's own git.
const MAX_LENGTH: usize = 254;

#[derive(Serialize, Deserialize, Clone, Default, PartialEq, Debug)]
pub(crate) struct Identity {
	pub(crate) name: String,
	pub(crate) email: String,
}

impl Identity {
	/// On one line each.
	pub(crate) fn cleaned(&self) -> Self {
		let clean = |text: &str| {
			let line: String = text.chars().filter(|letter| !letter.is_control()).take(MAX_LENGTH).collect();
			line.trim().to_owned()
		};
		Self { name: clean(&self.name), email: clean(&self.email) }
	}

	pub(crate) fn is_complete(&self) -> bool {
		!self.name.is_empty() && !self.email.is_empty()
	}
}

pub(crate) fn find() -> Option<PathBuf> {
	mica_pc::find_program("git.exe")
}

fn config(git: &Path, args: &[&str]) -> Option<String> {
	let mut command = hidden(git);
	let output = command.args(["config", "--global"]).args(args).stdin(Stdio::null()).output().ok()?;
	output.status.success().then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

pub(crate) fn identity() -> Identity {
	let Some(git) = find() else { return Identity::default() };
	let read = |key| config(&git, &["--get", key]).unwrap_or_default();
	Identity { name: read("user.name"), email: read("user.email") }.cleaned()
}

/// Write only what Windows' git does not have yet.
pub(crate) fn complete(with: &Identity) {
	let Some(git) = find() else { return };
	let found = identity();
	for (key, has, value) in
		[("user.name", found.name, &with.name), ("user.email", found.email, &with.email)]
	{
		if has.is_empty() && !value.is_empty() {
			config(&git, &[key, value]);
		}
	}
}

/// For this user only, which needs no administrator.
pub(crate) async fn install(folder: &Path, progress: &(dyn Fn(u64, u64) + Sync)) -> Result<(), Failure> {
	std::fs::create_dir_all(folder)?;
	let path = folder.join(FILE);
	download(&client()?, &format!("{FROM}/{FILE}"), &path, &|done| progress(done, BYTES)).await?;
	progress(0, 0);
	let done = tauri::async_runtime::spawn_blocking(move || {
		let mut hash = Sha256::new();
		read_all(&std::fs::File::open(&path)?, |bytes| hash.update(bytes))?;
		let found: String = hash.finalize().iter().map(|byte| format!("{byte:02x}")).collect();
		if found != SHA256 {
			std::fs::remove_file(&path)?;
			return Err(Failure::Damaged);
		}
		// Without a folder it wants the one in Program Files, also for a single user.
		let programs = std::env::var("LOCALAPPDATA").map_err(|error| Failure::Refused(error.to_string()))?;
		hidden(&path)
			.args(["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/NOCANCEL", "/SP-", "/CURRENTUSER"])
			.arg(format!(r"/DIR={programs}\Programs\Git"))
			.status()?;
		// What counts is whether an agent's command finds it.
		find().map(drop).ok_or_else(|| Failure::Refused("Git was not installed".into()))
	});
	done.await.map_err(|error| Failure::Refused(error.to_string()))?
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_name_is_one_line_and_an_empty_one_does_not_count() {
		let typed = Identity { name: " Ann\n Example\0 ".into(), email: " ".into() };
		assert_eq!(typed.cleaned(), Identity { name: "Ann Example".into(), email: String::new() });
		assert!(!typed.cleaned().is_complete());
	}
}
