//! The runner's sockets, one to each mica server that may use this PC.
//!
//! The server's protocol version is not checked. The runner is not updated with the server, and
//! uses only the PC frames in `packages/protocol/src/pc.ts`.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::time::{Duration, Instant};

use futures_util::{stream::FuturesUnordered, SinkExt, StreamExt};
use mica_pc::{Approval, GrantRequest, Machine, RunRequest};
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio::time::{sleep, timeout, MissedTickBehavior};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, http::HeaderValue, Error, Message};
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};
use url::Url;

use crate::place::{Change, Own};
use crate::store::{Fact, Server, Status, Store};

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
/// stalled disk and then carried on.
const PING_TIMEOUT: Duration = Duration::from_secs(45);
/// After this long without an answer to a ping, `status` no longer says connected.
const LATE: Duration = Duration::from_secs(5);
/// How often to look at what the user changed on disk.
const WATCH: Duration = Duration::from_millis(500);
/// Output waiting for the server. A command that prints faster has to wait too.
const QUEUED_OUTPUT: usize = 64;

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

enum Failure {
	/// The server does not know this device, so trying again does not help.
	Refused(String),
	Network(String),
}

impl From<Failure> for String {
	fn from(failure: Failure) -> Self {
		match failure {
			Failure::Refused(reason) | Failure::Network(reason) => reason,
		}
	}
}

/// The name and credential of the device that the server made for this PC.
pub async fn pair(server: &str, code: &str, name: &str) -> Result<(String, String), String> {
	let frame = json!({ "kind": "pair", "code": code, "deviceName": name });
	let (_, reply) = open(server, frame).await?;
	match (&reply["device"]["name"], &reply["credential"]) {
		(Value::String(device), Value::String(credential)) => Ok((device.clone(), credential.clone())),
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

/// Why there is nothing left to do for this process.
pub enum Ended {
	/// No server may use this PC.
	Unused,
	/// The program was removed.
	Removed,
	/// A new file took the place of the one this was started from.
	Replaced,
}

/// Serve every server that may use this PC, for as long as there is one.
pub async fn run(store: &Store, own: &Own) -> Ended {
	let mut machines: HashMap<String, Machine> = HashMap::new();
	let mut served = FuturesUnordered::new();
	loop {
		let config = store.read().unwrap_or_else(|reason| {
			store.log(&reason);
			Default::default()
		});
		for entry in config.servers.iter().filter(|entry| entry.allowed) {
			if !machines.contains_key(&entry.server) {
				let machine = Machine::new(config.settings.clone().unwrap_or_default());
				machines.insert(entry.server.clone(), machine.clone());
				served.push(serve(store, machine, entry.server.clone()));
			}
		}
		match own.change() {
			_ if machines.is_empty() => return Ended::Unused,
			Change::Removed => {
				machines.values().for_each(Machine::end_all_grants);
				return Ended::Removed;
			}
			Change::Replaced if machines.values().all(Machine::is_idle) => return Ended::Replaced,
			_ => {}
		}
		tokio::select! {
			Some(server) = served.next() => {
				machines.remove(&server);
			}
			() = sleep(WATCH) => {}
		}
	}
}

/// Serve one server until it may no longer use this PC. Returns its address.
async fn serve(store: &Store, machine: Machine, server: String) -> String {
	let _serving = store.hold_soon(Fact::Serving(&server));
	while let Some(entry) = allowed(store, &server) {
		let access = Access { store, machine: &machine, entry: &entry, always: Cell::new(entry.always) };
		tokio::select! {
			() = access.ends() => {}
			() = access.stay_connected() => {}
		}
		machine.end_all_grants();
		store.set_status(&server, &Status::default());
		store.log(&format!("The access of {server} changed"));
		// Whoever turned it off waits for this.
		while !machine.is_idle() {
			sleep(Duration::from_millis(20)).await;
		}
	}
	server
}

fn allowed(store: &Store, server: &str) -> Option<Server> {
	store.read().ok()?.server(server).filter(|entry| entry.allowed).cloned()
}

/// What the user gave one server, as it was when it was last looked up.
struct Access<'a> {
	store: &'a Store,
	machine: &'a Machine,
	entry: &'a Server,
	/// Something may have been approved without asking.
	always: Cell<bool>,
}

impl Access<'_> {
	/// Returns when access that agents have now has to end: it was taken back, given to another
	/// device, or nobody was asked for it while the user now wants to be.
	async fn ends(&self) {
		while let Some(next) = allowed(self.store, &self.entry.server) {
			if next.credential != self.entry.credential || (self.always.get() && !next.always) {
				return;
			}
			self.always.set(next.always);
			sleep(WATCH).await;
		}
	}

	async fn stay_connected(&self) {
		let Self { store, machine, entry, .. } = self;
		let mut retry = FIRST_RETRY;
		loop {
			let started = Instant::now();
			let ended = connect(self).await;
			// Before anything else: what runs here has nobody left to report to or to stop it.
			machine.connection_lost();
			let refused = matches!(ended, Failure::Refused(_));
			let problem = String::from(ended);
			let known = store.status(&entry.server);
			store.set_status(
				&entry.server,
				&Status { problem: Some(problem.clone()), refused, ..known },
			);
			if refused {
				machine.end_all_grants();
				store.log(&problem);
				// Only another pairing helps, and that ends this.
				return std::future::pending().await;
			}
			if started.elapsed() >= STABLE {
				retry = FIRST_RETRY;
			}
			store.log(&format!("{problem}. Trying again in {} s", retry.as_secs()));
			sleep(retry).await;
			retry = (retry * 2).min(LAST_RETRY);
		}
	}
}

