//! Managed-service desktop forwarding: one authenticated binary WebSocket per local TCP stream.
use futures_util::{stream::FuturesUnordered, SinkExt, StreamExt};
use std::{collections::{HashMap, HashSet}, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpSocket, TcpStream},
    sync::{oneshot, Mutex},
    task::JoinHandle,
    time::timeout,
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{client::IntoClientRequest, protocol::WebSocketConfig, Error, Message},
    MaybeTlsStream, WebSocketStream,
};

const MAX_MAPPINGS: usize = 8;
const MAX_STREAMS_PER_MAPPING: usize = 32;
const MAX_SERVICE_ID_BYTES: usize = 200;
const MAX_REQUEST_ID_BYTES: usize = 128;
const MAX_PENDING_CANCELLATIONS: usize = 128;

#[derive(Default)]
pub struct Preview(Mutex<PreviewState>);

#[derive(Default)]
struct PreviewState {
    mappings: HashMap<String, Mapping>,
    // Stop can arrive before the matching Start IPC request reaches Rust.
    cancelled: HashSet<String>,
}

struct Mapping {
    task: JoinHandle<()>,
}

impl Preview {
    async fn launch<F>(
        &self,
        id: String,
        startup: F,
    ) -> Result<(), String>
    where
        F: std::future::Future<Output = Result<(TcpListener, TcpListener, String, String, String, u16), String>>
            + Send
            + 'static,
    {
        let (ready, result) = oneshot::channel();
        let task_id;
        {
            let mut state = self.0.lock().await;
            state.mappings.retain(|_, mapping| !mapping.task.is_finished());
            if state.cancelled.remove(&id) {
                return Err("Preview start cancelled".into());
            }
            if state.mappings.contains_key(&id) {
                return Err("Preview mapping is already running".into());
            }
            if state.mappings.len() >= MAX_MAPPINGS {
                return Err("Preview mapping limit reached".into());
            }

            // Publish the abort handle before binding or network I/O.
            state.mappings.insert(
                id.clone(),
                Mapping {
                    task: tokio::spawn(async move {
                        match startup.await {
                            Ok((ipv4, ipv6, url, credential, service_id, remote_port)) => {
                                if ready.send(Ok(())).is_ok() {
                                    listen(ipv4, ipv6, url, credential, service_id, remote_port).await;
                                }
                            }
                            Err(error) => {
                                let _ = ready.send(Err(error));
                            }
                        }
                    }),
                },
            );
            task_id = state.mappings[&id].task.id();
        }

        // Stop aborts the task and drops this sender, resolving Start immediately.
        let outcome = result
            .await
            .unwrap_or_else(|_| Err("Preview start cancelled".into()));
        if outcome.is_err() {
            let mut state = self.0.lock().await;
            if state
                .mappings
                .get(&id)
                .is_some_and(|mapping| mapping.task.id() == task_id)
            {
                state.mappings.remove(&id);
            }
        }
        outcome
    }

    pub async fn stop(&self, id: Option<String>) -> Result<(), String> {
        let mut state = self.0.lock().await;
        match id {
            Some(id) => {
                if let Some(mapping) = state.mappings.remove(&id) {
                    mapping.task.abort();
                    // The task owns its listeners and streams, so cancellation settles
                    // without waiting for the remote tunnel timeout.
                    let _ = mapping.task.await;
                } else {
                    validate_request_id(&id)?;
                    if state.cancelled.len() >= MAX_PENDING_CANCELLATIONS && !state.cancelled.contains(&id) {
                        return Err("Too many pending preview cancellations".into());
                    }
                    state.cancelled.insert(id);
                }
            }
            None => {
                let mappings: Vec<_> = state.mappings.drain().collect();
                let mut tasks = Vec::with_capacity(mappings.len());
                for (_, mapping) in mappings {
                    mapping.task.abort();
                    tasks.push(mapping.task);
                }
                for task in tasks {
                    let _ = task.await;
                }
            }
        }
        Ok(())
    }
}

const WAIT: Duration = Duration::from_secs(10);
type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn validate_port(label: &str, port: u16) -> Result<(), String> {
    if port == 0 {
        return Err(format!("{label} must be between 1 and 65535"));
    }
    Ok(())
}

fn validate_service_id(service_id: &str) -> Result<(), String> {
    if service_id.is_empty() || service_id.len() > MAX_SERVICE_ID_BYTES {
        return Err("A managed service id is required".into());
    }
    Ok(())
}

