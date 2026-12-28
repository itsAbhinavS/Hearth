pub mod invite;
pub mod library;
pub mod media;
pub mod net;
pub mod partners;
pub mod profile;
pub mod stream;
pub mod update;

use std::{path::PathBuf, sync::Arc};

use library::{Library, MovieInfo};
use net::{JoinInfo, Net, PartnerStatus};
use profile::ProfileStore;
use serde_json::{json, Value};
use tauri::{Emitter, Manager};

/// Sends an event to the UI.
pub type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;

pub struct AppState {
    pub profile: ProfileStore,
    pub library: Arc<Library>,
    pub net: Arc<Net>,
    pub stream_port: u16,
    pub emit: Emit,
    pub updater: Arc<update::Updater>,
}

type State<'a> = tauri::State<'a, Arc<AppState>>;
type CmdResult<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    format!("{e:#}")
}

/// %APPDATA%/Hearth Standalone (apart from Hearth Server's %APPDATA%/Hearth), or HEARTH_DATA_DIR when set (lets two copies run on one PC).
fn data_dir(app: &tauri::App) -> PathBuf {
    if let Ok(dir) = std::env::var("HEARTH_DATA_DIR") {
        return PathBuf::from(dir);
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        return PathBuf::from(appdata).join("Hearth Standalone");
    }
    app.path().app_data_dir().expect("no app data dir")
}

#[tauri::command]
fn get_profile(state: State) -> profile::Profile {
    state.profile.profile()
}

/// Rename and/or pick an avatar. Anyone in the room sees it at once.
#[tauri::command]
async fn set_profile(state: State<'_>, name: String, avatar: String) -> CmdResult<()> {
    state.profile.set(&name, &avatar).map_err(err)?;
    state.net.set_name(state.profile.display_name());
    state.net.set_avatar(&state.profile.avatar());
    state.net.profile_changed().await;
    Ok(())
}

#[tauri::command]
fn stream_base(state: State) -> String {
    format!("http://127.0.0.1:{}", state.stream_port)
}

#[tauri::command]
fn library_list(state: State) -> Vec<MovieInfo> {
    state.library.list()
}

#[tauri::command]
async fn library_import(state: State<'_>, path: String, title: Option<String>) -> CmdResult<MovieInfo> {
    let emit = state.emit.clone();
    let src = PathBuf::from(&path);
    let title = title.map(|t| library::clean_title(&t)).filter(|t| !t.is_empty()).unwrap_or_else(|| library::title_from_file(&src));
    let shown = title.clone();
    let progress: library::ProgressFn = Arc::new(move |stage: &str, p: f64| {
        emit("import-progress", json!({ "path": path, "title": shown, "stage": stage, "progress": p }));
    });
    let info = state.library.import(src, &title, progress).await.map_err(err)?;
    state.net.library_changed().await;
    Ok(info)
}

/// Videos nobody has opened for 28 days are removed by themselves: shortly after
/// start (once the window is listening), then every hour. HEARTH_UNUSED_SECS sets a
/// shorter age for testing.
fn remove_unused_videos(net: Arc<Net>, emit: Emit) {
    let max_age = std::env::var("HEARTH_UNUSED_SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(library::UNUSED_DAYS * 86_400);
    let first = std::env::var("HEARTH_UNUSED_FIRST_SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(30);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(first)).await;
        loop {
            let removed = net.remove_unused(max_age).await;
            if !removed.is_empty() {
                emit("library-expired", json!({ "titles": removed, "days": max_age / 86_400 }));
            }
            tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
        }
    });
}

/// What the upload pop-up shows before a video is added: its name, size, length and
/// a poster frame (a JPEG data URL; empty when ffmpeg can't make one).
#[tauri::command]
async fn library_preview(path: String) -> CmdResult<serde_json::Value> {
    let src = PathBuf::from(&path);
    let size = std::fs::metadata(&src).map_err(|e| format!("Couldn't open that file: {e}"))?.len();
    let duration = media::duration(&src).await.map_err(|_| "That file doesn't look like a video Hearth can read.".to_string())?;
    let tmp = std::env::temp_dir().join(format!("hearth-preview-{}.jpg", rand::random::<u32>()));
    let poster = match media::thumbnail(&src, &tmp, duration).await {
        Ok(()) => std::fs::read(&tmp).map(|b| format!("data:image/jpeg;base64,{}", data_encoding::BASE64.encode(&b))).unwrap_or_default(),
        Err(_) => String::new(),
    };
    let _ = std::fs::remove_file(&tmp);
    Ok(json!({ "title": library::title_from_file(&src), "size": size, "duration": duration, "poster": poster }))
}