/// Serve the server until the connection ends, and say why it did.
async fn connect(access: &Access<'_>) -> Failure {
	let Access { store, entry, .. } = access;
	let authenticate = json!({ "kind": "authenticate", "credential": entry.credential });
	let socket = match open(&entry.server, authenticate).await {
		Ok((socket, _)) => socket,
		Err(failure) => return failure,
	};
	store.log(&format!("Connected to {} as {}", entry.server, entry.device));
	let (mut sink, mut stream) = socket.split();
	let (replies, mut next_reply) = mpsc::unbounded_channel::<Value>();
	let (output, mut next_output) = mpsc::channel::<Value>(QUEUED_OUTPUT);
	let host = Host {
		access,
		server: Url::parse(&entry.server).map_or_else(|_| String::new(), |url| host_of(&url)),
		replies,
		output,
		accepted: Cell::new(false),
		settings: RefCell::new(None),
	};
	// First: the server refuses it on a connection that was used for more than this machine.
	host.reply(json!({ "command": "limitToPc" }));
	host.register();
	host.reply(json!({ "command": "registerPcCopy" }));
	if mica_pc::screen_ready() {
		host.reply(json!({ "command": "registerPcScreen" }));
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
							if let Some(failure) = host.receive(&text) {
								break failure;
							}
						}
					}
				},
				_ = watch.tick() => {
					host.register();
					match pulse.check(Instant::now()) {
						Beat::Dead => break Failure::Network("The server stopped answering".into()),
						Beat::Ping => host.reply(json!({ "command": "ping" })),
						Beat::Fine => {}
					}
					if !host.accepted.get() || pulse.is_late(Instant::now()) {
						connected = None;
					} else if connected.is_none() {
						connected = store.hold(Fact::Connected(&entry.server));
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

/// What the approval dialog calls the server.
fn host_of(url: &Url) -> String {
	let host = url.host_str().unwrap_or_default();
	url.port().map_or_else(|| host.to_owned(), |port| format!("{host}:{port}"))
}

/// This machine as the server reaches it over one connection.
struct Host<'a> {
	access: &'a Access<'a>,
	server: String,
	replies: mpsc::UnboundedSender<Value>,
	output: mpsc::Sender<Value>,
	/// The server took the registration, so agents can use this machine.
	accepted: Cell<bool>,
	/// The folders it was told.
	settings: RefCell<Option<mica_pc::Settings>>,
}

impl Host<'_> {
	fn reply(&self, command: Value) {
		let _ = self.replies.send(command);
	}

	fn log(&self, line: &str) {
		self.access.store.log(line);
	}

	/// Offer this PC to the server, again when the user chose other folders.
	fn register(&self) {
		let Ok(config) = self.access.store.read() else { return };
		let settings = Some(config.settings.unwrap_or_default());
		if *self.settings.borrow() == settings {
			return;
		}
		self.access.machine.set_settings(settings.clone().unwrap_or_default());
		*self.settings.borrow_mut() = settings;
		let mut register = self.access.machine.state();
		register["command"] = json!("registerPcHost");
		self.reply(register);
	}

	/// Returns why the connection has to end, if it does.
	fn receive(&self, text: &str) -> Option<Failure> {
		let mut frame: Value = serde_json::from_str(text).ok()?;
		let machine = self.access.machine;
		let text_of = |name: &str| frame[name].as_str().unwrap_or_default().to_owned();
		match frame["kind"].as_str()? {
			"pc-grant-request" => {
				frame["server"] = json!(self.server);
				self.grant(frame);
			}
			"pc-grant-revoke" => {
				machine.end_grant(&text_of("sessionId"), &text_of("grantId"));
				self.log(&format!("Access ended for {}", text_of("sessionId")));
			}
			"pc-run-request" => {
				self.run(frame);
			}
			"pc-run-cancel" => {
				machine.cancel(&text_of("requestId"));
			}
			"auth-error" => {
				return Some(Failure::Refused(format!("The server refused: {}", text_of("message"))));
			}
			"result" if frame["id"] == "registerPcHost" => {
				self.accepted.set(true);
				let device_id = frame["data"]["deviceId"].as_str().map(str::to_owned);
				let status = Status { device_id, ..Status::default() };
				self.access.store.set_status(&self.access.entry.server, &status);
			}
			"error" if frame["id"] == "limitToPc" => self.log(
				"This device keeps full access to the server, which is too old to limit it. Update the server",
			),
			// A server from before it knew about these. It never asks for them.
			"error" if matches!(frame["id"].as_str(), Some("registerPcCopy" | "registerPcScreen")) => {}
			"error" => {
				let reason = &frame["error"]["message"];
				self.log(&format!("The server refused {}: {reason}", text_of("id")));
			}
			_ => {}
		}
		None
	}

	fn grant(&self, frame: Value) {
		let Access { store, machine, entry, always } = self.access;
		// Looked up now, and remembered so that `ends` takes the approval back with the mode.
		let now = allowed(store, &entry.server);
		let always = now.is_some_and(|now| now.always) && {
			always.set(true);
			true
		};
		let [session, grant, title] =
			["sessionId", "grantId", "sessionTitle"].map(|name| frame[name].clone());
		self.log(&format!(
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
			.and_then(|request| machine.request_grant(request));
		let pending = match pending {
			Ok(Some(pending)) => pending,
			Ok(None) => return self.reply(resolve(false)),
			Err(error) => {
				self.log(&format!("Access request refused: {error}"));
				return self.reply(resolve(false));
			}
		};
		if always {
			return self.reply(resolve(pending.resolve(Approval::Always)));
		}
		let replies = self.replies.clone();
		let machine = (*machine).clone();
		tokio::task::spawn_blocking(move || {
			let allowed = pending.resolve(Approval::Ask);
			if replies.send(resolve(allowed)).is_err() && allowed {
				machine.end_grant(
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
			.and_then(|request| self.access.machine.begin_run(request));
		let run = match begun {
			Ok(Ok(run)) => run,
			Ok(Err(result)) => return self.reply(done(result)),
			Err(error) => {
				self.log(&format!("Operation refused: {error}"));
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
	fn the_dialog_names_the_server_with_its_port() {
		let host = |url| host_of(&Url::parse(url).unwrap());
		assert_eq!(host("https://mica.example"), "mica.example");
		assert_eq!(host("http://[::1]:30141"), "[::1]:30141");
	}
}
