//! Host / join over iroh.
//!
//! A room is the host plus up to MAX_PEOPLE - 1 guests, each on its own QUIC
//! connection to the host (a star: guests never talk to each other directly). The
//! host relays what everyone needs: the shared playback state, mic on/off messages
//! and voice frames. Videos always come from the host.
//!
//! One QUIC connection per guest. The first bi-directional stream the guest opens
//! is the control stream (hello, library, sync messages). Every other stream the
//! guest opens is a single request (manifest, chunks, poster) answered by the host.
//! QUIC streams don't block each other, so chunk downloads never delay sync messages.
//!
//! The endpoint lives as long as the app and always has the same EndpointId (see
//! partners.rs). Besides sessions it answers a tiny presence protocol, only for
//! remembered people, so each app can show whether the other is online or hosting.
//!
//! Failure handling, in short:
//! - Both sides ping on the control stream every PING_EVERY. Silence for DEAD_AFTER
//!   means the connection is lost (as opposed to `Bye`, which means "I left").
//! - A guest who lost the connection keeps its room on screen and reconnects for up
//!   to RECONNECT_FOR. The host keeps that guest's seat for SEAT_KEPT_FOR and lets
//!   the same device straight back in, with no invite and no prompt. Other guests
//!   stay connected meanwhile.
//! - Join prompts queue up on the host's screen, one at a time. A full room refuses
//!   new people before the host is even asked, and again if it filled up while they
//!   waited.
//! - Every start / join / leave bumps `epoch`. Anything still running for an older
//!   epoch (a join being cancelled, a connection from a room that already ended)
//!   sees that and backs out without touching the new state.

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    str::FromStr,
    sync::{
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::{anyhow, bail, Context, Result};
use bytes::Bytes;
use iroh::{
    endpoint::{presets, Connection, RecvStream, SendStream},
    Endpoint, EndpointId,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, Notify};

use crate::{
    invite::{self, Secret},
    library::{Library, Manifest, MovieInfo, MovieSummary},
    partners::{self, Partner, Partners},
    Emit,
};

pub const ALPN: &[u8] = b"hearth/1";
pub const PRESENCE_ALPN: &[u8] = b"hearth/presence/1";
/// 2: invites with a room secret instead of 6-digit codes, reconnecting guests.
/// 3: rooms with several guests (member lists, relayed voice with a speaker byte).
/// 4: avatars, and renaming while in a room.
/// 5: every video its own sub-room (the sync state lists every video that's on).
const PROTOCOL_VERSION: u32 = 5;
/// Most people in one room, the host included. Everyone downloads from the host,
/// so its upload is the limit: 4 guests streaming a ~5 Mbps video need ~20 Mbps up,
/// which home fibre handles. More than that starts to stall on ordinary connections.
pub const MAX_PEOPLE: usize = 5;
const MAX_GUESTS: usize = MAX_PEOPLE - 1;
const MAX_FRAME: usize = 64 << 20;
const MAX_CONTROL_FRAME: usize = 4 << 20;
const WORKERS: usize = 4;
const BATCH: u32 = 4;

const PING_EVERY: Duration = Duration::from_secs(2);
const DEAD_AFTER: Duration = Duration::from_secs(8);
const RECONNECT_FOR: Duration = Duration::from_secs(60);
const SEAT_KEPT_FOR: Duration = Duration::from_secs(90);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const ANSWER_TIMEOUT: Duration = Duration::from_secs(90);

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(tag = "t", rename_all = "camelCase")]
enum Ctrl {
    Hello {
        name: String,
        /// "style:seed" (see clean_avatar), or empty for the first letter of the name.
        #[serde(default)]
        avatar: String,
        version: u32,
        /// The room secret from the invite, hex. Not needed by remembered people.
        #[serde(default)]
        secret: Option<String>,
    },
    Welcome {
        host_name: String,
        library: Vec<MovieSummary>,
        /// The host remembered this guest, so they can come back without an invite.
        #[serde(default)]
        trusted: bool,
    },
    Rejected { reason: String },
    Library { library: Vec<MovieSummary> },
    /// Host to guests: who's in the room, whenever that changes.
    Members { members: Vec<Member> },
    /// Guest to host: I renamed myself or picked another avatar.
    Profile { name: String, avatar: String },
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
    #[serde(default)]
    avatar: String,
    hosting: bool,
    /// Already in a session with someone.
    busy: bool,
}

/// Someone in the room, as everyone's app shows them.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub avatar: String,
    pub host: bool,
    pub online: bool,
    /// Their connection dropped; the host is keeping their seat.
    pub reconnecting: bool,
    /// Voice frames the host forwards start with this byte, so guests know who's talking.
    pub slot: u8,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PartnerStatus {
    pub id: String,
    pub name: String,
    pub avatar: String,
    pub online: bool,
    pub hosting: bool,
    pub busy: bool,
}

struct Peer {
    conn: Connection,
    tx: mpsc::UnboundedSender<Ctrl>,
    /// Test hook: this side goes silent, as if the network dropped.
    mute: Arc<AtomicBool>,
}

impl Peer {
    fn is(&self, conn: &Connection) -> bool {
        self.conn.stable_id() == conn.stable_id()
    }

    fn clone_handle(&self) -> Peer {
        Peer { conn: self.conn.clone(), tx: self.tx.clone(), mute: self.mute.clone() }
    }
}

/// A guest's place in the room. `peer` is None while they're reconnecting.
struct Seat {
    name: String,
    avatar: String,
    slot: u8,
    peer: Option<Peer>,
    lost_at: Option<Instant>,
}

impl Seat {
    fn kept(&self) -> bool {
        self.peer.is_some() || self.lost_at.is_none_or(|t| t.elapsed() < SEAT_KEPT_FOR)
    }
}

type Seats = HashMap<EndpointId, Seat>;

fn kept_count(seats: &Seats) -> usize {
    seats.values().filter(|s| s.kept()).count()
}

fn connected(seats: &Seats) -> impl Iterator<Item = (&EndpointId, &Peer)> {
    seats.iter().filter_map(|(id, s)| s.peer.as_ref().map(|p| (id, p)))
}

