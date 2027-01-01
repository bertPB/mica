//! One file at a time to or from this PC, in chunks that the server asks for or sends.
//!
//! What arrives goes into a temporary file next to its target. That file is deleted with the
//! `OpenCopy`, so everything that ends a run also cleans up a copy: a lost connection, a revoked
//! grant, a cancel.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

use base64::prelude::{Engine, BASE64_STANDARD};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{is_drive_path, is_uuid, unless_cancelled, RunControl};

/// As `PC_COPY_CHUNK_BYTES` in the protocol.
const CHUNK: usize = 256 * 1024;

pub(super) struct OpenCopy {
	pub(super) session_id: String,
	path: PathBuf,
	partial: PathBuf,
	file: Mutex<Option<File>>,
}

impl Drop for OpenCopy {
	fn drop(&mut self) {
		// Windows deletes no open file. After the copy took its name this finds nothing.
		if let Ok(file) = self.file.get_mut() {
			*file = None;
		}
		let _ = std::fs::remove_file(&self.partial);
	}
}

pub(super) fn read(path: &Path, offset: u64, length: usize) -> Result<Value, String> {
	let shown = path.display();
	if !is_drive_path(&path.to_string_lossy()) || length > CHUNK {
		return Err(format!("Cannot copy {shown}."));
	}
	let failed = |error: std::io::Error| format!("Cannot read {shown}: {error}");
	// Checked first, because Windows says "access denied" for opening a folder.
	if path.is_dir() {
		return Err(format!("{shown} is a folder. Pack it into one file first."));
	}
	let mut file = File::open(path).map_err(failed)?;
	let metadata = file.metadata().map_err(failed)?;
	let modified = metadata
		.modified()
		.ok()
		.and_then(|time| time.duration_since(UNIX_EPOCH).ok())
		.map_or(0, |time| time.as_nanos());
	let mut data = Vec::with_capacity(length);
	file.seek(SeekFrom::Start(offset)).map_err(failed)?;
	file.take(length as u64).read_to_end(&mut data).map_err(failed)?;
	Ok(json!({
		"status": "ok",
		"op": "copy-read",
		"data": BASE64_STANDARD.encode(data),
		"size": metadata.len(),
		"modified": modified.to_string(),
	}))
}

pub(super) fn open(id: &str, path: &Path, size: u64, control: &RunControl) -> Result<Value, String> {
	let shown = path.display();
	if !is_drive_path(&path.to_string_lossy()) || !is_uuid(id) {
		return Err(format!("Cannot write {shown}."));
	}
	if path.is_dir() {
		return Err(format!("{shown} is a folder. Name the file in it."));
	}
	if let Some(parent) = path.parent() {
		std::fs::create_dir_all(parent)
			.map_err(|error| format!("Cannot create {}: {error}", parent.display()))?;
	}
	let mut partial = path.as_os_str().to_owned();
	partial.push(format!(".{id}.mica-copy"));
	let partial = PathBuf::from(partial);
	let failed = |error: std::io::Error| format!("Cannot write {shown}: {error}");
	let file =
		File::options().read(true).write(true).create_new(true).open(&partial).map_err(failed)?;
	let copy = OpenCopy {
		session_id: control.session_id.clone(),
		path: path.to_owned(),
		partial,
		file: Mutex::new(Some(file)),
	};
	// Takes the space now, so that a full disk is known before the file is on its way.
	if let Some(file) = copy.file.lock().unwrap().as_ref() {
		file.set_len(size).map_err(failed)?;
	}
	control.machine.with(|pc| {
		if control.cancelled.load(Ordering::Acquire) {
			return Err("Cancelled.".to_owned());
		}
		pc.copies.insert(id.to_owned(), Arc::new(copy));
		Ok(())
	})?;
	Ok(json!({ "status": "ok", "op": "copy-open" }))
}

