//! WebRTC for the server page where the built-in browser has none.
//!
//! Linux's WebKitGTK is built without WebRTC, so on Linux the server page's
//! `RTCPeerConnection` is `src/server/native-rtc.ts`, which drives the connections
//! here (webrtc-rs) instead. Only what the server needs: answer an offer, the three
//! pre-agreed data channels, connection state and send buffers.
//!
//! Everything from here to the page goes through one ordered IPC channel: data
//! channel messages as raw bytes (`[kind][peer u32][channel u16][payload]`, kind 0 =
//! text, 1 = binary) and everything else as JSON events.

use std::{
    collections::{BTreeMap, HashMap},
    sync::{
        atomic::{AtomicU64, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use bytes::BytesMut;
use serde_json::{json, Value};
use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody, Request};
use tokio::sync::mpsc;
use webrtc::{
    data_channel::{DataChannel, DataChannelEvent, RTCDataChannelInit},
    peer_connection::{
        PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCConfigurationBuilder,
        RTCIceGatheringState, RTCIceServer, RTCPeerConnectionIceEvent, RTCPeerConnectionState,
        RTCSessionDescription, SettingEngineBuilder,
    },
    runtime::TokioRuntime,
};
use rtc::peer_connection::configuration::setting_engine::SctpMaxMessageSize;

type Out = Channel<InvokeResponseBody>;

/// No peer: the event is about the connection, not one of its channels.
const NO_CHANNEL: u16 = u16::MAX;

#[derive(Default)]
pub struct Rtc {
    peers: Mutex<HashMap<u32, Arc<Peer>>>,
}

struct Peer {
    id: u32,
    pc: Arc<dyn PeerConnection>,
    out: Out,
    channels: Mutex<HashMap<u16, Arc<Chan>>>,
}

struct Chan {
    tx: mpsc::UnboundedSender<(u64, bool, Vec<u8>)>,
    dc: Arc<dyn DataChannel>,
    /// Bytes handed over by the page and not yet given to the data channel.
    queued: AtomicUsize,
    /// The last message (by the page's numbering) given to the data channel.
    done: AtomicU64,
}

fn event(out: &Out, peer: u32, ch: u16, mut v: Value) {
    v["peer"] = json!(peer);
    v["ch"] = json!(ch);
    let _ = out.send(InvokeResponseBody::Json(v.to_string()));
}

/// What the connection tells us, passed on to a task so nothing here waits on it.
enum Note {
    Candidate,
    Gathered,
    State(RTCPeerConnectionState),
}

struct Handler(mpsc::UnboundedSender<Note>);

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Handler {
    async fn on_ice_candidate(&self, _event: RTCPeerConnectionIceEvent) {
        let _ = self.0.send(Note::Candidate);
    }
    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            let _ = self.0.send(Note::Gathered);
        }
    }
    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        let _ = self.0.send(Note::State(state));
    }
}

impl Rtc {
    fn peer(&self, id: u32) -> Result<Arc<Peer>, String> {
        self.peers.lock().unwrap().get(&id).cloned().ok_or_else(|| "no such connection".into())
    }

    fn chan(&self, id: u32, ch: u16) -> Result<Arc<Chan>, String> {
        self.peer(id)?.channels.lock().unwrap().get(&ch).cloned().ok_or_else(|| "no such channel".into())
    }
}

type State<'a> = tauri::State<'a, Arc<Rtc>>;

#[tauri::command]
pub async fn rtc_open(state: State<'_>, peer: u32, ice: Vec<String>, out: Out) -> Result<(), String> {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let config = RTCConfigurationBuilder::new()
        .with_ice_servers(vec![RTCIceServer { urls: ice, ..Default::default() }])
        .build();
    // No mDNS: every connection would want port 5353 to itself, and only the first
    // gets it. Browsers hide their local addresses behind .local names, but they
    // reach ours (plain addresses), which is all a connection needs.
    // Messages up to 256 KiB, like browsers: a video piece is 64 KiB plus its header,
    // just over the 64 KiB a connection allows when it doesn't say.
    let settings = SettingEngineBuilder::new()
        .with_multicast_dns_mode(rtc::ice::mdns::MulticastDnsMode::Disabled)
        .with_sctp_max_message_size(SctpMaxMessageSize::Bounded(SctpMaxMessageSize::MAX_MESSAGE_SIZE))
        .build();
    let pc = PeerConnectionBuilder::new()
        .with_configuration(config)
        .with_setting_engine(settings)
        .with_runtime(Arc::new(TokioRuntime))
        .with_handler(Arc::new(Handler(tx)))
        .with_udp_addrs(vec!["0.0.0.0:0", "[::]:0"])
        // Like Chromium: a channel holds at most 16 MiB waiting to go.
        .with_data_channel_send_buffer_limit(16 << 20)
        .build()
        .await
        .map_err(|e| e.to_string())?;
    let pc: Arc<dyn PeerConnection> = Arc::new(pc);
    let p = Arc::new(Peer { id: peer, pc: pc.clone(), out: out.clone(), channels: Mutex::default() });
    state.peers.lock().unwrap().insert(peer, p);

    // The page's localDescription keeps up as addresses are found, and it hears when
    // all of them are in and how the connection is doing.
    tokio::spawn(async move {
        while let Some(note) = rx.recv().await {
            match note {
                Note::Candidate | Note::Gathered => {
                    let sdp = pc.local_description().await.map(|d| d.sdp).unwrap_or_default();
                    let done = matches!(note, Note::Gathered);
                    event(&out, peer, NO_CHANNEL, json!({ "t": "sdp", "sdp": sdp, "complete": done }));
                }
                Note::State(s) => {
                    event(&out, peer, NO_CHANNEL, json!({ "t": "state", "state": s.to_string() }));
                    if s == RTCPeerConnectionState::Closed {
                        break;
                    }
                }
            }
        }
    });
    Ok(())
}

