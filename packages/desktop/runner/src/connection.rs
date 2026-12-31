//! The runner's socket to the mica server, which the desktop app's page keeps in `client.ts`.
//!
//! The server's protocol version is not checked. A runner updates only when its user builds it
//! again, and uses only the PC frames in `packages/protocol/src/pc.ts`.

use std::cell::Cell;
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use mica_pc::{Approval, GrantRequest, RunRequest};
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio::time::{sleep, timeout, MissedTickBehavior};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, http::HeaderValue, Error, Message};
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};
use url::Url;

use crate::store::{Fact, Pairing, Store};

/// How the server tells a program that may act as a PC from a page in a browser.
const ORIGIN: &str = "http://tauri.localhost";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const FIRST_RETRY: Duration = Duration::from_secs(1);
const LAST_RETRY: Duration = Duration::from_secs(30);
/// A connection that lasted this long starts the retries over.
const STABLE: Duration = Duration::from_secs(10);
/// Ask whether the server is there after this long without a frame.
const QUIET: Duration = Duration::from_secs(15);
/// Replacing the socket ends what runs here, and the server has been frozen for 31 s by a
/// stalled disk and then carried on. As `PC_RUN_PROBE_TIMEOUT_MS` in `client.ts`.
const PING_TIMEOUT: Duration = Duration::from_secs(45);
/// After this long without an answer to a ping, `status` no longer says connected.
const LATE: Duration = Duration::from_secs(5);
/// How often to look for another pairing or confirmation mode on disk.
const WATCH: Duration = Duration::from_secs(2);
/// Output waiting for the server. A command that prints faster has to wait too.
const QUEUED_OUTPUT: usize = 64;

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

enum Failure {
	/// The server does not know this device, so trying again does not help.
	Refused(String),
	Network(String),
	/// The user changed the pairing or the confirmation mode.
	Changed,
}

impl From<Failure> for String {
	fn from(failure: Failure) -> Self {
		match failure {
			Failure::Refused(reason) | Failure::Network(reason) => reason,
			Failure::Changed => "The pairing or confirmation mode changed".into(),
		}
	}
}

pub async fn pair(server: &str, code: &str, name: &str) -> Result<Pairing, String> {
	let frame = json!({ "kind": "pair", "code": code, "deviceName": name });
	let (_, reply) = open(server, frame).await?;
	match (&reply["device"]["name"], &reply["credential"]) {
		(Value::String(device), Value::String(credential)) => Ok(Pairing {
			server: server.into(),
			device: device.clone(),
			credential: credential.clone(),
		}),
		_ => Err("The server did not answer as a mica server".into()),
	}
}

/// Connect and send the first frame. Returns the server's answer to it.
async fn open(server: &str, first: Value) -> Result<(Socket, Value), Failure> {
	let url = mica_pc::socket_url(server, "/ws").map_err(Failure::Network)?;
	let mut request =
		url.into_client_request().map_err(|error| Failure::Network(error.to_string()))?;
	request.headers_mut().insert("origin", HeaderValue::from_static(ORIGIN));
	let (mut socket, _) = timeout(CONNECT_TIMEOUT, connect_async(request))
		.await
		.map_err(|_| Failure::Network(format!("{server} did not answer in time")))?
		.map_err(|error| {
			Failure::Network(match error {
				Error::Http(response) => format!(
					"{server} answered {} instead of opening the connection. Something in front of it, such as a sign-in page, may have refused it",
					response.status().as_u16()
				),
				error => format!("Cannot connect to {server}: {error}"),
			})
		})?;
	let handshake = async {
		if next_frame(&mut socket).await?["kind"] != "hello" {
			return Err(Failure::Network(format!("{server} did not answer as a mica server")));
		}
		let sent = socket.send(Message::text(first.to_string())).await;
		sent.map_err(|error| Failure::Network(error.to_string()))?;
		next_frame(&mut socket).await
	};
	let reply = timeout(HANDSHAKE_TIMEOUT, handshake)
		.await
		.map_err(|_| Failure::Network(format!("{server} did not answer in time")))??;
	match (reply["kind"].as_str(), reply["code"].as_str()) {
		(Some("authenticated" | "paired"), _) => Ok((socket, reply)),
		(_, Some("invalid_credential")) => {
			Err(Failure::Refused("The server no longer knows this device. Pair again".into()))
		}
		(_, Some("invalid_pairing_code")) => {
			Err(Failure::Network("That pairing code is not right".into()))
		}
		(_, Some("pairing_unavailable")) => {
			Err(Failure::Network("That pairing code was used or has expired. Create a new one".into()))
		}
		_ => Err(Failure::Network(match reply["message"].as_str() {
			Some(message) => format!("The server refused: {message}"),
			None => format!("{server} did not answer as a mica server"),
		})),
	}
}

