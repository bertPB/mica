//! Files of this app's own release, and of a newer one. Where they are and who may have signed them is
//! compiled in, from `plugins` in `tauri.conf.json`, so neither the page nor a server has a say in it.

use std::fs::File;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use semver::Version;
use serde_json::Value;

pub(crate) const SETUP: &str = "mica-setup.exe";
pub(crate) const BASE: &str = "mica-server-base.tar.xz";
pub(crate) const BUNDLE: &str = "mica-server-bundle.tar.xz";

const CONNECT_LIMIT: Duration = Duration::from_secs(15);
/// Between two pieces of a file, not for the whole.
const SILENCE_LIMIT: Duration = Duration::from_secs(30);

#[derive(Debug, PartialEq)]
pub(crate) enum Failure {
	/// Nobody answers, or the connection broke. Trying again goes on where it stopped.
	Offline,
	/// An answer that does not get better by itself.
	Refused(String),
	DiskFull,
	/// Not what was signed. The file is gone.
	Damaged,
}

impl From<reqwest::Error> for Failure {
	fn from(error: reqwest::Error) -> Self {
		match error.status() {
			Some(status) if !status.is_server_error() => Self::Refused(error.to_string()),
			_ => Self::Offline,
		}
	}
}

impl From<std::io::Error> for Failure {
	fn from(error: std::io::Error) -> Self {
		if error.kind() == ErrorKind::StorageFull {
			Self::DiskFull
		} else {
			Self::Refused(error.to_string())
		}
	}
}

#[derive(Clone)]
pub(crate) struct Release {
	releases: String,
	key: PublicKey,
	pub(crate) version: Version,
}

/// A release that is newer than this app.
pub(crate) struct Newer {
	pub(crate) release: Release,
	/// Not signed, so it is good for a warning only.
	pub(crate) protocol: Option<u64>,
	/// One without a server only updates the app, which then knows what its server needs.
	pub(crate) has_server: bool,
}

/// A file that is what was signed. While this is there, no program can write, rename or delete it.
pub(crate) struct Checked {
	pub(crate) name: String,
	pub(crate) path: PathBuf,
	pub(crate) signature: String,
	_held: File,
}

/// Of `latest.json` only the version and the signatures are used, not the addresses.
fn signature<'a>(manifest: &'a Value, name: &str) -> Option<&'a str> {
	let of = match name {
		SETUP => "/platforms/windows-x86_64",
		BASE => "/server/base",
		BUNDLE => "/server/bundle",
		_ => return None,
	};
	manifest.pointer(of)?.get("signature")?.as_str()
}

/// A version as a tag has it. It becomes a part of an address and of a path.
pub(crate) fn version(text: &str) -> Option<Version> {
	Version::parse(text).ok().filter(|version| version.pre.is_empty() && version.build.is_empty())
}

/// How much of all files is there, and how much that is in the end.
pub(crate) type Progress<'a> = &'a (dyn Fn(u64, u64) + Sync);

impl Release {
	/// None in an app somebody built himself, because nothing was published with it.
	pub(crate) fn of(config: &tauri::Config) -> Option<Self> {
		let text =
			|plugin: &str, name: &str| config.plugins.0.get(plugin)?.get(name)?.as_str().map(str::to_owned);
		Self::new(&text("releases", "url")?, &text("updater", "pubkey")?, config.version.as_deref()?)
	}

	fn new(releases: &str, key: &str, own: &str) -> Option<Self> {
		let version = version(own).filter(|version| *version != Version::new(0, 0, 0))?;
		let key = String::from_utf8(STANDARD.decode(key.trim()).ok()?).ok()?;
		Some(Self {
			releases: releases.trim_end_matches('/').to_owned(),
			key: PublicKey::decode(&key).ok()?,
			version,
		})
	}

	/// Another release from the same place, if it is newer than this one.
	pub(crate) fn newer(&self, version: Version) -> Option<Self> {
		(version > self.version).then(|| Self { version, ..self.clone() })
	}

	fn from(&self) -> String {
		format!("{}/download/v{}", self.releases, self.version)
	}

	/// The release GitHub calls the latest. Nothing but the request itself is sent.
	pub(crate) async fn latest(&self) -> Result<Option<Newer>, Failure> {
		let manifest = manifest(&client()?, &format!("{}/latest/download", self.releases)).await?;
		let latest = manifest["version"]
			.as_str()
			.and_then(version)
			.ok_or_else(|| Failure::Refused("latest.json names no version".into()))?;
		Ok(self.newer(latest).map(|release| Newer {
			release,
			protocol: manifest["protocol"].as_u64(),
			has_server: signature(&manifest, BUNDLE).is_some(),
		}))
	}

