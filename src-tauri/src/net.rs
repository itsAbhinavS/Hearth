//! Host / join over iroh.
//!
//! One QUIC connection per session. The first bi-directional stream the guest opens
//! is the control stream (hello, library, sync messages). Every other stream the
//! guest opens is a single request (manifest, chunks, poster) answered by the host.
//! QUIC streams don't block each other, so chunk downloads never delay sync messages.
//!
//! The endpoint lives as long as the app and always has the same EndpointId (see
//! partners.rs). Besides sessions it answers a tiny presence protocol, only for
//! remembered people, so each app can show whether the other is online or hosting.

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    str::FromStr,
    sync::{
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{bail, Context, Result};
use bytes::Bytes;
use iroh::{
    endpoint::{presets, Connection, RecvStream, SendStream},
    Endpoint, EndpointId,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

use crate::{
    library::{Library, Manifest, MovieInfo, MovieSummary},
    partners::{self, Partner, Partners},
    rendezvous, Emit,
};

pub const ALPN: &[u8] = b"hearth/1";
pub const PRESENCE_ALPN: &[u8] = b"hearth/presence/1";
const PROTOCOL_VERSION: u32 = 1;
const MAX_FRAME: usize = 64 << 20;
const WORKERS: usize = 4;
const BATCH: u32 = 4;

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(tag = "t", rename_all = "camelCase")]
enum Ctrl {
    Hello { name: String, version: u32 },
    Welcome {
        host_name: String,
        library: Vec<MovieSummary>,
        /// The host remembered this guest, so they can come back without a code.
        #[serde(default)]
        trusted: bool,
    },
    Rejected { reason: String },
    Library { library: Vec<MovieSummary> },
    Sync { data: Value },
    Ping,
    Bye,
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(tag = "t", rename_all = "camelCase")]
enum Req {
    Manifest { id: String },
    Chunks { id: String, start: u32, count: u32 },
    Thumb { id: String },
}

/// Exchanged both ways on a presence connection.
#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct Presence {
    name: String,
    hosting: bool,
    /// Already in a session with someone.
    busy: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PartnerStatus {
    pub id: String,
    pub name: String,
    pub online: bool,
    pub hosting: bool,
    pub busy: bool,
}

struct Peer {
    conn: Connection,
    tx: mpsc::UnboundedSender<Ctrl>,
}

enum Session {
    Idle,
    Hosting { code: String, my_name: String, peer: Option<Peer> },
    Guest { peer: Peer, remote: Vec<MovieSummary> },
}

struct Download {
    playhead: AtomicU32,
    busy: Mutex<HashSet<u32>>,
    stop: AtomicBool,
    last_emit: AtomicU64,
}

pub struct Net {
    library: Arc<Library>,
    emit: Emit,
    endpoint: Endpoint,
    partners: Partners,
    my_name: Mutex<String>,
    pkarr: pkarr::Client,
    session: tokio::sync::Mutex<Session>,
    /// Bumped whenever a session starts or ends, so stale tasks know to quit.
    epoch: AtomicU64,
    /// (let them in, remember them)
    pending_join: Mutex<Option<oneshot::Sender<(bool, bool)>>>,
    downloads: Mutex<HashMap<String, Arc<Download>>>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct JoinInfo {
    pub host_name: String,
}

impl Net {
    pub async fn new(library: Arc<Library>, emit: Emit, dir: &Path) -> Result<Arc<Self>> {
        let endpoint = Endpoint::builder(presets::N0)
            .secret_key(partners::identity(dir)?)
            .alpns(vec![ALPN.to_vec(), PRESENCE_ALPN.to_vec()])
            .bind()
            .await
            .context("couldn't open the network socket")?;
        tracing::info!("this device is {}", endpoint.id());
        let net = Arc::new(Self {
            library,
            emit,
            endpoint: endpoint.clone(),
            partners: Partners::open(dir),
            my_name: Mutex::new("Someone".into()),
            // Built at startup so the DHT is already warm when someone hosts.
            pkarr: rendezvous::new_client()?,
            session: tokio::sync::Mutex::new(Session::Idle),
            epoch: AtomicU64::new(0),
            pending_join: Mutex::new(None),
            downloads: Mutex::new(HashMap::new()),
        });

        let weak = Arc::downgrade(&net);
        tokio::spawn(async move {
            while let Some(incoming) = endpoint.accept().await {
                let Some(net) = weak.upgrade() else { break };
                tokio::spawn(async move {
                    let conn = match incoming.await {
                        Ok(c) => c,
                        Err(e) => return tracing::debug!("incoming handshake: {e:#}"),
                    };
                    let res = if conn.alpn() == PRESENCE_ALPN {
                        net.answer_presence(conn).await
                    } else {
                        net.handle_incoming(conn).await
                    };
                    if let Err(e) = res {
                        tracing::warn!("incoming connection: {e:#}");
                    }
                });
            }
        });
        Ok(net)
    }

    pub fn id(&self) -> EndpointId {
        self.endpoint.id()
    }

    pub fn set_name(&self, name: String) {
        *self.my_name.lock().unwrap() = name;
    }

    fn name(&self) -> String {
        self.my_name.lock().unwrap().clone()
    }

    // ------------------------------------------------------------------ host

    pub async fn host(self: &Arc<Self>, my_name: String) -> Result<String> {
        self.leave().await;
        // Wait for the home relay so a guest can always reach us.
        let _ = tokio::time::timeout(Duration::from_secs(10), self.endpoint.online()).await;

        let code = rendezvous::new_code();
        rendezvous::publish(&self.pkarr, &code, self.endpoint.id()).await?;
        tracing::info!("hosting as {} with code {code}", self.endpoint.id());

        self.epoch.fetch_add(1, Ordering::SeqCst);
        *self.session.lock().await = Session::Hosting {
            code: code.clone(),
            my_name,
            peer: None,
        };
        // Let remembered people know straight away, instead of at their next check.
        let net = self.clone();
        tokio::spawn(async move {
            net.partners_status().await;
        });
        Ok(code)
    }

    async fn handle_incoming(self: &Arc<Self>, conn: Connection) -> Result<()> {
        let (mut send, mut recv) = conn.accept_bi().await?;
        let Ctrl::Hello { name, version } = read_json(&mut recv).await? else {
            bail!("expected hello");
        };
        let name: String = name.chars().take(32).collect();

        let partner_id = conn.remote_id();

        let (hosting, busy, my_name, epoch) = match &*self.session.lock().await {
            Session::Hosting { peer, my_name, .. } => (true, peer.is_some(), my_name.clone(), self.epoch.load(Ordering::SeqCst)),
            _ => (false, false, String::new(), 0),
        };
        let reject = if version != PROTOCOL_VERSION {
            Some("Your Hearth version doesn't match the host's. Update both apps.".to_string())
        } else if !hosting {
            Some(format!("{} isn't hosting right now.", self.name()))
        } else if busy {
            Some("Someone is already watching with the host.".to_string())
        } else {
            None
        };
        if let Some(reason) = reject {
            write_json(&mut send, &Ctrl::Rejected { reason }).await?;
            let _ = send.finish();
            tokio::time::sleep(Duration::from_millis(300)).await;
            return Ok(());
        }

        // A remembered person comes straight in; anyone else needs the host's OK.
        let (accepted, trusted) = if self.partners.is_trusted(&partner_id) {
            self.partners.remember(&partner_id, &name);
            (true, true)
        } else {
            let (tx, rx) = oneshot::channel();
            *self.pending_join.lock().unwrap() = Some(tx);
            (self.emit)("join-request", json!({ "name": name }));
            let answer = tokio::time::timeout(Duration::from_secs(90), rx).await.ok().and_then(|r| r.ok()).unwrap_or((false, false));
            (self.emit)("join-request-closed", json!({}));
            answer
        };
        if !accepted || self.epoch.load(Ordering::SeqCst) != epoch {
            write_json(&mut send, &Ctrl::Rejected { reason: "The host didn't let you in.".into() }).await?;
            let _ = send.finish();
            tokio::time::sleep(Duration::from_millis(300)).await;
            return Ok(());
        }

        write_json(
            &mut send,
            &Ctrl::Welcome {
                host_name: my_name,
                library: self.library.shareable(),
                trusted,
            },
        )
        .await?;
        if trusted {
            self.partners.remember(&partner_id, &name);
            (self.emit)("partners-changed", json!({}));
        }

        let tx = spawn_writer(send);
        {
            let mut s = self.session.lock().await;
            if let Session::Hosting { peer, .. } = &mut *s {
                *peer = Some(Peer {
                    conn: conn.clone(),
                    tx,
                });
            }
        }
        (self.emit)("peer", json!({ "name": name, "online": true }));
        self.spawn_voice_reader(conn.clone(), epoch);

        // Requests from the guest (chunks, manifests, posters).
        let net = self.clone();
        let req_conn = conn.clone();
        tokio::spawn(async move {
            while let Ok((send, recv)) = req_conn.accept_bi().await {
                let net = net.clone();
                tokio::spawn(async move {
                    if let Err(e) = net.serve_request(send, recv).await {
                        tracing::debug!("request failed: {e:#}");
                    }
                });
            }
        });

        // Control messages until they leave.
        self.read_control(recv).await;
        conn.close(0u32.into(), b"bye");

        if self.epoch.load(Ordering::SeqCst) == epoch {
            let mut s = self.session.lock().await;
            if let Session::Hosting { peer, .. } = &mut *s {
                *peer = None;
            }
            drop(s);
            (self.emit)("peer", json!({ "name": name, "online": false }));
        }
        Ok(())
    }

    /// The host's answer to a join request. `remember` lets this guest come back
    /// later without a code or another prompt.
    pub fn answer_join(&self, accept: bool, remember: bool) {
        if let Some(tx) = self.pending_join.lock().unwrap().take() {
            let _ = tx.send((accept, accept && remember));
        }
    }

    async fn serve_request(&self, mut send: SendStream, mut recv: RecvStream) -> Result<()> {
        let req: Req = read_json(&mut recv).await?;
        let lib = self.library.clone();
        match req {
            Req::Manifest { id } => {
                let m = if lib.is_complete(&id) { lib.manifest(&id) } else { None };
                write_frame(&mut send, &serde_json::to_vec(&m)?).await?;
            }
            Req::Thumb { id } => {
                let bytes = tokio::fs::read(lib.thumb_path(&id)).await.unwrap_or_default();
                write_frame(&mut send, &bytes).await?;
            }
            Req::Chunks { id, start, count } => {
                if !lib.is_complete(&id) {
                    bail!("not a complete video");
                }
                for i in start..start.saturating_add(count.min(16)) {
                    let lib = lib.clone();
                    let id = id.clone();
                    let data = tokio::task::spawn_blocking(move || lib.read_chunk(&id, i)).await??;
                    throttle(data.len()).await;
                    write_frame(&mut send, &data).await?;
                }
            }
        }
        send.finish()?;
        let _ = send.stopped().await;
        Ok(())
    }

    // ------------------------------------------------------------------ guest

    pub async fn join(self: &Arc<Self>, code: &str, my_name: String) -> Result<JoinInfo> {
        let code = code.trim();
        if !rendezvous::is_valid_code(code) {
            bail!("The code is 6 digits");
        }
        self.leave().await;
        let id = rendezvous::resolve(&self.pkarr, code, Duration::from_secs(25)).await?;
        self.join_id(id, my_name).await
    }

    /// Join a remembered person's room directly, no code needed.
    pub async fn join_partner(self: &Arc<Self>, id: &str, my_name: String) -> Result<JoinInfo> {
        let id = EndpointId::from_str(id).context("This person isn't remembered on this device")?;
        self.leave().await;
        self.join_id(id, my_name).await
    }

    async fn join_id(self: &Arc<Self>, id: EndpointId, my_name: String) -> Result<JoinInfo> {
        let conn = tokio::time::timeout(Duration::from_secs(30), self.endpoint.connect(id, ALPN))
            .await
            .context("The host's computer didn't answer in time")?
            .context("Couldn't reach the host")?;

        let (mut send, mut recv) = conn.open_bi().await?;
        write_json(&mut send, &Ctrl::Hello { name: my_name, version: PROTOCOL_VERSION }).await?;
        (self.emit)("join-waiting", json!({}));
        let reply = tokio::time::timeout(Duration::from_secs(100), read_json::<Ctrl>(&mut recv))
            .await
            .context("The host didn't answer")??;
        let (host_name, library, trusted) = match reply {
            Ctrl::Welcome { host_name, library, trusted } => (host_name, library, trusted),
            Ctrl::Rejected { reason } => bail!(reason),
            _ => bail!("Unexpected answer from the host"),
        };

        let epoch = self.epoch.fetch_add(1, Ordering::SeqCst) + 1;
        let tx = spawn_writer(send);
        // Remember a host who remembered us; drop one who no longer does.
        if trusted {
            self.partners.remember(&id, &host_name);
        } else if self.partners.is_trusted(&id) {
            self.partners.forget(&id.to_string());
        }
        (self.emit)("partners-changed", json!({}));

        *self.session.lock().await = Session::Guest {
            peer: Peer {
                conn: conn.clone(),
                tx,
            },
            remote: library,
        };

        self.spawn_voice_reader(conn.clone(), epoch);
        let net = self.clone();
        tokio::spawn(async move {
            net.read_control(recv).await;
            if net.epoch.load(Ordering::SeqCst) == epoch {
                net.leave().await;
                (net.emit)("session-ended", json!({ "reason": "The host ended the session." }));
            }
        });

        Ok(JoinInfo { host_name })
    }

    /// The host's library as the guest sees it, with what they already have locally.
    pub async fn remote_library(&self) -> Vec<MovieInfo> {
        let s = self.session.lock().await;
        let Session::Guest { remote, .. } = &*s else {
            return vec![];
        };
        remote
            .iter()
            .map(|m| {
                self.library.info(&m.id).unwrap_or(MovieInfo {
                    id: m.id.clone(),
                    title: m.title.clone(),
                    size: m.size,
                    duration: m.duration,
                    status: "missing",
                    progress: 0.0,
                    has_thumb: false,
                })
            })
            .collect()
    }

    async fn guest_conn(&self) -> Option<Connection> {
        match &*self.session.lock().await {
            Session::Guest { peer, .. } => Some(peer.conn.clone()),
            _ => None,
        }
    }

    async fn request(conn: &Connection, req: &Req) -> Result<(SendStream, RecvStream)> {
        let (mut send, recv) = conn.open_bi().await?;
        write_json(&mut send, req).await?;
        send.finish()?;
        Ok((send, recv))
    }

    /// Start (or keep going) downloading a video from the host. Safe to call repeatedly.
    pub async fn ensure_download(self: &Arc<Self>, id: &str) -> Result<()> {
        if self.library.is_complete(id) {
            return Ok(());
        }
        if self.downloads.lock().unwrap().contains_key(id) {
            return Ok(());
        }
        let conn = self.guest_conn().await.context("Not connected to the host")?;

        if !self.library.has(id) {
            let (_s, mut recv) = Self::request(&conn, &Req::Manifest { id: id.to_string() }).await?;
            let m: Option<Manifest> = serde_json::from_slice(&read_frame(&mut recv).await?)?;
            let m = m.context("The host doesn't have this video any more")?;
            if m.id != id {
                bail!("host sent the wrong manifest");
            }
            self.library.create_partial(m)?;
            if let Ok((_s, mut recv)) = Self::request(&conn, &Req::Thumb { id: id.to_string() }).await {
                if let Ok(bytes) = read_frame(&mut recv).await {
                    let _ = self.library.save_thumb(id, &bytes);
                }
            }
        }

        let dl = {
            let mut map = self.downloads.lock().unwrap();
            if map.contains_key(id) {
                return Ok(());
            }
            let dl = Arc::new(Download {
                playhead: AtomicU32::new(0),
                busy: Mutex::new(HashSet::new()),
                stop: AtomicBool::new(false),
                last_emit: AtomicU64::new(0),
            });
            map.insert(id.to_string(), dl.clone());
            dl
        };

        let remaining = Arc::new(AtomicU32::new(WORKERS as u32));
        for _ in 0..WORKERS {
            let net = self.clone();
            let id = id.to_string();
            let dl = dl.clone();
            let conn = conn.clone();
            let remaining = remaining.clone();
            tokio::spawn(async move {
                net.download_worker(&id, &dl, &conn).await;
                if remaining.fetch_sub(1, Ordering::SeqCst) == 1 {
                    net.downloads.lock().unwrap().remove(&id);
                    if net.library.is_complete(&id) {
                        let lib = net.library.clone();
                        let id2 = id.clone();
                        let ok = tokio::task::spawn_blocking(move || lib.verify_full(&id2)).await.ok().and_then(|r| r.ok());
                        tracing::info!("download of {id} finished, verified: {ok:?}");
                    }
                    net.emit_progress(&id, true);
                }
            });
        }
        Ok(())
    }

    async fn download_worker(&self, id: &str, dl: &Download, conn: &Connection) {
        loop {
            if dl.stop.load(Ordering::SeqCst) || conn.close_reason().is_some() {
                return;
            }
            let pick = {
                let mut busy = dl.busy.lock().unwrap();
                let pick = self.library.next_missing(id, dl.playhead.load(Ordering::SeqCst), &busy, BATCH);
                if let Some((start, count)) = pick {
                    busy.extend(start..start + count);
                }
                pick
            };
            let Some((start, count)) = pick else {
                if self.library.is_complete(id) || !self.library.has(id) {
                    return;
                }
                // Everything left is being fetched by another worker.
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            };

            let res = self.fetch_chunks(id, start, count, conn).await;
            dl.busy.lock().unwrap().retain(|i| *i < start || *i >= start + count);
            if let Err(e) = res {
                tracing::debug!("chunks {start}+{count} failed: {e:#}");
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            self.emit_progress_throttled(id, dl);
        }
    }

    async fn fetch_chunks(&self, id: &str, start: u32, count: u32, conn: &Connection) -> Result<()> {
        let (_s, mut recv) = Self::request(
            conn,
            &Req::Chunks {
                id: id.to_string(),
                start,
                count,
            },
        )
        .await?;
        for i in start..start + count {
            let data = read_frame(&mut recv).await?;
            let lib = self.library.clone();
            let id = id.to_string();
            tokio::task::spawn_blocking(move || lib.write_chunk(&id, i, &data)).await??;
        }
        Ok(())
    }

    /// The player is waiting on this chunk: download from here first.
    pub fn set_playhead(&self, id: &str, chunk: u32) {
        if let Some(dl) = self.downloads.lock().unwrap().get(id) {
            dl.playhead.store(chunk, Ordering::SeqCst);
        }
    }

    fn emit_progress_throttled(&self, id: &str, dl: &Download) {
        let now = now_ms();
        let last = dl.last_emit.load(Ordering::SeqCst);
        if now.saturating_sub(last) >= 400 {
            dl.last_emit.store(now, Ordering::SeqCst);
            self.emit_progress(id, false);
        }
    }

    fn emit_progress(&self, id: &str, finished: bool) {
        if let Some(info) = self.library.info(id) {
            (self.emit)("download-progress", json!({ "id": id, "progress": info.progress, "status": info.status, "finished": finished }));
        }
    }

    // ------------------------------------------------------------------ voice
    //
    // Voice frames (Opus, 20 ms each, ~80-120 bytes) go as QUIC datagrams on the same
    // connection as the video. Datagrams are never retransmitted or queued behind
    // video chunks: a late voice frame is useless, so it is simply dropped.

    fn spawn_voice_reader(self: &Arc<Self>, conn: Connection, epoch: u64) {
        let net = self.clone();
        tokio::spawn(async move {
            let mut first = true;
            while let Ok(frame) = conn.read_datagram().await {
                if net.epoch.load(Ordering::SeqCst) != epoch {
                    break;
                }
                if first {
                    tracing::info!("voice: receiving from the other side");
                    first = false;
                }
                (net.emit)("voice", json!(frame.to_vec()));
            }
        });
    }

    pub async fn send_voice(&self, frame: Vec<u8>) {
        let conn = match &*self.session.lock().await {
            Session::Hosting { peer: Some(p), .. } => p.conn.clone(),
            Session::Guest { peer, .. } => peer.conn.clone(),
            _ => return,
        };
        if frame.len() <= conn.max_datagram_size().unwrap_or(0) {
            let _ = conn.send_datagram(Bytes::from(frame));
        }
    }

    // ------------------------------------------------------------------ shared

    pub async fn is_connected(&self) -> bool {
        match &*self.session.lock().await {
            Session::Guest { peer, .. } => peer.conn.close_reason().is_none(),
            Session::Hosting { .. } => true,
            Session::Idle => false,
        }
    }

    pub async fn send_sync(&self, data: Value) -> Result<()> {
        let s = self.session.lock().await;
        let peer = match &*s {
            Session::Hosting { peer: Some(p), .. } => p,
            Session::Guest { peer, .. } => peer,
            _ => return Ok(()),
        };
        let _ = peer.tx.send(Ctrl::Sync { data });
        Ok(())
    }

    /// Host only: tell the guest the library changed (after an import).
    pub async fn library_changed(&self) {
        let s = self.session.lock().await;
        if let Session::Hosting { peer: Some(p), .. } = &*s {
            let _ = p.tx.send(Ctrl::Library {
                library: self.library.shareable(),
            });
        }
    }

    pub async fn code(&self) -> Option<String> {
        match &*self.session.lock().await {
            Session::Hosting { code, .. } => Some(code.clone()),
            _ => None,
        }
    }

    async fn read_control(self: &Arc<Self>, mut recv: RecvStream) {
        loop {
            let msg = match tokio::time::timeout(Duration::from_secs(20), read_json::<Ctrl>(&mut recv)).await {
                Ok(Ok(m)) => m,
                _ => return,
            };
            match msg {
                Ctrl::Sync { data } => (self.emit)("sync", data),
                Ctrl::Library { library } => {
                    if let Session::Guest { remote, .. } = &mut *self.session.lock().await {
                        *remote = library;
                    }
                    (self.emit)("remote-library-changed", json!({}));
                }
                Ctrl::Bye => return,
                _ => {}
            }
        }
    }

    pub async fn leave(&self) {
        self.epoch.fetch_add(1, Ordering::SeqCst);
        self.answer_join(false, false);
        for dl in self.downloads.lock().unwrap().values() {
            dl.stop.store(true, Ordering::SeqCst);
        }
        let old = std::mem::replace(&mut *self.session.lock().await, Session::Idle);
        let peer = match old {
            Session::Idle => return,
            Session::Hosting { peer, .. } => peer,
            Session::Guest { peer, .. } => Some(peer),
        };
        if let Some(p) = peer {
            let _ = p.tx.send(Ctrl::Bye);
            tokio::time::sleep(Duration::from_millis(150)).await;
            p.conn.close(0u32.into(), b"bye");
        }
    }

    /// App is closing.
    pub async fn shutdown(&self) {
        self.leave().await;
        self.endpoint.close().await;
    }

    // ------------------------------------------------------------ remembered people

    pub fn partners(&self) -> Vec<Partner> {
        self.partners.list()
    }

    pub fn forget_partner(&self, id: &str) {
        self.partners.forget(id);
    }

    async fn my_presence(&self) -> Presence {
        let (hosting, busy) = match &*self.session.lock().await {
            Session::Hosting { peer, .. } => (true, peer.is_some()),
            Session::Guest { .. } => (false, true),
            Session::Idle => (false, false),
        };
        Presence {
            name: self.name(),
            hosting,
            busy,
        }
    }

    /// Check every remembered person at once. Each check also tells them our status,
    /// so both apps update. Results also go out as `partner-presence` events.
    pub async fn partners_status(&self) -> Vec<PartnerStatus> {
        let list = self.partners.list();
        futures_util::future::join_all(list.into_iter().map(|p| self.ping(p))).await
    }

    async fn ping(&self, p: Partner) -> PartnerStatus {
        let mut status = PartnerStatus {
            id: p.id.clone(),
            name: p.name.clone(),
            online: false,
            hosting: false,
            busy: false,
        };
        if let Ok(id) = EndpointId::from_str(&p.id) {
            let check = async {
                let conn = self.endpoint.connect(id, PRESENCE_ALPN).await?;
                let (mut send, mut recv) = conn.open_bi().await?;
                write_json(&mut send, &self.my_presence().await).await?;
                send.finish()?;
                let theirs: Presence = read_json(&mut recv).await?;
                conn.close(0u32.into(), b"ok");
                anyhow::Ok(theirs)
            };
            if let Ok(Ok(theirs)) = tokio::time::timeout(Duration::from_secs(8), check).await {
                self.partners.update_name(&id, &theirs.name);
                status.name = theirs.name.chars().take(32).collect();
                status.online = true;
                status.hosting = theirs.hosting;
                status.busy = theirs.busy;
            }
        }
        (self.emit)("partner-presence", json!(status));
        status
    }

    /// A remembered person checking on us. Strangers get nothing, not even our name.
    async fn answer_presence(&self, conn: Connection) -> Result<()> {
        let id = conn.remote_id();
        if !self.partners.is_trusted(&id) {
            conn.close(1u32.into(), b"unknown");
            return Ok(());
        }
        let (mut send, mut recv) = tokio::time::timeout(Duration::from_secs(5), conn.accept_bi()).await??;
        let theirs: Presence = read_json(&mut recv).await?;
        write_json(&mut send, &self.my_presence().await).await?;
        send.finish()?;
        self.partners.update_name(&id, &theirs.name);
        (self.emit)(
            "partner-presence",
            json!(PartnerStatus {
                id: id.to_string(),
                name: theirs.name.chars().take(32).collect(),
                online: true,
                hosting: theirs.hosting,
                busy: theirs.busy,
            }),
        );
        let _ = tokio::time::timeout(Duration::from_secs(3), send.stopped()).await;
        Ok(())
    }
}

/// Writes control messages in order, plus a keep-alive ping.
fn spawn_writer(mut send: SendStream) -> mpsc::UnboundedSender<Ctrl> {
    let (tx, mut rx) = mpsc::unbounded_channel::<Ctrl>();
    tokio::spawn(async move {
        loop {
            let msg = match tokio::time::timeout(Duration::from_secs(5), rx.recv()).await {
                Ok(Some(m)) => m,
                Ok(None) => break,
                Err(_) => Ctrl::Ping,
            };
            let bye = matches!(msg, Ctrl::Bye);
            if write_json(&mut send, &msg).await.is_err() || bye {
                break;
            }
        }
        let _ = send.finish();
    });
    tx
}

async fn write_frame(send: &mut SendStream, data: &[u8]) -> Result<()> {
    send.write_all(&(data.len() as u32).to_be_bytes()).await?;
    send.write_all(data).await?;
    Ok(())
}

async fn read_frame(recv: &mut RecvStream) -> Result<Vec<u8>> {
    let mut len = [0u8; 4];
    recv.read_exact(&mut len).await?;
    let n = u32::from_be_bytes(len) as usize;
    if n > MAX_FRAME {
        bail!("frame too large");
    }
    let mut buf = vec![0u8; n];
    recv.read_exact(&mut buf).await?;
    Ok(buf)
}

async fn write_json<T: Serialize>(send: &mut SendStream, v: &T) -> Result<()> {
    write_frame(send, &serde_json::to_vec(v)?).await
}

async fn read_json<T: for<'de> Deserialize<'de>>(recv: &mut RecvStream) -> Result<T> {
    Ok(serde_json::from_slice(&read_frame(recv).await?)?)
}

/// Dev only: HEARTH_THROTTLE_KBPS=600 makes the host upload slowly, so the
/// "still loading" screen can be tried with both copies on one PC.
async fn throttle(bytes: usize) {
    static LIMIT: std::sync::OnceLock<Option<f64>> = std::sync::OnceLock::new();
    static NEXT: Mutex<Option<std::time::Instant>> = Mutex::new(None);
    let Some(kbps) = *LIMIT.get_or_init(|| std::env::var("HEARTH_THROTTLE_KBPS").ok().and_then(|v| v.parse().ok())) else {
        return;
    };
    let wait = {
        let mut next = NEXT.lock().unwrap();
        let now = std::time::Instant::now();
        let start = next.unwrap_or(now).max(now);
        let end = start + Duration::from_secs_f64(bytes as f64 / 1024.0 / kbps);
        *next = Some(end);
        end - now
    };
    tokio::time::sleep(wait).await;
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}