async fn next_frame(socket: &mut Socket) -> Result<Value, Failure> {
	loop {
		match socket.next().await {
			Some(Ok(Message::Text(text))) => {
				return serde_json::from_str(&text)
					.map_err(|_| Failure::Network("The server sent something unreadable".into()));
			}
			Some(Ok(Message::Close(_))) | None => {
				return Err(Failure::Network("The server closed the connection".into()));
			}
			Some(Ok(_)) => {}
			Some(Err(error)) => return Err(Failure::Network(error.to_string())),
		}
	}
}

/// Stay connected for as long as the program runs.
pub async fn run(store: &Store) {
	mica_pc::init_offered();
	let mut config = Config::read(store);
	let mut refused = false;
	let mut retry = FIRST_RETRY;
	loop {
		if config.changed(store) {
			refused = false;
			retry = FIRST_RETRY;
		}
		let Some(sealed) = config.sealed.as_ref().filter(|_| !refused) else {
			sleep(WATCH).await;
			continue;
		};
		let started = Instant::now();
		let ended = match Store::unseal(sealed) {
			Ok(pairing) => connect(store, &mut config, &pairing).await,
			Err(reason) => Failure::Refused(reason),
		};
		// Before anything else: what runs here has nobody left to report to or to stop it.
		mica_pc::connection_lost();
		match ended {
			Failure::Refused(reason) => {
				mica_pc::end_all_grants();
				store.log(&reason);
				refused = true;
			}
			Failure::Changed => {
				store.log(&String::from(ended));
				retry = FIRST_RETRY;
			}
			Failure::Network(reason) => {
				if started.elapsed() >= STABLE {
					retry = FIRST_RETRY;
				}
				store.log(&format!("{reason}. Trying again in {} s", retry.as_secs()));
				let until = Instant::now() + retry;
				while Instant::now() < until && config == Config::read(store) {
					sleep(WATCH.min(until - Instant::now())).await;
				}
				retry = (retry * 2).min(LAST_RETRY);
			}
		}
	}
}

/// What the user can change with `pair` and `allow` while this runs.
#[derive(PartialEq)]
struct Config {
	sealed: Option<Vec<u8>>,
	always: bool,
}

impl Config {
	fn read(store: &Store) -> Self {
		Self { sealed: store.sealed(), always: store.always_allow() }
	}

	/// Take over what is on disk. True when access that agents have now has to end with it: it was
	/// given to another server, or nobody was asked for it while the user now wants to be.
	fn changed(&mut self, store: &Store) -> bool {
		let next = Self::read(store);
		let ends = next.sealed != self.sealed || (self.always && !next.always);
		*self = next;
		if ends {
			mica_pc::end_all_grants();
		}
		ends
	}
}