	/// Download files of this release and check them. What an earlier attempt left is used.
	pub(crate) async fn files(
		&self,
		names: &[&str],
		folder: &Path,
		progress: Progress<'_>,
	) -> Result<Vec<Checked>, Failure> {
		std::fs::create_dir_all(folder)?;
		let (client, from) = (client()?, self.from());
		let manifest = manifest(&client, &from).await?;
		let mut total = 0;
		for name in names {
			let answer = client.head(format!("{from}/{name}")).send().await?.error_for_status()?;
			total += header(&answer, "content-length").and_then(|size| size.parse::<u64>().ok()).unwrap_or(0);
		}
		let (mut before, mut files) = (0, Vec::new());
		for name in names {
			let path = folder.join(name);
			let report = |done| progress(before + done, total);
			before += download(&client, &format!("{from}/{name}"), &path, &report).await?;
			let (release, name) = (self.clone(), name.to_string());
			let signature = signature(&manifest, &name).unwrap_or_default().to_owned();
			let check = tauri::async_runtime::spawn_blocking(move || release.check(path, name, signature));
			files.push(check.await.map_err(|error| Failure::Refused(error.to_string()))??);
		}
		Ok(files)
	}

	/// The signature covers the content, the name and the version, so an older release cannot pass
	/// for this one. Deletes a file that is not the right one.
	pub(crate) fn check(&self, path: PathBuf, name: String, signature: String) -> Result<Checked, Failure> {
		let held = open_alone(&path)?;
		if self.is_signed(&held, &name, &signature)? {
			return Ok(Checked { name, path, signature, _held: held });
		}
		drop(held);
		std::fs::remove_file(path)?;
		Err(Failure::Damaged)
	}

	fn is_signed(&self, file: &File, name: &str, signature: &str) -> Result<bool, Failure> {
		let signature = STANDARD
			.decode(signature.trim())
			.ok()
			.and_then(|bytes| String::from_utf8(bytes).ok())
			.and_then(|text| Signature::decode(&text).ok());
		let Some(signature) = signature else { return Ok(false) };
		let Ok(mut verifier) = self.key.verify_stream(&signature) else { return Ok(false) };
		read_all(file, |bytes| verifier.update(bytes))?;
		let says = |what: &str, value: &str| {
			let mut parts = signature.trusted_comment().split('\t');
			parts.find_map(|part| part.strip_prefix(what)) == Some(value)
		};
		Ok(verifier.finalize().is_ok() && says("file:", name) && says("version:", &self.version.to_string()))
	}
}

async fn manifest(client: &reqwest::Client, from: &str) -> Result<Value, Failure> {
	let answer = client.get(format!("{from}/latest.json")).send().await?.error_for_status()?;
	serde_json::from_slice(&answer.bytes().await?)
		.map_err(|error| Failure::Refused(format!("latest.json: {error}")))
}

/// Others can still read it, and Windows can run it.
fn open_alone(path: &Path) -> std::io::Result<File> {
	let mut options = File::options();
	options.read(true);
	#[cfg(windows)]
	{
		use std::os::windows::fs::OpenOptionsExt;
		const FILE_SHARE_READ: u32 = 1;
		options.share_mode(FILE_SHARE_READ);
	}
	options.open(path)
}

pub(crate) fn read_all(mut file: &File, mut each: impl FnMut(&[u8])) -> std::io::Result<()> {
	let mut buffer = vec![0; 1024 * 1024];
	loop {
		match file.read(&mut buffer)? {
			0 => return Ok(()),
			read => each(&buffer[..read]),
		}
	}
}

pub(crate) fn client() -> Result<reqwest::Client, Failure> {
	reqwest::Client::builder()
		.user_agent("mica")
		.connect_timeout(CONNECT_LIMIT)
		.read_timeout(SILENCE_LIMIT)
		.build()
		.map_err(|error| Failure::Refused(error.to_string()))
}

fn header<'a>(response: &'a reqwest::Response, name: &str) -> Option<&'a str> {
	response.headers().get(name)?.to_str().ok()
}