#[tauri::command]
async fn library_delete(state: State<'_>, id: String) -> CmdResult<()> {
    state.net.delete_video(&id).await.map_err(err)
}

#[tauri::command]
fn ffmpeg_status() -> bool {
    media::ffmpeg_available()
}

#[tauri::command]
async fn ffmpeg_install() -> CmdResult<()> {
    media::install_ffmpeg().await.map_err(err)
}

#[tauri::command]
async fn host_start(state: State<'_>) -> CmdResult<String> {
    let invite = state.net.host(state.profile.display_name()).await.map_err(err)?;
    // Dev only: lets a script hand the invite to other copies on the same PC.
    #[cfg(debug_assertions)]
    if std::env::var_os("HEARTH_PRINT_INVITE").is_some() {
        println!("HEARTH_INVITE {invite}");
    }
    Ok(invite)
}

#[tauri::command]
fn host_answer(state: State, id: u64, accept: bool, remember: bool) {
    state.net.answer_join(id, accept, remember);
}

#[tauri::command]
async fn join_session(state: State<'_>, invite: String) -> CmdResult<JoinInfo> {
    state.net.join(&invite, state.profile.display_name()).await.map_err(err)
}

#[tauri::command]
async fn join_partner(state: State<'_>, id: String) -> CmdResult<JoinInfo> {
    state.net.join_partner(&id, state.profile.display_name()).await.map_err(err)
}

/// Remembered people, checked live (online / hosting). Takes up to ~8 s when one is offline.
#[tauri::command]
async fn partners_status(state: State<'_>) -> CmdResult<Vec<PartnerStatus>> {
    Ok(state.net.partners_status().await)
}

/// Remembered people as last seen, without touching the network.
#[tauri::command]
fn partners_list(state: State) -> Vec<partners::Partner> {
    state.net.partners()
}

#[tauri::command]
fn partner_forget(state: State, id: String) {
    state.net.forget_partner(&id);
}

#[tauri::command]
async fn leave_session(state: State<'_>) -> CmdResult<()> {
    state.net.leave().await;
    Ok(())
}

#[tauri::command]
async fn room_members(state: State<'_>) -> CmdResult<Value> {
    Ok(serde_json::json!({ "members": state.net.room_members().await, "you": state.net.id().to_string(), "max": net::MAX_PEOPLE }))
}

#[tauri::command]
async fn remote_library(state: State<'_>) -> CmdResult<Vec<MovieInfo>> {
    Ok(state.net.remote_library().await)
}

#[tauri::command]
async fn download_start(state: State<'_>, id: String) -> CmdResult<()> {
    state.net.ensure_download(&id).await.map_err(err)
}

/// How much of the video is ready ahead of `position` (seconds) and overall progress.
#[tauri::command]
fn buffer_status(state: State, id: String, position: f64) -> Value {
    match state.library.downloaded_ahead(&id, position) {
        Some((ahead, progress)) => json!({ "ahead": if ahead.is_finite() { ahead } else { 1e9 }, "progress": progress }),
        None => json!({ "ahead": 0.0, "progress": 0.0 }),
    }
}

#[tauri::command]
async fn voice_send(state: State<'_>, frame: Vec<u8>) -> CmdResult<()> {
    state.net.send_voice(frame).await;
    Ok(())
}

#[tauri::command]
fn update_status(state: State) -> update::Status {
    state.updater.status()
}

#[tauri::command]
fn update_check(state: State) {
    state.updater.wake();
}