/// Serve the server until the connection ends, and say why it did.
async fn connect(store: &Store, config: &mut Config, pairing: &Pairing) -> Failure {
	let authenticate = json!({ "kind": "authenticate", "credential": pairing.credential });
	let socket = match open(&pairing.server, authenticate).await {
		Ok((socket, _)) => socket,
		Err(failure) => return failure,
	};
	store.log(&format!("Connected to {} as {}", pairing.server, pairing.device));
	let (mut sink, mut stream) = socket.split();
	let (replies, mut next_reply) = mpsc::unbounded_channel::<Value>();
	let (output, mut next_output) = mpsc::channel::<Value>(QUEUED_OUTPUT);
	let host = Host {
		store,
		server: Url::parse(&pairing.server).map_or_else(|_| String::new(), |url| host_of(&url)),
		replies,
		output,
		accepted: Cell::new(false),
	};
	// First: the server refuses it on a connection that was used for more than this machine.
	host.reply(json!({ "command": "limitToPc" }));
	if let Ok(state) = mica_pc::state() {
		let mut register = json!({ "command": "registerPcHost" });
		register.as_object_mut().unwrap().extend(state.as_object().unwrap().clone());
		host.reply(register);
		host.reply(json!({ "command": "registerPcCopy" }));
		if mica_pc::screen_ready() {
			host.reply(json!({ "command": "registerPcScreen" }));
		}
	}

	let write = async {
		loop {
			let payload = tokio::select! {
				biased;
				Some(reply) = next_reply.recv() => reply,
				Some(output) = next_output.recv() => output,
				else => break Failure::Network("Nothing left to send".into()),
			};
			let frame = json!({ "id": payload["command"], "payload": payload });
			if let Err(error) = sink.send(Message::text(frame.to_string())).await {
				break Failure::Network(format!("Connection lost: {error}"));
			}
		}
	};
	let read = async {
		let mut watch = tokio::time::interval(WATCH);
		watch.set_missed_tick_behavior(MissedTickBehavior::Delay);
		let mut pulse = Pulse::new(Instant::now());
		let mut connected = None;
		loop {
			tokio::select! {
				biased;
				message = stream.next() => match message {
					Some(Ok(Message::Close(_))) | None => break Failure::Network("Connection closed".into()),
					Some(Err(error)) => break Failure::Network(format!("Connection lost: {error}")),
					Some(Ok(message)) => {
						pulse = Pulse::new(Instant::now());
						if let Message::Text(text) = message {
							if let Some(failure) = host.receive(&text, config) {
								break failure;
							}
						}
					}
				},
				_ = watch.tick() => {
					if config.changed(store) {
						break Failure::Changed;
					}
					match pulse.check(Instant::now()) {
						Beat::Dead => break Failure::Network("The server stopped answering".into()),
						Beat::Ping => host.reply(json!({ "command": "ping" })),
						Beat::Fine => {}
					}
					if !host.accepted.get() || pulse.is_late(Instant::now()) {
						connected = None;
					} else if connected.is_none() {
						connected = store.hold(Fact::Connected);
					}
				}
			}
		}
	};
	tokio::select! { failure = write => failure, failure = read => failure }
}

#[derive(Debug, PartialEq)]
enum Beat {
	Fine,
	Ping,
	Dead,
}

/// Since when the server is silent, and since when it owes an answer.
struct Pulse {
	heard: Instant,
	pinged: Option<Instant>,
}

impl Pulse {
	fn new(now: Instant) -> Self {
		Self { heard: now, pinged: None }
	}

	/// Counts from the ping and not from the last frame, so a machine that was asleep asks first.
	fn check(&mut self, now: Instant) -> Beat {
		match self.pinged {
			Some(at) if now - at >= PING_TIMEOUT => Beat::Dead,
			None if now - self.heard >= QUIET => {
				self.pinged = Some(now);
				Beat::Ping
			}
			_ => Beat::Fine,
		}
	}

	fn is_late(&self, now: Instant) -> bool {
		self.pinged.is_some_and(|at| now - at >= LATE)
	}
}

/// As `new URL(…).host` in `client.ts`, which names the server in the approval dialog.
fn host_of(url: &Url) -> String {
	let host = url.host_str().unwrap_or_default();
	url.port().map_or_else(|| host.to_owned(), |port| format!("{host}:{port}"))
}

/// This machine as the server reaches it over one connection.
struct Host<'a> {
	store: &'a Store,
	server: String,
	replies: mpsc::UnboundedSender<Value>,
	output: mpsc::Sender<Value>,
	/// The server took the registration, so agents can use this machine.
	accepted: Cell<bool>,
}