/// Fetch the rest of a file, or all of it when the server does not do parts. Returns its size.
pub(crate) async fn download(
	client: &reqwest::Client,
	url: &str,
	path: &Path,
	progress: &(dyn Fn(u64) + Sync),
) -> Result<u64, Failure> {
	let have = std::fs::metadata(path).map_or(0, |file| file.len());
	let mut request = client.get(url);
	if have > 0 {
		request = request.header("range", format!("bytes={have}-"));
	}
	let mut response = request.send().await?;
	// There is nothing after the end: the file is complete, which the check of it then tells.
	if have > 0 && response.status().as_u16() == 416 {
		progress(have);
		return Ok(have);
	}
	response = response.error_for_status()?;
	let goes_on = response.status().as_u16() == 206
		&& header(&response, "content-range").is_some_and(|range| range.starts_with(&format!("bytes {have}-")));
	let mut done = if goes_on { have } else { 0 };
	let mut file = std::fs::OpenOptions::new()
		.create(true)
		.write(true)
		.append(goes_on)
		.truncate(!goes_on)
		.open(path)?;
	progress(done);
	while let Some(bytes) = response.chunk().await? {
		file.write_all(&bytes)?;
		done += bytes.len() as u64;
		progress(done);
	}
	Ok(done)
}

#[cfg(test)]
pub(crate) mod tests {
	use super::*;
	use serde_json::json;
	use std::sync::{Arc, Mutex};
	use tokio::io::{AsyncReadExt, AsyncWriteExt};

	// Made with `tauri signer` 2.13.1 and a throwaway key, for a file with the text "mica\n".
	const KEY: &str = include_str!("../tests/release/key.pub");
	const SIGNED: &str = include_str!("../tests/release/mica-server-base.tar.xz.sig");

	pub(crate) fn release(version: &str) -> Release {
		Release::new("https://example.test/releases/", KEY, version).unwrap()
	}