pub(super) fn write(id: &str, offset: u64, data: &str, control: &RunControl) -> Result<Value, String> {
	let copy = control.machine.with(|pc| pc.copies.get(id).cloned())
		.filter(|copy| copy.session_id == control.session_id)
		.ok_or("This copy was given up.")?;
	let data = BASE64_STANDARD.decode(data).map_err(|_| "A part of the file arrived damaged.")?;
	let mut file = copy.file.lock().unwrap();
	let file = file.as_mut().ok_or("This copy was given up.")?;
	file.seek(SeekFrom::Start(offset))
		.and_then(|_| file.write_all(&data))
		.map_err(|error| format!("Cannot write {}: {error}", copy.path.display()))?;
	Ok(json!({ "status": "ok", "op": "copy-write" }))
}

/// Compare what is on the disk with what was sent, then put it in the place of the target.
pub(super) fn finish(id: &str, sha256: &str, control: &RunControl) -> Result<Value, String> {
	let copy = control.machine.with(|pc| {
		let own = pc.copies.get(id).is_some_and(|copy| copy.session_id == control.session_id);
		own.then(|| pc.copies.remove(id)).flatten()
	})
	.ok_or("This copy was given up.")?;
	let shown = copy.path.display();
	let failed = |error: std::io::Error| format!("Cannot write {shown}: {error}");
	{
		let mut file = copy.file.lock().unwrap().take().ok_or("This copy was given up.")?;
		file.sync_all().map_err(failed)?;
		file.seek(SeekFrom::Start(0)).map_err(failed)?;
		let mut hash = Sha256::new();
		let mut buffer = vec![0; CHUNK];
		loop {
			if control.cancelled.load(Ordering::Acquire) {
				return Err("Cancelled.".into());
			}
			let read = file.read(&mut buffer).map_err(failed)?;
			if read == 0 {
				break;
			}
			hash.update(&buffer[..read]);
		}
		if format!("{:x}", hash.finalize()) != sha256 {
			return Err("What arrived is not the same as the original.".into());
		}
	}
	unless_cancelled(control, || {
		std::fs::rename(&copy.partial, &copy.path).map_err(|error| {
			format!("Cannot replace {shown}, for example because it is running or open: {error}")
		})
	})?;
	Ok(json!({ "status": "ok", "op": "copy-finish" }))
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::sync::atomic::AtomicBool;

	#[test]
	fn only_a_whole_copy_replaces_the_file_and_nothing_stays_beside_it() {
		let machine = crate::Machine::new(crate::Settings::default());
		// On other systems this is a plain name in the working directory.
		let folder = if cfg!(windows) {
			std::env::temp_dir().display().to_string()
		} else {
			r"C:\tmp".to_owned()
		};
		let path = PathBuf::from(format!(r"{folder}\mica-copy-test-{}.bin", std::process::id()));
		let id = "00000000-0000-4000-8000-000000000001";
		let control = |session: &str| RunControl {
			machine: machine.clone(),
			session_id: session.into(),
			cancelled: AtomicBool::new(false),
			short: true,
		};
		let (own, other) = (control("own"), control("other"));
		let partial = PathBuf::from(format!("{}.{id}.mica-copy", path.display()));
		std::fs::write(&path, "old").unwrap();
		let part = |text: &str| BASE64_STANDARD.encode(text);
		let sha256 = format!("{:x}", Sha256::digest("new content"));

		open(id, &path, 11, &own).unwrap();
		write(id, 0, &part("new "), &own).unwrap();
		assert!(write(id, 4, &part("content"), &other).is_err());
		assert!(finish(id, &sha256, &other).is_err());
		assert!(finish(id, &sha256, &own).unwrap_err().contains("not the same"));
		assert!(!partial.exists());

		open(id, &path, 11, &own).unwrap();
		assert!(partial.exists());
		machine.cancel(id);
		assert!(!partial.exists());
		assert_eq!(std::fs::read(&path).unwrap(), b"old");

		open(id, &path, 11, &own).unwrap();
		write(id, 4, &part("content"), &own).unwrap();
		write(id, 0, &part("new "), &own).unwrap();
		finish(id, &sha256, &own).unwrap();
		assert_eq!(std::fs::read(&path).unwrap(), b"new content");
		assert!(!partial.exists());
		std::fs::remove_file(&path).unwrap();
	}
}