/// One of the pre-agreed channels (`negotiated: true`).
#[tauri::command]
pub async fn rtc_channel(
    state: State<'_>,
    peer: u32,
    ch: u16,
    label: String,
    ordered: bool,
    max_retransmits: Option<u16>,
) -> Result<(), String> {
    let p = state.peer(peer)?;
    let init = RTCDataChannelInit { ordered, max_retransmits, negotiated: Some(ch), ..Default::default() };
    let dc = p.pc.create_data_channel(&label, Some(init)).await.map_err(|e| e.to_string())?;
    let (tx, mut rx) = mpsc::unbounded_channel::<(u64, bool, Vec<u8>)>();
    let c = Arc::new(Chan { tx, dc: dc.clone(), queued: AtomicUsize::new(0), done: AtomicU64::new(0) });
    p.channels.lock().unwrap().insert(ch, c.clone());

    // Sends in the page's order, whatever order the IPC calls arrive in.
    let writer = c.clone();
    tokio::spawn(async move {
        let mut next = 1u64;
        let mut early = BTreeMap::new();
        while let Some((seq, text, data)) = rx.recv().await {
            early.insert(seq, (text, data));
            while let Some((text, data)) = early.remove(&next) {
                let n = data.len();
                let sent = if text {
                    writer.dc.send_text(&String::from_utf8_lossy(&data)).await
                } else {
                    writer.dc.send(BytesMut::from(&data[..])).await
                };
                writer.queued.fetch_sub(n, Ordering::SeqCst);
                writer.done.store(next, Ordering::SeqCst);
                next += 1;
                if sent.is_err() {
                    // Closed: whatever is left is dropped, like a browser's send on a closed channel.
                }
            }
        }
    });

    // Tells the page how much is still waiting to go, so its bufferedAmount (and the
    // server's pacing on it) is real. Quiet once nothing changes.
    let reporter = c.clone();
    let out = p.out.clone();
    tokio::spawn(async move {
        let mut last = (u64::MAX, usize::MAX);
        loop {
            tokio::time::sleep(Duration::from_millis(40)).await;
            let Ok(outstanding) = reporter.dc.outstanding_bytes().await else { break };
            let now = (reporter.done.load(Ordering::SeqCst), outstanding + reporter.queued.load(Ordering::SeqCst));
            if now != last {
                last = now;
                event(&out, peer, ch, json!({ "t": "buffered", "done": now.0, "amount": now.1 }));
            }
        }
    });

    // Messages and open / close.
    let out = p.out.clone();
    tokio::spawn(async move {
        while let Some(e) = dc.poll().await {
            match e {
                DataChannelEvent::OnOpen => event(&out, peer, ch, json!({ "t": "open" })),
                DataChannelEvent::OnMessage(m) => {
                    let mut raw = Vec::with_capacity(m.data.len() + 7);
                    raw.push(if m.is_string { 0 } else { 1 });
                    raw.extend_from_slice(&peer.to_le_bytes());
                    raw.extend_from_slice(&ch.to_le_bytes());
                    raw.extend_from_slice(&m.data);
                    let _ = out.send(InvokeResponseBody::Raw(raw));
                }
                DataChannelEvent::OnClose => break,
                _ => {}
            }
        }
        event(&out, peer, ch, json!({ "t": "close" }));
    });
    Ok(())
}

#[tauri::command]
pub async fn rtc_answer(state: State<'_>, peer: u32, offer: String) -> Result<String, String> {
    let p = state.peer(peer)?;
    let offer = RTCSessionDescription::offer(offer).map_err(|e| e.to_string())?;
    p.pc.set_remote_description(offer).await.map_err(|e| e.to_string())?;
    let answer = p.pc.create_answer(None).await.map_err(|e| e.to_string())?;
    p.pc.set_local_description(answer).await.map_err(|e| e.to_string())?;
    Ok(p.pc.local_description().await.map(|d| d.sdp).unwrap_or_default())
}

/// A message for a channel: the body is the bytes, the headers say where it goes.
/// Not async, so it never waits: the channel's writer sends it.
#[tauri::command]
pub fn rtc_send(state: State<'_>, request: Request<'_>) -> Result<(), String> {
    let h = request.headers();
    let num = |k: &str| h.get(k).and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u64>().ok());
    let (Some(peer), Some(ch), Some(seq)) = (num("x-peer"), num("x-ch"), num("x-seq")) else {
        return Err("bad send".into());
    };
    let text = num("x-text") == Some(1);
    let InvokeBody::Raw(data) = request.body() else { return Err("bad send".into()) };
    let c = state.chan(peer as u32, ch as u16)?;
    c.queued.fetch_add(data.len(), Ordering::SeqCst);
    c.tx.send((seq, text, data.clone())).map_err(|_| "closed".to_string())
}

#[tauri::command]
pub async fn rtc_close_channel(state: State<'_>, peer: u32, ch: u16) -> Result<(), String> {
    let c = state.chan(peer, ch)?;
    c.dc.close().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn rtc_close(state: State<'_>, peer: u32) -> Result<(), String> {
    let p = state.peers.lock().unwrap().remove(&peer);
    if let Some(p) = p {
        p.channels.lock().unwrap().clear();
        let _ = p.pc.close().await;
        event(&p.out, p.id, NO_CHANNEL, json!({ "t": "state", "state": "closed" }));
    }
    Ok(())
}