enum Session {
    Idle,
    Hosting {
        secret: Secret,
        invite: String,
        my_name: String,
        seats: Seats,
        /// Join requests waiting for the host's answer, by token.
        asking: HashMap<u64, Ask>,
    },
    Guest {
        host_name: String,
        secret: Option<Secret>,
        /// None while reconnecting.
        peer: Option<Peer>,
        remote: Vec<MovieSummary>,
        members: Vec<Member>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum End {
    /// The other side said goodbye.
    Bye,
    /// Silence or a broken connection.
    Lost,
}

/// The host said no (as opposed to "couldn't reach the host"). Not worth retrying.
#[derive(Debug)]
struct Refused(String);

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for Refused {}

/// The user cancelled, or started something else meanwhile.
pub const CANCELLED: &str = "Cancelled.";

struct Download {
    /// The connection its workers use. After a reconnect that one is dead, and a
    /// new download (same file, same playhead) takes over.
    conn_id: usize,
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
    my_avatar: Mutex<String>,
    session: tokio::sync::Mutex<Session>,
    /// Bumped whenever a session starts or ends, so stale tasks know to quit.
    epoch: AtomicU64,
    epoch_changed: Notify,
    /// Join requests on the host's screen, by token: (let them in, remember them).
    pending_join: Mutex<HashMap<u64, oneshot::Sender<(bool, bool)>>>,
    asks: AtomicU64,
    downloads: Mutex<HashMap<String, Arc<Download>>>,
    /// Videos this guest asked for, restarted after a reconnect.
    wanted: Mutex<HashSet<String>>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct JoinInfo {
    pub host_name: String,
}

/// A join request the host is being asked about.
struct Ask {
    id: EndpointId,
    /// Fired when the same device asks again (a double click): the newer request wins.
    replaced: Arc<Notify>,
}

/// What the host's connection handler decided about a hello.
enum Verdict {
    Refuse(String),
    /// A seat holder coming back after a dropped connection.
    Return,
    /// A remembered person: straight in.
    Admit,
    /// Show the host a prompt.
    Ask { token: u64, replaced: Arc<Notify> },
}

/// A connection that got in, and its control stream.
struct Link {
    host_name: String,
    library: Vec<MovieSummary>,
    trusted: bool,
    peer: Peer,
    recv: RecvStream,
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
            my_avatar: Mutex::new(String::new()),
            session: tokio::sync::Mutex::new(Session::Idle),
            epoch: AtomicU64::new(0),
            epoch_changed: Notify::new(),
            pending_join: Mutex::new(HashMap::new()),
            asks: AtomicU64::new(0),
            downloads: Mutex::new(HashMap::new()),
            wanted: Mutex::new(HashSet::new()),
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

    pub fn set_avatar(&self, avatar: &str) {
        *self.my_avatar.lock().unwrap() = clean_avatar(avatar);
    }

    fn name(&self) -> String {
        self.my_name.lock().unwrap().clone()
    }

    fn avatar(&self) -> String {
        self.my_avatar.lock().unwrap().clone()
    }

    /// The user renamed themselves or picked another avatar: everyone in the room
    /// sees it straight away (the host tells the guests, a guest tells the host).
    pub async fn profile_changed(&self) {
        let (name, avatar) = (self.name(), self.avatar());
        let mut s = self.session.lock().await;
        match &mut *s {
            Session::Hosting { my_name, .. } => {
                *my_name = name;
                self.members_changed(&s);
            }
            Session::Guest { peer: Some(p), .. } => {
                let _ = p.tx.send(Ctrl::Profile { name, avatar });
            }
            _ => {}
        }
    }

    fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::SeqCst)
    }

    /// Starts something new (hosting, joining, leaving) and returns its epoch.
    /// Anything older that is still running will notice and stop.
    fn next_epoch(&self) -> u64 {
        let e = self.epoch.fetch_add(1, Ordering::SeqCst) + 1;
        self.epoch_changed.notify_waiters();
        e
    }

    /// Resolves once `epoch` is no longer current.
    async fn superseded(&self, epoch: u64) {
        loop {
            let changed = self.epoch_changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if self.epoch() != epoch {
                return;
            }
            changed.await;
        }
    }

    /// Runs `fut` unless `epoch` ends first.
    async fn unless_superseded<T>(&self, epoch: u64, fut: impl std::future::Future<Output = Result<T>>) -> Result<T> {
        tokio::select! {
            r = fut => r,
            _ = self.superseded(epoch) => Err(anyhow!(CANCELLED)),
        }
    }

    // ------------------------------------------------------------------ host

    /// Opens a room and returns its invite.
    pub async fn host(self: &Arc<Self>, my_name: String) -> Result<String> {
        self.leave().await;
        let epoch = self.next_epoch();
        // Wait for the home relay so a guest can always reach us.
        self.unless_superseded(epoch, async {
            let _ = tokio::time::timeout(Duration::from_secs(10), self.endpoint.online()).await;
            Ok(())
        })
        .await?;

        let secret = invite::new_secret();
        let invite = invite::encode(self.endpoint.id(), &secret);
        {
            let mut s = self.session.lock().await;
            if self.epoch() != epoch {
                bail!(CANCELLED);
            }
            *s = Session::Hosting {
                secret,
                invite: invite.clone(),
                my_name,
                seats: HashMap::new(),
                asking: HashMap::new(),
            };
            self.members_changed(&s);
        }
        tracing::info!("hosting as {}", self.endpoint.id());
        // Seats of people who never came back are given up after SEAT_KEPT_FOR.
        let net = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                    _ = net.superseded(epoch) => return,
                }
                let mut s = net.session.lock().await;
                if net.epoch() != epoch {
                    return;
                }
                if let Session::Hosting { seats, .. } = &mut *s {
                    let gone: Vec<EndpointId> = seats.iter().filter(|(_, st)| !st.kept()).map(|(id, _)| *id).collect();
                    for id in &gone {
                        if let Some(st) = seats.remove(id) {
                            tracing::info!("{} didn't come back, seat given up", st.name);
                            (net.emit)("peer", json!({ "id": id.to_string(), "name": st.name, "online": false, "reconnecting": false }));
                        }
                    }
                    if !gone.is_empty() {
                        net.members_changed(&s);
                    }
                }
            }
        });
        // Let remembered people know straight away, instead of at their next check.
        let net = self.clone();
        tokio::spawn(async move {
            net.partners_status().await;
        });
        Ok(invite)
    }

    async fn handle_incoming(self: &Arc<Self>, conn: Connection) -> Result<()> {
        let (send, mut recv) = tokio::time::timeout(Duration::from_secs(10), conn.accept_bi()).await??;
        let hello = tokio::time::timeout(Duration::from_secs(10), read_json::<Ctrl>(&mut recv, MAX_CONTROL_FRAME)).await??;
        let Ctrl::Hello { name, avatar, version, secret } = hello else {
            bail!("expected hello");
        };
        let name = clean_name(&name);
        let avatar = clean_avatar(&avatar);
        let who = conn.remote_id();
        let remembered = self.partners.is_trusted(&who);
        let shown_secret = secret.as_deref().and_then(parse_secret);

        // Everything goes through the writer from here on, so replies stay in order.
        let mute = Arc::new(AtomicBool::new(false));
        let tx = spawn_writer(send, mute.clone());

        let (verdict, epoch) = {
            let mut s = self.session.lock().await;
            let epoch = self.epoch();
            let v = match &mut *s {
                _ if version != PROTOCOL_VERSION => {
                    Verdict::Refuse("Your Hearth version doesn't match the host's. Update both apps.".into())
                }
                Session::Hosting { secret, seats, asking, my_name, .. } => {
                    if seats.get(&who).is_some_and(|st| st.kept()) {
                        Verdict::Return
                    } else if kept_count(seats) >= MAX_GUESTS {
                        Verdict::Refuse(format!("{my_name}'s room is full ({MAX_PEOPLE} people). Try again when someone leaves."))
                    } else if !remembered && !shown_secret.is_some_and(|x| invite::same_secret(&x, secret)) {
                        Verdict::Refuse("This invite doesn't work any more. Ask the host to send a new one.".into())
                    } else if remembered {
                        Verdict::Admit
                    } else {
                        // Same device asking again (a double click): its newer request replaces the old one.
                        asking.retain(|_, a| {
                            if a.id == who {
                                a.replaced.notify_one();
                            }
                            a.id != who
                        });
                        if asking.len() >= MAX_GUESTS {
                            Verdict::Refuse("The host has several people waiting to join. Try again in a moment.".into())
                        } else {
                            let token = self.asks.fetch_add(1, Ordering::SeqCst) + 1;
                            let replaced = Arc::new(Notify::new());
                            asking.insert(token, Ask { id: who, replaced: replaced.clone() });
                            Verdict::Ask { token, replaced }
                        }
                    }
                }
                _ => Verdict::Refuse(format!("{} isn't hosting right now.", self.name())),
            };
            (v, epoch)
        };

        let mut remember = false;
        match verdict {
            Verdict::Refuse(reason) => return refuse(tx, &conn, reason).await,
            Verdict::Return | Verdict::Admit => {}
            Verdict::Ask { token, replaced } => {
                let (otx, orx) = oneshot::channel();
                self.pending_join.lock().unwrap().insert(token, otx);
                (self.emit)("join-request", json!({ "id": token, "name": name }));
                let answer = tokio::select! {
                    r = tokio::time::timeout(ANSWER_TIMEOUT, orx) => r.ok().and_then(|r| r.ok()),
                    // They gave up (or their app closed) while the host was deciding.
                    _ = conn.closed() => None,
                    _ = replaced.notified() => None,
                    _ = self.superseded(epoch) => None,
                };
                // Tidy up only if this is still the current request: a newer one from
                // the same device may already be on the host's screen.
                if let Session::Hosting { asking, .. } = &mut *self.session.lock().await {
                    asking.remove(&token);
                }
                self.pending_join.lock().unwrap().remove(&token);
                (self.emit)("join-request-closed", json!({ "id": token }));
                match answer {
                    Some((true, r)) => remember = r,
                    Some((false, _)) => return refuse(tx, &conn, "The host didn't let you in.".into()).await,
                    None if conn.close_reason().is_some() => return Ok(()),
                    None => return refuse(tx, &conn, "The host didn't answer.".into()).await,
                }
            }
        }

        // Take a seat, unless the room ended or filled up meanwhile.
        let trusted = remembered || remember;
        let slot = {
            let mut s = self.session.lock().await;
            let (host_name, slot) = match &mut *s {
                Session::Hosting { seats, my_name, .. } if self.epoch() == epoch => {
                    let returning = seats.get(&who).is_some_and(|st| st.kept());
                    if !returning && kept_count(seats) >= MAX_GUESTS {
                        let reason = format!("{my_name}'s room filled up while you were waiting. Try again when someone leaves.");
                        drop(s);
                        return refuse(tx, &conn, reason).await;
                    }
                    // Seats nobody came back for are free again.
                    seats.retain(|id, st| st.kept() || *id == who);
                    let slot = match seats.get_mut(&who) {
                        Some(st) => {
                            // A returning guest's old connection may not have timed out yet.
                            if let Some(old) = st.peer.take() {
                                old.conn.close(2u32.into(), b"replaced");
                            }
                            st.slot
                        }
                        None => (1..=MAX_GUESTS as u8).find(|n| !seats.values().any(|st| st.slot == *n)).unwrap_or(MAX_GUESTS as u8),
                    };
                    seats.insert(
                        who,
                        Seat {
                            name: name.clone(),
                            avatar: avatar.clone(),
                            slot,
                            peer: Some(Peer { conn: conn.clone(), tx: tx.clone(), mute: mute.clone() }),
                            lost_at: None,
                        },
                    );
                    (my_name.clone(), slot)
                }
                _ => {
                    drop(s);
                    return refuse(tx, &conn, format!("{} isn't hosting right now.", self.name())).await;
                }
            };
            let _ = tx.send(Ctrl::Welcome { host_name, library: self.library.shareable(), trusted });
            self.members_changed(&s);
            slot
        };
        if trusted {
            self.partners.remember(&who, &name);
            (self.emit)("partners-changed", json!({}));
        }
        tracing::info!("{name} is in the room (slot {slot})");
        (self.emit)("peer", json!({ "id": who.to_string(), "name": name, "online": true }));
        self.spawn_voice_reader(conn.clone(), epoch, Some(who));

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

        // Control messages until they leave or the connection dies.
        let end = self.read_control(recv, &mute, Some(who)).await;
        conn.close(0u32.into(), b"bye");

        let mut s = self.session.lock().await;
        if self.epoch() != epoch {
            return Ok(());
        }
        if let Session::Hosting { seats, .. } = &mut *s {
            // Only if this is still the current connection: a reconnect may have replaced it.
            let current = seats.get(&who).is_some_and(|st| st.peer.as_ref().is_some_and(|p| p.is(&conn)));
            if current {
                match end {
                    End::Bye => {
                        seats.remove(&who);
                    }
                    End::Lost => {
                        if let Some(st) = seats.get_mut(&who) {
                            st.peer = None;
                            st.lost_at = Some(Instant::now());
                        }
                    }
                }
                self.members_changed(&s);
                drop(s);
                tracing::info!("{name} left ({end:?})");
                (self.emit)("peer", json!({ "id": who.to_string(), "name": name, "online": false, "reconnecting": end == End::Lost }));
            }
        }
        Ok(())
    }

    /// The host's answer to join request `id`. `remember` lets this guest come back
    /// later without an invite or another prompt.
    pub fn answer_join(&self, id: u64, accept: bool, remember: bool) {
        if let Some(tx) = self.pending_join.lock().unwrap().remove(&id) {
            let _ = tx.send((accept, accept && remember));
        }
    }

    /// Who's in the room right now, the host first.
    fn members(&self, s: &Session) -> Vec<Member> {
        match s {
            Session::Hosting { seats, my_name, .. } => {
                let mut list: Vec<Member> = seats
                    .iter()
                    .filter(|(_, st)| st.kept())
                    .map(|(id, st)| Member {
                        id: id.to_string(),
                        name: st.name.clone(),
                        avatar: st.avatar.clone(),
                        host: false,
                        online: st.peer.is_some(),
                        reconnecting: st.peer.is_none(),
                        slot: st.slot,
                    })
                    .collect();
                list.sort_by_key(|m| m.slot);
                list.insert(
                    0,
                    Member {
                        id: self.endpoint.id().to_string(),
                        name: my_name.clone(),
                        avatar: self.avatar(),
                        host: true,
                        online: true,
                        reconnecting: false,
                        slot: 0,
                    },
                );
                list
            }
            Session::Guest { members, .. } => members.clone(),
            Session::Idle => vec![],
        }
    }

    /// Host: tell every guest (and our own screen) who's in the room. Call with the
    /// session locked, so lists go out in the order the changes happened.
    fn members_changed(&self, s: &Session) {
        let members = self.members(s);
        if let Session::Hosting { seats, .. } = s {
            for (_, p) in connected(seats) {
                let _ = p.tx.send(Ctrl::Members { members: members.clone() });
            }
        }
        self.emit_members(&members);
    }

    fn emit_members(&self, members: &[Member]) {
        (self.emit)("members", json!({ "members": members, "you": self.endpoint.id().to_string(), "max": MAX_PEOPLE }));
    }

    /// Who's in the room, as this app sees it.
    pub async fn room_members(&self) -> Vec<Member> {
        self.members(&*self.session.lock().await)
    }

    async fn serve_request(&self, mut send: SendStream, mut recv: RecvStream) -> Result<()> {
        let req: Req = read_json(&mut recv, MAX_CONTROL_FRAME).await?;
        let lib = self.library.clone();
        // Ids come from the other computer: only ever look up videos we actually have.
        let known = |id: &str| is_video_id(id) && lib.is_complete(id);
        match req {
            Req::Manifest { id } => {
                let m = if known(&id) { lib.manifest(&id) } else { None };
                write_frame(&mut send, &serde_json::to_vec(&m)?).await?;
            }
            Req::Thumb { id } => {
                let bytes = if known(&id) { tokio::fs::read(lib.thumb_path(&id)).await.unwrap_or_default() } else { vec![] };
                write_frame(&mut send, &bytes).await?;
            }
            Req::Chunks { id, start, count } => {
                if !known(&id) {
                    bail!("not a complete video");
                }
                // Someone in the room is watching it from this copy: it's in use.
                lib.touch(&id);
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

    /// Join with an invite the host sent.
    pub async fn join(self: &Arc<Self>, invite_text: &str, my_name: String) -> Result<JoinInfo> {
        let inv = invite::parse(invite_text)?;
        if inv.host == self.endpoint.id() {
            bail!("That's your own invite. Send it to the person you want to watch with.");
        }
        self.leave().await;
        let epoch = self.next_epoch();
        self.join_with(inv.host, Some(inv.secret), my_name, epoch).await
    }

    /// Join a remembered person's room directly, no invite needed.
    pub async fn join_partner(self: &Arc<Self>, id: &str, my_name: String) -> Result<JoinInfo> {
        let id = EndpointId::from_str(id).context("This person isn't remembered on this device")?;
        self.leave().await;
        let epoch = self.next_epoch();
        self.join_with(id, None, my_name, epoch).await
    }

    async fn join_with(self: &Arc<Self>, host: EndpointId, secret: Option<Secret>, my_name: String, epoch: u64) -> Result<JoinInfo> {
        self.set_name(my_name);
        let link = match self.connect_to_host(host, secret, epoch, true).await {
            Ok(l) => l,
            // Unwrap our own refusal type so the UI shows just the reason.
            Err(e) => match e.downcast_ref::<Refused>() {
                Some(r) => bail!("{}", r.0),
                None => return Err(e),
            },
        };

        // Remember a host who remembered us; drop one who no longer does.
        if link.trusted {
            self.partners.remember(&host, &link.host_name);
        } else if self.partners.is_trusted(&host) {
            self.partners.forget(&host.to_string());
        }
        (self.emit)("partners-changed", json!({}));

        {
            let mut s = self.session.lock().await;
            if self.epoch() != epoch {
                link.peer.conn.close(0u32.into(), b"cancelled");
                bail!(CANCELLED);
            }
            *s = Session::Guest {
                host_name: link.host_name.clone(),
                secret,
                peer: Some(link.peer.clone_handle()),
                remote: link.library,
                members: vec![],
            };
        }
        self.spawn_voice_reader(link.peer.conn.clone(), epoch, None);
        let net = self.clone();
        let host_name = link.host_name.clone();
        tokio::spawn(async move { net.guest_loop(host, host_name, epoch, link.peer, link.recv).await });
        Ok(JoinInfo { host_name: link.host_name })
    }

    /// Connect, say hello and wait for the host's answer.
    /// Uses the name and avatar as they are now, so a rename survives a reconnect.
    async fn connect_to_host(&self, host: EndpointId, secret: Option<Secret>, epoch: u64, first: bool) -> Result<Link> {
        let conn = self
            .unless_superseded(epoch, async {
                tokio::time::timeout(CONNECT_TIMEOUT, self.endpoint.connect(host, ALPN))
                    .await
                    .context("The host's computer didn't answer in time")?
                    .context("Couldn't reach the host")
            })
            .await?;
        let attempt = async {
            let (send, mut recv) = conn.open_bi().await?;
            let mute = Arc::new(AtomicBool::new(false));
            let tx = spawn_writer(send, mute.clone());
            let _ = tx.send(Ctrl::Hello {
                name: self.name(),
                avatar: self.avatar(),
                version: PROTOCOL_VERSION,
                secret: secret.map(|s| hex(&s)),
            });
            if first {
                (self.emit)("join-waiting", json!({}));
            }
            // Keep-alive pings arrive while the host is still deciding: skip them.
            let reply = tokio::time::timeout(ANSWER_TIMEOUT + Duration::from_secs(10), async {
                loop {
                    match read_json::<Ctrl>(&mut recv, MAX_CONTROL_FRAME).await? {
                        Ctrl::Ping => continue,
                        other => return anyhow::Ok(other),
                    }
                }
            })
            .await
            .context("The host didn't answer")?
            .context("Lost the connection to the host")?;
            match reply {
                Ctrl::Welcome { host_name, library, trusted } => Ok(Link {
                    host_name: clean_name(&host_name),
                    library,
                    trusted,
                    peer: Peer { conn: conn.clone(), tx, mute },
                    recv,
                }),
                Ctrl::Rejected { reason } => Err(anyhow::Error::new(Refused(reason))),
                _ => bail!("Unexpected answer from the host"),
            }
        };
        let res = self.unless_superseded(epoch, attempt).await;
        if res.is_err() {
            // Closing tells the host right away, so its prompt disappears.
            conn.close(0u32.into(), b"cancelled");
        }
        res
    }

    /// Runs for the whole time we're a guest: reads the host's messages and, if the
    /// connection drops, keeps trying to get back in.
    async fn guest_loop(self: Arc<Self>, host: EndpointId, host_name: String, epoch: u64, mut peer: Peer, mut recv: RecvStream) {
        loop {
            let end = self.read_control(recv, &peer.mute, None).await;
            peer.conn.close(0u32.into(), b"bye");
            if self.epoch() != epoch {
                return;
            }
            if end == End::Bye {
                self.end_as_guest(epoch, format!("{host_name} ended the session.")).await;
                return;
            }

            tracing::info!("lost the connection to {host_name}, reconnecting");
            let secret = {
                let mut s = self.session.lock().await;
                match &mut *s {
                    Session::Guest { peer: p, secret, .. } if self.epoch() == epoch => {
                        *p = None;
                        *secret
                    }
                    _ => return,
                }
            };
            (self.emit)("connection", json!({ "state": "reconnecting" }));

            let started = Instant::now();
            let link = loop {
                match self.connect_to_host(host, secret, epoch, false).await {
                    Ok(link) => break link,
                    Err(e) if self.epoch() != epoch => return tracing::debug!("reconnect stopped: {e:#}"),
                    Err(e) if e.downcast_ref::<Refused>().is_some() => {
                        self.end_as_guest(epoch, e.to_string()).await;
                        return;
                    }
                    Err(e) => {
                        tracing::debug!("reconnect attempt: {e:#}");
                        if started.elapsed() > RECONNECT_FOR {
                            self.end_as_guest(epoch, format!("Lost the connection to {host_name}.")).await;
                            return;
                        }
                        tokio::select! {
                            _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                            _ = self.superseded(epoch) => return,
                        }
                    }
                }
            };

            {
                let mut s = self.session.lock().await;
                match &mut *s {
                    Session::Guest { peer: p, remote, .. } if self.epoch() == epoch => {
                        *p = Some(link.peer.clone_handle());
                        *remote = link.library;
                    }
                    _ => {
                        link.peer.conn.close(0u32.into(), b"cancelled");
                        return;
                    }
                }
            }
            tracing::info!("back in {host_name}'s room");
            self.spawn_voice_reader(link.peer.conn.clone(), epoch, None);
            (self.emit)("connection", json!({ "state": "connected" }));
            (self.emit)("remote-library-changed", json!({}));
            // Pick up downloads where they stopped.
            let wanted: Vec<String> = self.wanted.lock().unwrap().iter().cloned().collect();
            for id in wanted {
                if let Err(e) = self.ensure_download(&id).await {
                    tracing::warn!("resuming download {id}: {e:#}");
                }
            }
            peer = link.peer;
            recv = link.recv;
        }
    }

    async fn end_as_guest(&self, epoch: u64, reason: String) {
        if self.epoch() != epoch {
            return;
        }
        self.leave().await;
        (self.emit)("session-ended", json!({ "reason": reason }));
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

    /// Delete a video from this computer. A download of it stops first; a host's
    /// guests see it leave the library. A guest can download it again later while
    /// the host still has it.
    pub async fn delete_video(&self, id: &str) -> Result<()> {
        if !is_video_id(id) {
            bail!("unknown video");
        }
        self.wanted.lock().unwrap().remove(id);
        if let Some(dl) = self.downloads.lock().unwrap().remove(id) {
            dl.stop.store(true, Ordering::SeqCst);
        }
        self.library.delete(id)?;
        self.library_changed().await;
        (self.emit)("download-progress", json!({ "id": id, "progress": 0.0, "done": false, "deleted": true }));
        Ok(())
    }

    /// Delete every video nobody has opened for `max_age_secs` (28 days in the app),
    /// except one that is downloading right now. Returns the titles removed.
    pub async fn remove_unused(&self, max_age_secs: u64) -> Vec<String> {
        let cutoff = crate::library::now_secs().saturating_sub(max_age_secs);
        let mut removed = vec![];
        for (id, title) in self.library.unused_since(cutoff) {
            if self.downloads.lock().unwrap().contains_key(&id) {
                continue;
            }
            match self.delete_video(&id).await {
                Ok(()) => {
                    tracing::info!("{id}: not opened for {} days, removed", max_age_secs / 86_400);
                    removed.push(title);
                }
                Err(e) => tracing::warn!("{id}: couldn't remove an unused video: {e:#}"),
            }
        }
        removed
    }

    async fn guest_conn(&self) -> Option<Connection> {
        match &*self.session.lock().await {
            Session::Guest { peer: Some(p), .. } => Some(p.conn.clone()),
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
        if !is_video_id(id) {
            bail!("unknown video");
        }
        if self.library.is_complete(id) {
            return Ok(());
        }
        if !matches!(&*self.session.lock().await, Session::Guest { .. }) {
            bail!("Not connected to the host");
        }
        self.wanted.lock().unwrap().insert(id.to_string());
        // While reconnecting this waits: the download restarts once we're back in.
        let Some(conn) = self.guest_conn().await else { return Ok(()) };
        if self.downloads.lock().unwrap().get(id).is_some_and(|d| d.conn_id == conn.stable_id()) {
            return Ok(());
        }

        if !self.library.has(id) {
            let (_s, mut recv) = Self::request(&conn, &Req::Manifest { id: id.to_string() }).await?;
            let m: Option<Manifest> = serde_json::from_slice(&read_frame(&mut recv, MAX_CONTROL_FRAME).await?)?;
            let m = m.context("The host doesn't have this video any more")?;
            if m.id != id {
                bail!("host sent the wrong manifest");
            }
            self.library.create_partial(m)?;
            if let Ok((_s, mut recv)) = Self::request(&conn, &Req::Thumb { id: id.to_string() }).await {
                if let Ok(bytes) = read_frame(&mut recv, MAX_CONTROL_FRAME).await {
                    let _ = self.library.save_thumb(id, &bytes);
                }
            }
        }

        let dl = {
            let mut map = self.downloads.lock().unwrap();
            let mut playhead = 0;
            if let Some(old) = map.get(id) {
                if old.conn_id == conn.stable_id() {
                    return Ok(());
                }
                // Left over from before a reconnect: stop it and carry on from its playhead.
                old.stop.store(true, Ordering::SeqCst);
                playhead = old.playhead.load(Ordering::SeqCst);
            }
            let dl = Arc::new(Download {
                conn_id: conn.stable_id(),
                playhead: AtomicU32::new(playhead),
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
                    {
                        let mut map = net.downloads.lock().unwrap();
                        if map.get(&id).is_some_and(|d| Arc::ptr_eq(d, &dl)) {
                            map.remove(&id);
                        }
                    }
                    if net.library.is_complete(&id) {
                        net.wanted.lock().unwrap().remove(&id);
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
        let mut failures = 0u32;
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
            match res {
                Ok(()) => failures = 0,
                Err(e) => {
                    failures += 1;
                    tracing::debug!("chunks {start}+{count} failed: {e:#}");
                    // Back off a little more each time, so a broken host isn't hammered.
                    tokio::time::sleep(Duration::from_millis(500 * u64::from(failures.min(8)))).await;
                }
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
            let data = tokio::time::timeout(Duration::from_secs(30), read_frame(&mut recv, MAX_FRAME))
                .await
                .context("chunk timed out")??;
            let lib = self.library.clone();
            let id = id.to_string();
            // write_chunk checks the chunk's hash, so a bad or stale chunk is never kept.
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

    //
    // In a room with several guests the host forwards each guest's frames to the
    // others, with one byte in front saying who's talking (their slot; 0 is the host).
    // Guests send plain frames to the host.

    /// `from` is the guest on the other end when we're the host, None when we're a guest.
    fn spawn_voice_reader(self: &Arc<Self>, conn: Connection, epoch: u64, from: Option<EndpointId>) {
        let net = self.clone();
        tokio::spawn(async move {
            let mut first = true;
            while let Ok(frame) = conn.read_datagram().await {
                if net.epoch() != epoch {
                    break;
                }
                if first {
                    tracing::info!("voice: receiving from {}", from.map(|f| f.fmt_short().to_string()).unwrap_or("the host".into()));
                    first = false;
                }
                match from {
                    Some(who) => {
                        (net.emit)("voice", json!({ "from": who.to_string(), "frame": frame.to_vec() }));
                        let s = net.session.lock().await;
                        if let Session::Hosting { seats, .. } = &*s {
                            let Some(slot) = seats.get(&who).map(|st| st.slot) else { continue };
                            let mut out = Vec::with_capacity(frame.len() + 1);
                            out.push(slot);
                            out.extend_from_slice(&frame);
                            let out = Bytes::from(out);
                            for (id, p) in connected(seats) {
                                if *id != who {
                                    send_datagram(&p.conn, out.clone());
                                }
                            }
                        }
                    }
                    None => {
                        let Some((&slot, rest)) = frame.split_first() else { continue };
                        let speaker = match &*net.session.lock().await {
                            Session::Guest { members, .. } => members.iter().find(|m| m.slot == slot).map(|m| m.id.clone()),
                            _ => None,
                        };
                        (net.emit)("voice", json!({ "from": speaker.unwrap_or_else(|| format!("slot-{slot}")), "frame": rest.to_vec() }));
                    }
                }
            }
        });
    }

    pub async fn send_voice(&self, frame: Vec<u8>) {
        match &*self.session.lock().await {
            Session::Hosting { seats, .. } => {
                let mut out = Vec::with_capacity(frame.len() + 1);
                out.push(0);
                out.extend_from_slice(&frame);
                let out = Bytes::from(out);
                for (_, p) in connected(seats) {
                    send_datagram(&p.conn, out.clone());
                }
            }
            Session::Guest { peer: Some(p), .. } => send_datagram(&p.conn, Bytes::from(frame)),
            _ => {}
        }
    }

    // ------------------------------------------------------------------ shared

    /// Hosting or in someone's room right now. Never blocks: a session that's busy
    /// changing counts as in a room.
    pub fn in_room(&self) -> bool {
        self.session.try_lock().map(|s| !matches!(*s, Session::Idle)).unwrap_or(true)
    }

    pub async fn is_connected(&self) -> bool {
        match &*self.session.lock().await {
            Session::Guest { peer, .. } => peer.as_ref().is_some_and(|p| p.conn.close_reason().is_none()),
            Session::Hosting { .. } => true,
            Session::Idle => false,
        }
    }

    /// Sync messages are best effort: while someone is away theirs are dropped, and
    /// the host's regular state broadcast brings everyone back in line.
    /// The host sends to everyone, or to one guest when the message has a `to` id.
    /// A guest always sends to the host.
    pub async fn send_sync(&self, data: Value) -> Result<()> {
        match &*self.session.lock().await {
            Session::Hosting { seats, .. } => {
                let to = data.get("to").and_then(Value::as_str).and_then(|t| EndpointId::from_str(t).ok());
                for (id, p) in connected(seats) {
                    if to.is_none_or(|t| t == *id) {
                        let _ = p.tx.send(Ctrl::Sync { data: data.clone() });
                    }
                }
            }
            Session::Guest { peer: Some(p), .. } => {
                let _ = p.tx.send(Ctrl::Sync { data });
            }
            _ => {}
        }
        Ok(())
    }

    /// Host only: tell the guests the library changed (after an import).
    pub async fn library_changed(&self) {
        let s = self.session.lock().await;
        if let Session::Hosting { seats, .. } = &*s {
            let library = self.library.shareable();
            for (_, p) in connected(seats) {
                let _ = p.tx.send(Ctrl::Library { library: library.clone() });
            }
        }
    }

    /// The current room's invite, while hosting.
    pub async fn invite(&self) -> Option<String> {
        match &*self.session.lock().await {
            Session::Hosting { invite, .. } => Some(invite.clone()),
            _ => None,
        }
    }

    /// `from` is the guest on the other end when we're the host, None when we're a guest.
    async fn read_control(self: &Arc<Self>, mut recv: RecvStream, mute: &AtomicBool, from: Option<EndpointId>) -> End {
        let mut deadline = tokio::time::Instant::now() + DEAD_AFTER;
        loop {
            let msg = match tokio::time::timeout_at(deadline, read_json::<Ctrl>(&mut recv, MAX_CONTROL_FRAME)).await {
                Ok(Ok(m)) => m,
                _ => return End::Lost,
            };
            if mute.load(Ordering::SeqCst) {
                continue;
            }
            deadline = tokio::time::Instant::now() + DEAD_AFTER;
            match msg {
                Ctrl::Sync { mut data } => match from {
                    // From a guest: say who sent it. Mic on/off goes on to the other guests.
                    Some(who) => {
                        if let Some(o) = data.as_object_mut() {
                            o.insert("from".into(), json!(who.to_string()));
                            o.remove("to");
                        }
                        if data.get("type").and_then(Value::as_str) == Some("voice") {
                            if let Session::Hosting { seats, .. } = &*self.session.lock().await {
                                for (id, p) in connected(seats) {
                                    if *id != who {
                                        let _ = p.tx.send(Ctrl::Sync { data: data.clone() });
                                    }
                                }
                            }
                        }
                        (self.emit)("sync", data);
                    }
                    // From the host: its own messages have no sender yet; relayed ones keep theirs.
                    None => {
                        if let Some(o) = data.as_object_mut() {
                            if !o.contains_key("from") {
                                let host = match &*self.session.lock().await {
                                    Session::Guest { members, .. } => members.iter().find(|m| m.host).map(|m| m.id.clone()),
                                    _ => None,
                                };
                                o.insert("from".into(), json!(host.unwrap_or_else(|| "host".into())));
                            }
                        }
                        (self.emit)("sync", data);
                    }
                },
                Ctrl::Members { members } if from.is_none() => {
                    let members: Vec<Member> = members
                        .into_iter()
                        .take(MAX_PEOPLE)
                        .map(|m| Member { name: clean_name(&m.name), avatar: clean_avatar(&m.avatar), ..m })
                        .collect();
                    if let Session::Guest { members: mine, .. } = &mut *self.session.lock().await {
                        mine.clone_from(&members);
                    }
                    self.emit_members(&members);
                }
                Ctrl::Profile { name, avatar } => {
                    let Some(who) = from else { continue };
                    let mut s = self.session.lock().await;
                    let changed = match &mut *s {
                        Session::Hosting { seats, .. } => match seats.get_mut(&who) {
                            Some(st) => {
                                st.name = clean_name(&name);
                                st.avatar = clean_avatar(&avatar);
                                true
                            }
                            None => false,
                        },
                        _ => false,
                    };
                    if changed {
                        self.members_changed(&s);
                        drop(s);
                        self.partners.update_name(&who, &clean_name(&name));
                    }
                }
                Ctrl::Library { library } => {
                    if let Session::Guest { remote, .. } = &mut *self.session.lock().await {
                        *remote = library;
                    }
                    (self.emit)("remote-library-changed", json!({}));
                }
                Ctrl::Bye => return End::Bye,
                _ => {}
            }
        }
    }

    pub async fn leave(&self) {
        self.next_epoch();
        for (_, tx) in self.pending_join.lock().unwrap().drain() {
            let _ = tx.send((false, false));
        }
        {
            let mut map = self.downloads.lock().unwrap();
            for dl in map.values() {
                dl.stop.store(true, Ordering::SeqCst);
            }
            map.clear();
        }
        self.wanted.lock().unwrap().clear();
        let old = std::mem::replace(&mut *self.session.lock().await, Session::Idle);
        let peers: Vec<Peer> = match old {
            Session::Idle => return,
            Session::Hosting { seats, .. } => seats.into_values().filter_map(|s| s.peer).collect(),
            Session::Guest { peer, .. } => peer.into_iter().collect(),
        };
        self.emit_members(&[]);
        for p in &peers {
            let _ = p.tx.send(Ctrl::Bye);
        }
        if !peers.is_empty() {
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        for p in peers {
            p.conn.close(0u32.into(), b"bye");
        }
    }

    /// App is closing.
    pub async fn shutdown(&self) {
        self.leave().await;
        self.endpoint.close().await;
    }

    // ------------------------------------------------------------ test hooks

    /// Test only: the current connection goes silent from this side, like a network
    /// that stopped carrying packets. Both sides notice within DEAD_AFTER.
    #[doc(hidden)]
    pub async fn debug_go_silent(&self) {
        for p in self.debug_peers().await {
            p.mute.store(true, Ordering::SeqCst);
        }
    }

    async fn debug_peers(&self) -> Vec<Peer> {
        match &*self.session.lock().await {
            Session::Hosting { seats, .. } => connected(seats).map(|(_, p)| p.clone_handle()).collect(),
            Session::Guest { peer: Some(p), .. } => vec![p.clone_handle()],
            _ => vec![],
        }
    }

    /// Test only: the current connection breaks without a goodbye.
    #[doc(hidden)]
    pub async fn debug_break_connection(&self) {
        for p in self.debug_peers().await {
            p.conn.close(9u32.into(), b"broken");
        }
    }

    /// Test only: the app dies. No goodbye, and nothing answers afterwards.
    #[doc(hidden)]
    pub async fn debug_crash(&self) {
        self.debug_go_silent().await;
        self.endpoint.close().await;
    }

    /// Test only: a one-line summary of the session.
    #[doc(hidden)]
    pub async fn debug_state(&self) -> String {
        match &*self.session.lock().await {
            Session::Idle => "idle".into(),
            Session::Hosting { seats, asking, .. } => {
                let mut names: Vec<(u8, String)> = seats.values().filter(|s| s.kept()).map(|s| (s.slot, s.name.clone())).collect();
                names.sort();
                format!(
                    "hosting guests=[{}] connected={} asking={}",
                    names.into_iter().map(|(_, n)| n).collect::<Vec<_>>().join(","),
                    connected(seats).count(),
                    asking.len()
                )
            }
            Session::Guest { host_name, peer, .. } => format!("guest of {host_name} connected={}", peer.is_some()),
        }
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
            // Busy once the room is full.
            Session::Hosting { seats, .. } => (true, kept_count(seats) >= MAX_GUESTS),
            Session::Guest { .. } => (false, true),
            Session::Idle => (false, false),
        };
        Presence {
            name: self.name(),
            avatar: self.avatar(),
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
            avatar: String::new(),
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
                let theirs: Presence = read_json(&mut recv, MAX_CONTROL_FRAME).await?;
                conn.close(0u32.into(), b"ok");
                anyhow::Ok(theirs)
            };
            if let Ok(Ok(theirs)) = tokio::time::timeout(Duration::from_secs(8), check).await {
                self.partners.update_name(&id, &theirs.name);
                status.name = clean_name(&theirs.name);
                status.avatar = clean_avatar(&theirs.avatar);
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
        let theirs: Presence = tokio::time::timeout(Duration::from_secs(5), read_json(&mut recv, MAX_CONTROL_FRAME)).await??;
        write_json(&mut send, &self.my_presence().await).await?;
        send.finish()?;
        self.partners.update_name(&id, &theirs.name);
        (self.emit)(
            "partner-presence",
            json!(PartnerStatus {
                id: id.to_string(),
                name: clean_name(&theirs.name),
                avatar: clean_avatar(&theirs.avatar),
                online: true,
                hosting: theirs.hosting,
                busy: theirs.busy,
            }),
        );
        let _ = tokio::time::timeout(Duration::from_secs(3), send.stopped()).await;
        Ok(())
    }
}

fn send_datagram(conn: &Connection, frame: Bytes) {
    if frame.len() <= conn.max_datagram_size().unwrap_or(0) {
        let _ = conn.send_datagram(frame);
    }
}

async fn refuse(tx: mpsc::UnboundedSender<Ctrl>, conn: &Connection, reason: String) -> Result<()> {
    tracing::info!("refused a join: {reason}");
    let _ = tx.send(Ctrl::Rejected { reason });
    drop(tx);
    // Give the answer a moment to arrive before hanging up.
    let _ = tokio::time::timeout(Duration::from_secs(2), conn.closed()).await;
    conn.close(0u32.into(), b"refused");
    Ok(())
}

/// Names come from the other computer: keep them short and printable.
fn clean_name(name: &str) -> String {
    let s: String = name.chars().filter(|c| !c.is_control()).take(32).collect();
    let s = s.trim();
    if s.is_empty() {
        "Someone".into()
    } else {
        s.to_string()
    }
}

/// Avatars are "style:seed", drawn on each computer with DiceBear (src/avatar.ts).
/// Anything else from the other computer becomes "" (the first letter of the name).
pub fn clean_avatar(avatar: &str) -> String {
    const STYLES: [&str; 5] = ["bears", "cats", "dogs", "jonna-kids", "sprouts"];
    let ok = avatar.split_once(':').is_some_and(|(style, seed)| {
        STYLES.contains(&style)
            && (1..=24).contains(&seed.len())
            && seed.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    });
    if ok {
        avatar.to_string()
    } else {
        String::new()
    }
}

/// A video id is the BLAKE3 hash of the file as hex. Anything else never touches the disk.
fn is_video_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn parse_secret(s: &str) -> Option<Secret> {
    if s.len() != 32 {
        return None;
    }
    let mut out = [0u8; 16];
    for (i, o) in out.iter_mut().enumerate() {
        *o = u8::from_str_radix(s.get(i * 2..i * 2 + 2)?, 16).ok()?;
    }
    Some(out)
}

/// Writes control messages in order, plus a keep-alive ping. Ends after `Bye` or a
/// refusal, when the channel closes, or when the stream breaks.
fn spawn_writer(mut send: SendStream, mute: Arc<AtomicBool>) -> mpsc::UnboundedSender<Ctrl> {
    let (tx, mut rx) = mpsc::unbounded_channel::<Ctrl>();
    tokio::spawn(async move {
        loop {
            let msg = match tokio::time::timeout(PING_EVERY, rx.recv()).await {
                Ok(Some(m)) => m,
                Ok(None) => break,
                Err(_) => Ctrl::Ping,
            };
            if mute.load(Ordering::SeqCst) {
                continue;
            }
            let last = matches!(msg, Ctrl::Bye | Ctrl::Rejected { .. });
            let write = tokio::time::timeout(Duration::from_secs(10), write_json(&mut send, &msg)).await;
            if !matches!(write, Ok(Ok(()))) || last {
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

async fn read_frame(recv: &mut RecvStream, max: usize) -> Result<Vec<u8>> {
    let mut len = [0u8; 4];
    recv.read_exact(&mut len).await?;
    let n = u32::from_be_bytes(len) as usize;
    if n > max {
        bail!("frame too large");
    }
    let mut buf = vec![0u8; n];
    recv.read_exact(&mut buf).await?;
    Ok(buf)
}

async fn write_json<T: Serialize>(send: &mut SendStream, v: &T) -> Result<()> {
    write_frame(send, &serde_json::to_vec(v)?).await
}

async fn read_json<T: for<'de> Deserialize<'de>>(recv: &mut RecvStream, max: usize) -> Result<T> {
    Ok(serde_json::from_slice(&read_frame(recv, max).await?)?)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn video_ids_are_checked() {
        assert!(is_video_id(&"a".repeat(64)));
        assert!(!is_video_id("../../etc/passwd"));
        assert!(!is_video_id(&format!("{}/x", "a".repeat(62))));
        assert!(!is_video_id(""));
    }

    #[test]
    fn avatars_are_checked() {
        assert_eq!(clean_avatar("bears:abc-12_X"), "bears:abc-12_X");
        assert_eq!(clean_avatar("jonna-kids:k9"), "jonna-kids:k9");
        for bad in ["", "bears", "bears:", "lorelei:abc", "bears:a b", "bears:<svg>", "cats:aaaaaaaaaaaaaaaaaaaaaaaaa", "http://x:y"] {
            assert_eq!(clean_avatar(bad), "", "{bad:?}");
        }
    }

    #[test]
    fn names_are_cleaned() {
        assert_eq!(clean_name("  Meera\n\u{7}"), "Meera");
        assert_eq!(clean_name(""), "Someone");
        assert_eq!(clean_name(&"x".repeat(100)).len(), 32);
    }

    #[test]
    fn secrets_round_trip_as_hex() {
        let s = invite::new_secret();
        assert_eq!(parse_secret(&hex(&s)), Some(s));
        assert_eq!(parse_secret("zz"), None);
        assert_eq!(parse_secret(&"g".repeat(32)), None);
    }
}
