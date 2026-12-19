pub mod library;
pub mod media;
pub mod profile;

use std::{path::PathBuf, sync::Arc};

use library::{Library, MovieInfo};
use profile::ProfileStore;
use serde_json::json;
use tauri::{Emitter, Manager};

/// Sends an event to the UI.
pub type Emit = Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>;

pub struct AppState {
    pub profile: ProfileStore,
    pub library: Arc<Library>,
    pub emit: Emit,
}

type CmdResult<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    format!("{e:#}")
}

/// %APPDATA%/Hearth, or HEARTH_DATA_DIR when set (lets two copies run on one PC).
fn data_dir(app: &tauri::App) -> PathBuf {
    if let Ok(dir) = std::env::var("HEARTH_DATA_DIR") {
        return PathBuf::from(dir);
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        return PathBuf::from(appdata).join("Hearth");
    }
    app.path().app_data_dir().expect("no app data dir")
}

#[tauri::command]
fn get_profile(state: tauri::State<Arc<AppState>>) -> Option<String> {
    state.profile.name()
}

#[tauri::command]
fn set_profile(state: tauri::State<Arc<AppState>>, name: String) -> CmdResult<()> {
    state.profile.set_name(&name).map_err(err)
}

#[tauri::command]
fn library_list(state: tauri::State<Arc<AppState>>) -> Vec<MovieInfo> {
    state.library.list()
}

#[tauri::command]
async fn library_import(state: tauri::State<'_, Arc<AppState>>, path: String) -> CmdResult<MovieInfo> {
    let emit = state.emit.clone();
    let src = PathBuf::from(&path);
    let title = src.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let progress: library::ProgressFn = Arc::new(move |stage: &str, p: f64| {
        emit("import-progress", json!({ "path": path, "title": title, "stage": stage, "progress": p }));
    });
    state.library.import(src, progress).await.map_err(err)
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
            let dir = data_dir(app);
            std::fs::create_dir_all(&dir)?;
            let handle = app.handle().clone();
            let emit: Emit = Arc::new(move |event, payload| {
                let _ = handle.emit(event, payload);
            });
            let state = Arc::new(AppState {
                profile: ProfileStore::open(&dir),
                library: Library::open(&dir)?,
                emit,
            });
            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![get_profile, set_profile, library_list, library_import])
        .run(tauri::generate_context!())
        .expect("error while running Hearth");
}