fn validate_request_id(request_id: &str) -> Result<(), String> {
    if request_id.is_empty() || request_id.len() > MAX_REQUEST_ID_BYTES {
        return Err("A preview request id is required".into());
    }
    Ok(())
}

async fn dial(url: &str, credential: &str, service_id: &str, remote_port: u16) -> Result<Socket, String> {
    if credential.is_empty() || credential.len() > 4096 {
        return Err("A paired device credential is required".into());
    }
    validate_service_id(service_id)?;
    validate_port("Remote port", remote_port)?;
    let request = url.into_client_request().map_err(|_| "Invalid tunnel URL")?;
    let mut config = WebSocketConfig::default();
    config.write_buffer_size = 16 * 1024;
    config.max_write_buffer_size = 128 * 1024;
    config.max_message_size = Some(64 * 1024);
    config.max_frame_size = Some(64 * 1024);
    match timeout(WAIT, async {
        let (mut socket, _) = match connect_async_with_config(request, Some(config), true).await {
            Ok(result) => result,
            Err(Error::Http(response)) => {
                return Err(match response.status().as_u16() {
                    401 | 403 => "Preview authentication was refused".into(),
                    404 => "This server cannot forward ports yet. Update it".into(),
                    429 => "Preview tunnel capacity is full".into(),
                    status => format!("Preview upgrade refused ({status})"),
                });
            }
            // Never expose library errors: they can contain request headers or remote bodies.
            Err(_) => return Err("Preview connection failed. Check the server and TLS certificate".into()),
        };
        let authentication = serde_json::json!({
            "kind": "authenticate",
            "credential": credential,
            "serviceId": service_id,
            "port": remote_port,
        })
        .to_string();
        if authentication.len() > 8 * 1024 {
            return Err("A paired device credential is required".into());
        }
        socket
            .send(Message::Text(authentication.into()))
            .await
            .map_err(|_| "Preview connection failed during authentication".to_owned())?;
        match socket.next().await {
            Some(Ok(Message::Text(text))) if serde_json::from_str::<serde_json::Value>(text.as_str())
                .is_ok_and(|frame| frame["kind"] == "ready") => Ok(socket),
            Some(Ok(Message::Close(Some(frame)))) => {
                let code: u16 = frame.code.into();
                Err(match code {
                    1008 => "Preview authentication was refused".into(),
                    1011 => "Preview target is unavailable".into(),
                    _ => "Preview tunnel handshake was closed".into(),
                })
            }
            Some(Ok(Message::Close(None))) => Err("Preview tunnel handshake was closed".into()),
            _ => Err("Preview server did not complete the tunnel handshake".into()),
        }
    })
    .await
    {
        Ok(result) => result,
        Err(_) => Err("Preview connection timed out".into()),
    }
}

async fn relay(tcp: TcpStream, socket: Socket) {
    let (mut read, mut write) = tcp.into_split();
    let (mut sink, mut stream) = socket.split();
    let pong = tokio::sync::Notify::new();
    let upload = async {
        let mut buffer = [0u8; 16 * 1024];
        loop {
            let count = tokio::select! {
                count = read.read(&mut buffer) => count.map_err(|_| ())?,
                _ = pong.notified() => { sink.flush().await.map_err(|_| ())?; continue; }
            };
            if count == 0 {
                return Ok::<(), ()>(());
            }
            sink.send(Message::Binary(buffer[..count].to_vec().into()))
                .await
                .map_err(|_| ())?;
        }
    };
    let download = async {
        while let Some(message) = stream.next().await {
            match message.map_err(|_| ())? {
                Message::Binary(bytes) => write.write_all(&bytes).await.map_err(|_| ())?,
                Message::Ping(_) => pong.notify_one(),
                Message::Pong(_) => {},
                Message::Close(_) => return Ok::<(), ()>(()),
                _ => return Err(()),
            }
        }
        Ok(())
    };
    // EOF/close tears down both directions; this slice does not represent TCP half-close.
    tokio::select! { _ = upload => {}, _ = download => {} }
}

#[tauri::command]
pub async fn start_preview(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Preview>,
    request_id: String,
    server_url: String,
    credential: String,
    service_id: String,
    remote_port: u16,
    local_port: Option<u16>,
) -> Result<(), String> {
    crate::require_bundled(&window)?;
    validate_request_id(&request_id)?;
    validate_service_id(&service_id)?;
    validate_port("Remote port", remote_port)?;
    let local_port = local_port.unwrap_or(remote_port);
    validate_port("Local port", local_port)?;
    let url = mica_pc::socket_url(&server_url, "/ws/tunnel")?;
    state
        .launch(
            request_id,
            bind_and_probe(url, credential, service_id, remote_port, local_port),
        )
        .await
}

