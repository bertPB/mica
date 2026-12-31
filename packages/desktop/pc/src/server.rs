//! Which server a program on this PC talks to: `mica://pair` links and server addresses.

use serde::Serialize;
use url::Url;

/// The scheme of pairing links, as `tauri.conf.json` also declares it.
const APP_SCHEME: &str = "mica";

#[derive(Serialize, Debug, PartialEq)]
pub struct Pairing {
	pub code: String,
	pub server: Option<String>,
	/// What to call the server, not this device.
	pub name: Option<String>,
}

/// Is this the `mica://pair` link the server prints?
///
/// A link may be written with the name as the host, `mica://pair?…`, or as the
/// path, `mica:///pair?…`. Both are accepted. A link naming any other host is not,
/// so `mica://elsewhere/pair` is left alone.
fn is_pair_link(url: &Url) -> bool {
	if url.scheme() != APP_SCHEME {
		return false;
	}
	match url.host_str() {
		Some("pair") => true,
		Some(_) => false,
		None => url.path().trim_matches('/') == "pair",
	}
}

/// Read the pairing out of a `mica://pair` link.
pub fn pairing_from_url(url: &Url) -> Option<Pairing> {
	if !is_pair_link(url) {
		return None;
	}
	let mut code: Option<String> = None;
	let mut server: Option<String> = None;
	let mut name: Option<String> = None;
	for (key, value) in url.query_pairs() {
		match key.as_ref() {
			"code" => code = Some(value.into_owned()),
			"server" => server = Some(value.into_owned()),
			"name" => name = Some(value.into_owned()),
			_ => {}
		}
	}
	Some(Pairing { code: code?, server, name })
}

/// A server's root address. Only one on this machine may do without https, because the
/// credential crosses the network on every connection.
pub fn server_root(server: &str) -> Result<Url, String> {
	let url = Url::parse(server.trim()).map_err(|_| "Invalid server URL")?;
	if !url.username().is_empty()
		|| url.password().is_some()
		|| url.query().is_some()
		|| url.fragment().is_some()
		|| url.path() != "/"
		|| url.host().is_none()
	{
		return Err("Use the paired server's root URL without credentials or query".into());
	}
	let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
	match url.scheme() {
		"https" => Ok(url),
		"http" if loopback => Ok(url),
		_ => Err("Remote connections require HTTPS".into()),
	}
}

/// The address of one of a server's WebSockets.
pub fn socket_url(server: &str, path: &str) -> Result<String, String> {
	let mut url = server_root(server)?;
	let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
	url.set_scheme(scheme).map_err(|()| "Invalid server scheme")?;
	url.set_path(path);
	Ok(url.into())
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_pair_link_is_recognized_either_way_round() {
		let host = Url::parse("mica://pair?code=ABC").unwrap();
		let path = Url::parse("mica:///pair?code=ABC").unwrap();
		assert!(is_pair_link(&host));
		assert!(is_pair_link(&path));
	}

	#[test]
	fn another_link_is_left_alone() {
		let other = Url::parse("mica://open?path=/tmp").unwrap();
		let web = Url::parse("https://pair.example/?code=ABC").unwrap();
		let elsewhere = Url::parse("mica://elsewhere/pair?code=ABC").unwrap();
		assert!(!is_pair_link(&other));
		assert!(!is_pair_link(&web));
		assert!(!is_pair_link(&elsewhere));
	}

	#[test]
	fn the_values_are_read_out_of_the_query() {
		let url =
			Url::parse("mica://pair?code=AB-CD&server=http://nas:30141&name=My%20NAS").unwrap();
		let pairing = pairing_from_url(&url).expect("a pairing");
		assert_eq!(pairing.code, "AB-CD");
		assert_eq!(pairing.server.as_deref(), Some("http://nas:30141"));
		assert_eq!(pairing.name.as_deref(), Some("My NAS"));
	}

	#[test]
	fn a_link_without_a_code_is_not_a_pairing() {
		let url = Url::parse("mica://pair?server=http://nas:30141").unwrap();
		assert!(pairing_from_url(&url).is_none());
	}

	#[test]
	fn the_absent_values_reach_the_page_as_null() {
		let url = Url::parse("mica://pair?code=ABC").unwrap();
		let pairing = serde_json::to_value(pairing_from_url(&url)).unwrap();
		assert_eq!(pairing, serde_json::json!({ "code": "ABC", "server": null, "name": null }));
	}

	#[test]
	fn a_socket_url_never_carries_credentials_or_insecure_remote_traffic() {
		assert_eq!(
			socket_url("https://example.com", "/ws/tunnel").unwrap(),
			"wss://example.com/ws/tunnel"
		);
		assert_eq!(socket_url("http://[::1]:30141", "/ws").unwrap(), "ws://[::1]:30141/ws");
		for url in [
			"http://example.com",
			"https://user:secret@example.com",
			"https://example.com/?token=x",
			"https://example.com/#x",
			"https://example.com/path",
			"file:///tmp/x",
		] {
			assert!(socket_url(url, "/ws").is_err(), "{url}");
		}
	}
}
