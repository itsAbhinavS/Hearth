pub mod cache;
pub mod invite;
pub mod library;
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
/// On Android: the app's own private folder.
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

/// Add one of your videos where it is: nothing is copied. `duration` and `poster`
/// (a JPEG as base64) come from the add-a-video pop-up, which played the file once.
#[tauri::command]
async fn library_import(state: State<'_>, path: String, title: Option<String>, duration: f64, poster: Option<String>) -> CmdResult<MovieInfo> {
    let poster = poster.and_then(|p| data_encoding::BASE64.decode(p.trim_start_matches("data:image/jpeg;base64,").as_bytes()).ok()).unwrap_or_default();
    let info = state.library.add(&PathBuf::from(&path), title.as_deref().unwrap_or(""), duration, &poster).map_err(err)?;
    state.net.library_changed().await;
    Ok(info)
}

/// The add-a-video pop-up's first look at a file: its name, size, and a local address
/// the window plays it from to read its length and a poster frame.
#[tauri::command]
fn library_preview(state: State, path: String) -> CmdResult<serde_json::Value> {
    let (token, title, size) = state.library.preview(&PathBuf::from(&path)).map_err(err)?;
    Ok(json!({ "title": title, "size": size, "url": format!("http://127.0.0.1:{}/preview/{token}", state.stream_port) }))
}

/// Forget one of your videos. The file itself stays where it is.
#[tauri::command]
async fn library_delete(state: State<'_>, id: String) -> CmdResult<()> {
    state.net.delete_video(&id).await.map_err(err)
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

/// Every video in the room (everyone's), as the screen shows them.
#[tauri::command]
async fn room_videos(state: State<'_>) -> CmdResult<Vec<MovieInfo>> {
    Ok(state.net.room_videos().await)
}

/// Seconds of the video ready to play from `position` without waiting.
#[tauri::command]
async fn buffer_status(state: State<'_>, id: String, position: f64) -> CmdResult<Value> {
    let ahead = state.net.ready_ahead(&id, position).await;
    Ok(json!({ "ahead": if ahead.is_finite() { ahead } else { 1e9 } }))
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
    #[cfg(all(not(debug_assertions), not(target_os = "android")))]
    let enabled = true;
    // The Android app is installed from an APK by hand and can't install a Windows
    // update: it never checks.
    #[cfg(target_os = "android")]
    let enabled = false;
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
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
            host_start,
            host_answer,
            join_session,
            join_partner,
            partners_status,
            partners_list,
            partner_forget,
            leave_session,
            room_videos,
            room_members,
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