	fn folder(name: &str) -> PathBuf {
		let folder = std::env::temp_dir().join(format!("mica-release-{name}-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&folder);
		std::fs::create_dir_all(&folder).unwrap();
		folder
	}

	#[test]
	fn an_own_build_and_one_without_a_key_have_no_release() {
		assert!(Release::new("https://example.test", KEY, "0.0.0").is_none());
		assert!(Release::new("https://example.test", "", "1.2.3").is_none());
		assert_eq!(release("0.9.0").from(), "https://example.test/releases/download/v0.9.0");
	}

	#[test]
	fn only_a_plain_and_higher_version_is_newer() {
		let own = release("0.9.0");
		let newer = |text: &str| version(text).and_then(|version| own.newer(version)).map(|release| release.from());
		assert_eq!(newer("0.10.0").as_deref(), Some("https://example.test/releases/download/v0.10.0"));
		for text in ["0.9.0", "0.8.9", "v1.0.0", "1.0", "1.0.0-rc.1", "1.0.0+1", "1.0.0/../x", ""] {
			assert_eq!(newer(text), None, "{text}");
		}
	}

	#[test]
	fn only_this_content_under_this_name_in_this_version_passes() {
		let path = folder("verify").join("file");
		let check = |release: &Release, content: &str, name: &str, signature: &str| {
			std::fs::write(&path, content).unwrap();
			let result = release.check(path.clone(), name.into(), signature.into());
			assert_eq!(path.exists(), result.is_ok());
			if cfg!(windows) && result.is_ok() {
				assert!(std::fs::write(&path, "other").is_err() && std::fs::remove_file(&path).is_err());
				assert!(std::fs::rename(&path, path.with_extension("old")).is_err());
			}
			result.map(drop)
		};
		let own = release("0.9.0");
		assert_eq!(check(&own, "mica\n", BASE, SIGNED), Ok(()));
		assert_eq!(check(&own, "Mica\n", BASE, SIGNED), Err(Failure::Damaged));
		assert_eq!(check(&own, "mica\n", BUNDLE, SIGNED), Err(Failure::Damaged));
		assert_eq!(check(&release("0.9.1"), "mica\n", BASE, SIGNED), Err(Failure::Damaged));
		assert_eq!(check(&own, "mica\n", BASE, ""), Err(Failure::Damaged));
		// The version and the name are signed too.
		let other = String::from_utf8(STANDARD.decode(SIGNED.trim()).unwrap()).unwrap().replace("0.9.0", "0.9.1");
		assert_eq!(check(&release("0.9.1"), "mica\n", BASE, &STANDARD.encode(other)), Err(Failure::Damaged));
	}

	#[tokio::test]
	async fn the_latest_release_counts_only_when_it_is_newer() {
		let ask = |body: Value| async move {
			let body = body.to_string();
			let length = body.len();
			let answer = format!("HTTP/1.1 200 OK\r\ncontent-length: {length}\r\nconnection: close\r\n\r\n{body}");
			let (url, asked) = serve(vec![answer]).await;
			let own = Release::new(url.trim_end_matches("/file"), KEY, "0.9.0").unwrap();
			let latest = own.latest().await;
			assert!(asked.lock().unwrap()[0].starts_with("get /latest/download/latest.json http/1.1\r\n"));
			latest.map(|newer| newer.map(|newer| (newer.release.version.to_string(), newer.protocol, newer.has_server)))
		};
		let server = json!({ "bundle": { "signature": "x" } });
		let found = ask(json!({ "version": "1.0.0", "protocol": 45, "server": server, "more": [1] })).await;
		assert_eq!(found, Ok(Some(("1.0.0".into(), Some(45), true))));
		assert_eq!(ask(json!({ "version": "1.0.0" })).await, Ok(Some(("1.0.0".into(), None, false))));
		assert_eq!(ask(json!({ "version": "0.9.0" })).await, Ok(None));
		assert!(matches!(ask(json!({ "version": 2 })).await, Err(Failure::Refused(_))));
	}

	/// Answers each request with the next of `answers`, and keeps what was asked.
	async fn serve(answers: Vec<impl Into<String>>) -> (String, Arc<Mutex<Vec<String>>>) {
		let answers: Vec<String> = answers.into_iter().map(Into::into).collect();
		let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
		let url = format!("http://{}/file", listener.local_addr().unwrap());
		let asked = Arc::new(Mutex::new(Vec::new()));
		let seen = asked.clone();
		tokio::spawn(async move {
			for answer in answers {
				let (mut stream, _) = listener.accept().await.unwrap();
				let mut buffer = vec![0; 4096];
				let read = stream.read(&mut buffer).await.unwrap();
				seen.lock().unwrap().push(String::from_utf8_lossy(&buffer[..read]).to_lowercase());
				stream.write_all(answer.as_bytes()).await.unwrap();
			}
		});
		(url, asked)
	}

	#[tokio::test]
	#[ignore = "asks GitHub"]
	async fn github_gives_the_rest_of_a_file_and_says_when_there_is_none() {
		let url = "https://github.com/jedisct1/minisign/releases/download/0.12/minisign-0.12-win64.zip";
		let path = folder("github").join("file");
		let client = client().unwrap();
		let get = || download(&client, url, &path, &|_| ());
		let size = get().await.unwrap();
		let whole = std::fs::read(&path).unwrap();
		let answer = client.head(url).send().await.unwrap();
		assert_eq!(header(&answer, "content-length"), Some(size.to_string().as_str()));
		std::fs::write(&path, &whole[..whole.len() / 2]).unwrap();
		assert_eq!(get().await, Ok(size));
		assert_eq!(std::fs::read(&path).unwrap(), whole);
		assert_eq!(get().await, Ok(size));
	}

	#[tokio::test]
	async fn a_download_goes_on_where_it_broke_and_starts_over_when_it_cannot() {
		let (url, asked) = serve(vec![
			"HTTP/1.1 200 OK\r\ncontent-length: 10\r\nconnection: close\r\n\r\n01234",
			"HTTP/1.1 206 Partial\r\ncontent-range: bytes 5-9/10\r\ncontent-length: 5\r\nconnection: close\r\n\r\n56789",
			"HTTP/1.1 416 No\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
			"HTTP/1.1 200 OK\r\ncontent-length: 3\r\nconnection: close\r\n\r\nnew",
			"HTTP/1.1 404 No\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
			"HTTP/1.1 503 No\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
		])
		.await;
		let path = folder("download").join("file");
		let client = reqwest::Client::builder().no_proxy().build().unwrap();
		let get = || download(&client, &url, &path, &|_| ());
		assert_eq!(get().await, Err(Failure::Offline));
		assert_eq!(get().await, Ok(10));
		assert_eq!(std::fs::read_to_string(&path).unwrap(), "0123456789");
		assert_eq!(get().await, Ok(10));
		assert_eq!(get().await, Ok(3));
		assert_eq!(std::fs::read_to_string(&path).unwrap(), "new");
		assert!(matches!(get().await, Err(Failure::Refused(_))));
		assert_eq!(get().await, Err(Failure::Offline));
		let asked = asked.lock().unwrap();
		assert!(!asked[0].contains("range:"));
		assert!(asked[1].contains("range: bytes=5-") && asked[2].contains("range: bytes=10-"));
	}
}