impl Host<'_> {
	fn reply(&self, command: Value) {
		let _ = self.replies.send(command);
	}

	/// Returns why the connection has to end, if it does.
	fn receive(&self, text: &str, config: &mut Config) -> Option<Failure> {
		let mut frame: Value = serde_json::from_str(text).ok()?;
		let text_of = |name: &str| frame[name].as_str().unwrap_or_default().to_owned();
		match frame["kind"].as_str()? {
			"pc-grant-request" => {
				// Nothing may be approved under a mode that `changed` never saw: it could not take the
				// approval back.
				if config.changed(self.store) {
					return Some(Failure::Changed);
				}
				frame["server"] = json!(self.server);
				self.grant(frame, config.always);
			}
			"pc-grant-revoke" => {
				let _ = mica_pc::end_grant(&text_of("sessionId"), &text_of("grantId"));
				self.store.log(&format!("Access ended for {}", text_of("sessionId")));
			}
			"pc-run-request" => {
				frame["server"] = json!(self.server);
				self.run(frame);
			}
			"pc-run-cancel" => {
				let _ = mica_pc::cancel(&text_of("requestId"));
			}
			"auth-error" => {
				return Some(Failure::Refused(format!("The server refused: {}", text_of("message"))));
			}
			"result" if frame["id"] == "registerPcHost" => self.accepted.set(true),
			"error" if frame["id"] == "limitToPc" => self.store.log(
				"This device keeps full access to the server, which is too old to limit it. Update the server",
			),
			// A server from before it knew about these. It never asks for them.
			"error" if matches!(frame["id"].as_str(), Some("registerPcCopy" | "registerPcScreen")) => {}
			"error" => {
				let reason = &frame["error"]["message"];
				self.store.log(&format!("The server refused {}: {reason}", text_of("id")));
			}
			_ => {}
		}
		None
	}

	fn grant(&self, frame: Value, always: bool) {
		let [session, grant, title] =
			["sessionId", "grantId", "sessionTitle"].map(|name| frame[name].clone());
		self.store.log(&format!(
			"Access requested for {session} {title}: {}",
			if always { "approved without asking" } else { "asking" }
		));
		let resolve = {
			let (session, grant) = (session.clone(), grant.clone());
			move |allowed: bool| {
				json!({
					"command": "resolvePcGrant",
					"sessionId": session,
					"grantId": grant,
					"allowed": allowed,
				})
			}
		};
		let pending = serde_json::from_value::<GrantRequest>(frame)
			.map_err(|error| error.to_string())
			.and_then(mica_pc::request_grant);
		let pending = match pending {
			Ok(Some(pending)) => pending,
			Ok(None) => return self.reply(resolve(false)),
			Err(error) => {
				self.store.log(&format!("Access request refused: {error}"));
				return self.reply(resolve(false));
			}
		};
		if always {
			return self.reply(resolve(pending.resolve(Approval::Always)));
		}
		let replies = self.replies.clone();
		tokio::task::spawn_blocking(move || {
			let allowed = pending.resolve(Approval::Ask { owner: 0 });
			if replies.send(resolve(allowed)).is_err() && allowed {
				let _ = mica_pc::end_grant(
					session.as_str().unwrap_or_default(),
					grant.as_str().unwrap_or_default(),
				);
			}
		});
	}

	fn run(&self, frame: Value) {
		let id = frame["requestId"].clone();
		let done = {
			let id = id.clone();
			move |result: Value| json!({ "command": "resolvePcRun", "requestId": id, "result": result })
		};
		let begun = serde_json::from_value::<RunRequest>(frame)
			.map_err(|error| error.to_string())
			.and_then(mica_pc::begin_run);
		let run = match begun {
			Ok(Ok(run)) => run,
			Ok(Err(result)) => return self.reply(done(result)),
			Err(error) => {
				self.store.log(&format!("Operation refused: {error}"));
				return self.reply(done(json!({ "status": "failed" })));
			}
		};
		let output = self.output.clone();
		tokio::task::spawn_blocking(move || {
			let mut seq = 0;
			let work = std::panic::AssertUnwindSafe(|| {
				run.execute(|chunk| {
					let chunk =
						json!({ "command": "pcRunOutput", "requestId": id, "seq": seq, "chunk": chunk });
					seq += 1;
					let _ = output.blocking_send(chunk);
				})
			});
			let result = std::panic::catch_unwind(work)
				.unwrap_or_else(|_| json!({ "status": "failed" }));
			let _ = output.blocking_send(done(result));
		});
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_silent_server_is_asked_once_and_given_up_after_a_long_freeze() {
		let start = Instant::now();
		let at = |seconds| start + Duration::from_secs(seconds);
		let mut pulse = Pulse::new(start);
		assert_eq!(pulse.check(at(14)), Beat::Fine);
		assert_eq!(pulse.check(at(15)), Beat::Ping);
		assert!(!pulse.is_late(at(19)));
		assert!(pulse.is_late(at(20)));
		assert_eq!(pulse.check(at(59)), Beat::Fine);
		assert_eq!(pulse.check(at(60)), Beat::Dead);

		let mut asleep = Pulse::new(start);
		assert_eq!(asleep.check(at(3600)), Beat::Ping);
	}

	#[test]
	fn the_dialog_names_the_server_as_the_desktop_app_does() {
		let host = |url| host_of(&Url::parse(url).unwrap());
		assert_eq!(host("https://mica.example"), "mica.example");
		assert_eq!(host("http://[::1]:30141"), "[::1]:30141");
	}
}