async fn bind_and_probe(
    url: String,
    credential: String,
    service_id: String,
    remote_port: u16,
    local_port: u16,
) -> Result<(TcpListener, TcpListener, String, String, String, u16), String> {
    validate_service_id(&service_id)?;
    validate_port("Remote port", remote_port)?;
    validate_port("Local port", local_port)?;
    // Bind both localhost families, without reuse, so a browser cannot hit a different
    // service on the other loopback family. Any failure drops both sockets.
    let ipv4 = TcpListener::bind(format!("127.0.0.1:{local_port}"))
        .await
        .map_err(|_| format!("Cannot bind 127.0.0.1:{local_port}. Stop the service using that port"))?;
    let ipv6 = TcpSocket::new_v6().map_err(|_| "IPv6 loopback is unavailable".to_owned())?;
    ipv6.bind(format!("[::1]:{local_port}").parse().unwrap())
        .map_err(|_| format!("Cannot bind [::1]:{local_port}. Stop the service using that port"))?;
    let ipv6 = ipv6
        .listen(128)
        .map_err(|_| "Cannot listen on IPv6 loopback".to_owned())?;
    // Fail Start immediately on older servers, bad credentials, unavailable targets,
    // and TLS failures. The probe opens then drops one selected service connection.
    drop(dial(&url, &credential, &service_id, remote_port).await?);
    Ok((ipv4, ipv6, url, credential, service_id, remote_port))
}

async fn listen(
    ipv4: TcpListener,
    ipv6: TcpListener,
    url: String,
    credential: String,
    service_id: String,
    remote_port: u16,
) {
    let mut connections = FuturesUnordered::new();
    loop {
        tokio::select! {
            Some(_) = connections.next(), if !connections.is_empty() => {},
            accepted = async {
                tokio::select! { result = ipv4.accept() => result, result = ipv6.accept() => result }
            } => {
                let Ok((tcp, _)) = accepted else { break };
                // ponytail: 32 streams per mapping; add flow control only after measuring sustained bulk use.
                if connections.len() >= MAX_STREAMS_PER_MAPPING { drop(tcp); continue; }
                let url = url.clone();
                let credential = credential.clone();
                let service_id = service_id.clone();
                connections.push(async move {
                    if let Ok(socket) = dial(&url, &credential, &service_id, remote_port).await {
                        relay(tcp, socket).await;
                    }
                });
            }
        }
    }
    // Dropping this task drops every stream future and its sockets synchronously.
}