/// The update checker, fully automatic: it never holds up opening Hearth, checks a
/// minute after launch and then every 30 minutes, downloads a new version by itself
/// and installs it once nobody is in a room. Debug builds only check when
/// HEARTH_UPDATE_URL points at a test server (HEARTH_UPDATE_KEY = its public key;
/// HEARTH_UPDATE_FIRST_SECS shortens the first wait).
fn start_updater(app: &tauri::App, dir: &std::path::Path, emit: Emit, net: Arc<Net>) -> anyhow::Result<Arc<update::Updater>> {
    let handle = app.handle().clone();
    let install: update::Install = Arc::new(move |exe: &std::path::Path| {
        #[cfg(debug_assertions)]
        if std::env::var_os("HEARTH_UPDATE_DRY_RUN").is_some() {
            tracing::info!("dry run: would install {}", exe.display());
            return Ok(());
        }
        // Passive: a progress window only, and Hearth starts again when it's done.
        std::process::Command::new(exe).args(["/P", "/R"]).spawn()?;
        let handle = handle.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(700)).await;
            handle.exit(0);
        });
        Ok(())
    });
    let current = app.package_info().version.clone();
    #[allow(unused_mut)]
    let mut cfg = update::Config::new(current, dir.join("updates"), install);
    cfg.auto = true;
    cfg.first_check = std::time::Duration::from_secs(60);
    cfg.recheck = std::time::Duration::from_secs(30 * 60);
    cfg.busy = Arc::new(move || net.in_room());
    #[cfg(debug_assertions)]
    let enabled = match std::env::var("HEARTH_UPDATE_URL") {
        Ok(url) => {
            cfg.manifest_url = url;
            if let Ok(key) = std::env::var("HEARTH_UPDATE_KEY") {
                cfg.public_key = update::parse_key(&key)?;
            }
            if let Some(secs) = std::env::var("HEARTH_UPDATE_RETRY_SECS").ok().and_then(|s| s.parse().ok()) {
                cfg.retry_offline = std::time::Duration::from_secs(secs);
            }
            if let Some(secs) = std::env::var("HEARTH_UPDATE_FIRST_SECS").ok().and_then(|s| s.parse().ok()) {
                cfg.first_check = std::time::Duration::from_secs(secs);
            }
            true
        }
        Err(_) => false,
    };
    #[cfg(not(debug_assertions))]
    let enabled = true;
    let updater = update::Updater::new(cfg, emit)?;
    if enabled {
        tauri::async_runtime::spawn(updater.clone().run());
    } else {
        tauri::async_runtime::block_on(updater.check_disabled());
    }
    Ok(updater)
}

#[tauri::command]
async fn send_sync(state: State<'_>, data: Value) -> CmdResult<()> {
    state.net.send_sync(data).await.map_err(err)
}

pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "hearth_lib=info".into()),
        )
        .init();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            #[cfg(windows)]
            allow_microphone(app);
            let dir = data_dir(app);
            std::fs::create_dir_all(&dir)?;
            let handle = app.handle().clone();
            let emit: Emit = Arc::new(move |event, payload| {
                let _ = handle.emit(event, payload);
            });
            let library = Library::open(&dir)?;
            let (net, stream_port) = tauri::async_runtime::block_on(async {
                let net = Net::new(library.clone(), emit.clone(), &dir).await?;
                let port = stream::start(library.clone(), net.clone()).await?;
                anyhow::Ok((net, port))
            })?;
            let profile = ProfileStore::open(&dir);
            net.set_name(profile.display_name());
            net.set_avatar(&profile.avatar());
            let updater = start_updater(app, &dir, emit.clone(), net.clone())?;
            remove_unused_videos(net.clone(), emit.clone());
            app.manage(Arc::new(AppState {
                profile,
                library,
                net,
                stream_port,
                emit,
                updater,
            }));
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let state = window.state::<Arc<AppState>>().inner().clone();
                tauri::async_runtime::block_on(state.net.shutdown());
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_profile,
            set_profile,
            stream_base,
            library_list,
            library_import,
            library_preview,
            library_delete,
            ffmpeg_status,
            ffmpeg_install,
            host_start,
            host_answer,
            join_session,
            join_partner,
            partners_status,
            partners_list,
            partner_forget,
            leave_session,
            remote_library,
            room_members,
            download_start,
            buffer_status,
            send_sync,
            voice_send,
            update_status,
            update_check,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Hearth");
}

/// Voice chat needs the mic, and Hearth's window only ever shows Hearth's own pages.
/// Without this, WebView2 asks with its own small prompt, which can open off-screen
/// or behind the full-screen player: the mic then never starts and nobody hears you.
/// Windows' own privacy switch for the microphone still applies.
#[cfg(windows)]
fn allow_microphone(app: &tauri::App) {
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
        },
        PermissionRequestedEventHandler,
    };
    let Some(window) = app.get_webview_window("main") else { return };
    let result = window.with_webview(|webview| unsafe {
        let Ok(core) = webview.controller().CoreWebView2() else { return };
        let handler = PermissionRequestedEventHandler::create(Box::new(|_, args| {
            if let Some(args) = args {
                let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                args.PermissionKind(&mut kind)?;
                if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE {
                    args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                }
            }
            Ok::<(), windows_core::Error>(())
        }));
        let mut token = 0i64;
        if let Err(e) = core.add_PermissionRequested(&handler, &mut token) {
            tracing::warn!("couldn't set up the microphone permission: {e}");
        }
    });
    if let Err(e) = result {
        tracing::warn!("couldn't reach the webview for the microphone permission: {e}");
    }
}