#[tauri::command]
pub async fn stop_preview(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Preview>,
    request_id: Option<String>,
) -> Result<(), String> {
    crate::require_bundled(&window)?;
    if let Some(id) = &request_id { validate_request_id(id)?; }
    state.stop(request_id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn independent_mappings_can_start_and_stop_without_affecting_each_other() {
        let preview = std::sync::Arc::new(Preview::default());
        let (first_started, first_waiting) = oneshot::channel();
        let first_state = preview.clone();
        let first = tokio::spawn(async move {
            first_state
                .launch("first".into(), async move {
                    first_started.send(()).unwrap();
                    std::future::pending::<()>().await;
                    unreachable!()
                })
                .await
        });
        first_waiting.await.unwrap();

        let (second_started, second_waiting) = oneshot::channel();
        let second_state = preview.clone();
        let second = tokio::spawn(async move {
            second_state
                .launch("second".into(), async move {
                    second_started.send(()).unwrap();
                    std::future::pending::<()>().await;
                    unreachable!()
                })
                .await
        });
        second_waiting.await.unwrap();

        preview.stop(Some("first".into())).await.unwrap();
        assert!(first.await.unwrap().is_err());
        assert!(!second.is_finished());
        preview.stop(Some("second".into())).await.unwrap();
        assert!(second.await.unwrap().is_err());
        assert!(preview.0.lock().await.cancelled.is_empty());
    }

    #[tokio::test]
    async fn stop_aborts_pending_start_drops_listener_and_cannot_stop_its_successor() {
        let preview = std::sync::Arc::new(Preview::default());
        let (bound, address) = oneshot::channel();
        let state = preview.clone();
        let first = tokio::spawn(async move {
            state
                .launch("first".into(), async move {
                    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                    bound.send(listener.local_addr().unwrap()).unwrap();
                    std::future::pending::<()>().await;
                    drop(listener);
                    unreachable!()
                })
                .await
        });
        let address = address.await.unwrap();
        timeout(Duration::from_secs(1), preview.stop(Some("first".into())))
            .await
            .unwrap().unwrap();
        assert!(first.await.unwrap().is_err());
        let _rebound = TcpListener::bind(address).await.unwrap();

        let state = preview.clone();
        let (started, waiting) = oneshot::channel();
        let second = tokio::spawn(async move {
            state
                .launch("second".into(), async move {
                    started.send(()).unwrap();
                    std::future::pending::<()>().await;
                    unreachable!()
                })
                .await
        });
        waiting.await.unwrap();
        preview.stop(Some("first".into())).await.unwrap();
        assert!(!second.is_finished());
        preview.stop(Some("second".into())).await.unwrap();
        assert!(second.await.unwrap().is_err());
    }

    #[tokio::test]
    async fn stop_arriving_before_start_prevents_any_network_work() {
        let preview = Preview::default();
        preview.stop(Some("cancelled".into())).await.unwrap();
        assert!(preview
            .launch("cancelled".into(), async { panic!("must not start") })
            .await
            .is_err());
        assert!(preview.0.lock().await.cancelled.is_empty());
    }

    #[tokio::test]
    async fn binary_tunnel_preserves_bytes_and_closes_on_eof() {
        let remote = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws/tunnel", remote.local_addr().unwrap());
        let echo = tokio::spawn(async move {
            let (tcp, _) = remote.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            let Message::Text(authentication) = ws.next().await.unwrap().unwrap() else {
                panic!("expected tunnel authentication");
            };
            let authentication: serde_json::Value = serde_json::from_str(&authentication).unwrap();
            assert_eq!(authentication["kind"], "authenticate");
            assert_eq!(authentication["credential"], "paired-credential");
            assert_eq!(authentication["serviceId"], "service-1");
            assert_eq!(authentication["port"], 3000);
            ws.send(Message::Text(r#"{ "extra": true, "kind": "ready" }"#.into()))
                .await
                .unwrap();
            let message = ws.next().await.unwrap().unwrap();
            assert_eq!(message, Message::Binary(vec![0, 255, 1, 128].into()));
            ws.send(message).await.unwrap();
            let _ = ws.next().await;
        });
        let socket = dial(&url, "paired-credential", "service-1", 3000)
            .await
            .unwrap();
        let local = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut browser = TcpStream::connect(local.local_addr().unwrap()).await.unwrap();
        let (tcp, _) = local.accept().await.unwrap();
        let forwarding = tokio::spawn(relay(tcp, socket));
        browser.write_all(&[0, 255, 1, 128]).await.unwrap();
        let mut bytes = [0; 4];
        timeout(WAIT, browser.read_exact(&mut bytes))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(bytes, [0, 255, 1, 128]);
        drop(browser);
        timeout(WAIT, forwarding).await.unwrap().unwrap();
        timeout(WAIT, echo).await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn failed_start_releases_its_mapping_and_unknown_cancellations_are_bounded() {
        let preview = Preview::default();
        assert!(preview.launch("failed".into(), async { Err("test failure".into()) }).await.is_err());
        assert!(preview.0.lock().await.mappings.is_empty());
        for id in 0..MAX_PENDING_CANCELLATIONS {
            preview.stop(Some(format!("pending-{id}"))).await.unwrap();
        }
        assert!(preview.stop(Some("overflow".into())).await.is_err());
        assert_eq!(preview.0.lock().await.cancelled.len(), MAX_PENDING_CANCELLATIONS);
    }

    #[test]
    fn ports_and_service_ids_are_bounded() {
        assert!(validate_port("Local port", 1).is_ok());
        assert!(validate_port("Local port", 65535).is_ok());
        assert!(validate_port("Local port", 0).is_err());
        assert!(validate_service_id("service-1").is_ok());
        assert!(validate_service_id("").is_err());
        assert!(validate_service_id(&"x".repeat(MAX_SERVICE_ID_BYTES + 1)).is_err());
        assert!(validate_request_id("").is_err());
        assert!(validate_request_id(&"x".repeat(MAX_REQUEST_ID_BYTES + 1)).is_err());
    }
}
