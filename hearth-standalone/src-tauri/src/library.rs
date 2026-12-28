//! Your videos. Nothing is copied or converted: Hearth remembers where each file is
//! and reads straight from it, for your own player and for everyone in the room.
//!
//!   <data>/videos.json        the list: id, name, the file's path, size, length, when added
//!   <data>/posters/<id>.jpg   a small poster frame (made by the window when the video is added)
//!
//! Removing a video from Hearth only forgets it: the file itself is never touched.
//! A file that was moved, deleted or changed since it was added shows as missing
//! (its size no longer matches) and can't be played until it's added again.

use std::{
    collections::HashMap,
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

/// Videos travel in pieces of this size.
pub const CHUNK_SIZE: u64 = 1 << 20;

/// Posters larger than this are not kept.
const MAX_POSTER: usize = 512 << 10;

pub fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// One of your videos, as saved in videos.json.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct Saved {
    id: String,
    title: String,
    path: PathBuf,
    size: u64,
    duration: f64,
    added_at: u64,
}

impl Saved {
    /// The file is still where it was, with the same size.
    fn available(&self) -> bool {
        fs::metadata(&self.path).is_ok_and(|m| m.is_file() && m.len() == self.size)
    }
}

/// What the room knows about a video: anyone's, with who has it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MovieSummary {
    pub id: String,
    pub title: String,
    pub size: u64,
    pub duration: f64,
    /// What the player is told the file is (video/mp4, video/webm…).
    #[serde(default)]
    pub mime: String,
    /// The device whose computer has the file. Filled in by the host.
    #[serde(default)]
    pub owner: String,
    #[serde(default)]
    pub owner_name: String,
}

/// What the UI shows on a card.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MovieInfo {
    pub id: String,
    pub title: String,
    pub size: u64,
    pub duration: f64,
    /// "ready", or "missing" when your file was moved or changed.
    pub status: &'static str,
    pub has_thumb: bool,
    /// On this computer (yours) rather than someone else's in the room.
    pub mine: bool,
    /// Whose it is, for someone else's video.
    pub owner_name: String,
    /// Where the file is, for your own.
    pub path: String,
}

pub struct Library {
    root: PathBuf,
    posters: PathBuf,
    videos: Mutex<Vec<Saved>>,
    /// Files the add-a-video pop-up is looking at, by a one-off token, so the window
    /// can read their length and a poster before anything is added.
    previews: Mutex<HashMap<String, PathBuf>>,
}

impl Library {
    pub fn open(data_dir: &Path) -> Result<Arc<Self>> {
        let posters = data_dir.join("posters");
        fs::create_dir_all(&posters)?;
        let videos = match fs::read(data_dir.join("videos.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
                tracing::warn!("videos.json unreadable, starting empty: {e}");
                vec![]
            }),
            Err(_) => vec![],
        };
        Ok(Arc::new(Self { root: data_dir.to_path_buf(), posters, videos: Mutex::new(videos), previews: Mutex::new(HashMap::new()) }))
    }

    fn save(&self, videos: &[Saved]) -> Result<()> {
        let tmp = self.root.join("videos.json.tmp");
        fs::write(&tmp, serde_json::to_vec_pretty(videos)?)?;
        fs::rename(&tmp, self.root.join("videos.json")).context("saving the video list")?;
        Ok(())
    }

    fn find(&self, id: &str) -> Option<Saved> {
        self.videos.lock().unwrap().iter().find(|v| v.id == id).cloned()
    }

    pub fn poster_path(&self, id: &str) -> PathBuf {
        self.posters.join(format!("{id}.jpg"))
    }

    fn info_of(&self, v: &Saved) -> MovieInfo {
        MovieInfo {
            id: v.id.clone(),
            title: v.title.clone(),
            size: v.size,
            duration: v.duration,
            status: if v.available() { "ready" } else { "missing" },
            has_thumb: self.poster_path(&v.id).exists(),
            mine: true,
            owner_name: String::new(),
            path: v.path.to_string_lossy().into_owned(),
        }
    }

    /// Your videos, newest first.
    pub fn list(&self) -> Vec<MovieInfo> {
        let videos = self.videos.lock().unwrap().clone();
        let mut out: Vec<_> = videos.iter().map(|v| (v.added_at, self.info_of(v))).collect();
        out.sort_by(|a, b| b.0.cmp(&a.0));
        out.into_iter().map(|(_, i)| i).collect()
    }

    pub fn info(&self, id: &str) -> Option<MovieInfo> {
        self.find(id).map(|v| self.info_of(&v))
    }

    pub fn has(&self, id: &str) -> bool {
        self.videos.lock().unwrap().iter().any(|v| v.id == id)
    }

    /// Your videos whose files are where they should be: what the room can watch.
    pub fn shareable(&self) -> Vec<MovieSummary> {
        let mut videos = self.videos.lock().unwrap().clone();
        videos.sort_by(|a, b| b.added_at.cmp(&a.added_at));
        videos.iter().filter(|v| v.available()).map(summary).collect()
    }

    pub fn summary(&self, id: &str) -> Option<MovieSummary> {
        self.find(id).map(|v| summary(&v))
    }

    /// Add a video where it is. `duration` and `poster` (JPEG) come from the window,
    /// which has already played the file once to check it works. Adding the same file
    /// again just renames it.
    pub fn add(&self, path: &Path, title: &str, duration: f64, poster: &[u8]) -> Result<MovieInfo> {
        let meta = fs::metadata(path).with_context(|| format!("Couldn't open {}", path.display()))?;
        if !meta.is_file() || meta.len() == 0 {
            bail!("That isn't a video file.");
        }
        let title = match clean_title(title) {
            t if !t.is_empty() => t,
            _ => title_from_file(path),
        };
        let duration = if duration.is_finite() && duration > 0.0 { duration } else { 0.0 };
        let mut videos = self.videos.lock().unwrap();
        let id = match videos.iter_mut().find(|v| same_file(&v.path, path)) {
            Some(v) => {
                v.title = title;
                v.size = meta.len();
                if duration > 0.0 {
                    v.duration = duration;
                }
                v.id.clone()
            }
            None => {
                let id = hex(&rand::random::<[u8; 32]>());
                videos.push(Saved { id: id.clone(), title, path: path.to_path_buf(), size: meta.len(), duration, added_at: now_secs() });
                id
            }
        };
        self.save(&videos)?;
        drop(videos);
        if !poster.is_empty() && poster.len() <= MAX_POSTER {
            if let Err(e) = fs::write(self.poster_path(&id), poster) {
                tracing::warn!("{id}: couldn't keep the poster: {e}");
            }
        }
        self.info(&id).context("just added")
    }

    /// Forget a video. The file stays exactly where it is. False when it wasn't here.
    pub fn remove(&self, id: &str) -> Result<bool> {
        let mut videos = self.videos.lock().unwrap();
        let before = videos.len();
        videos.retain(|v| v.id != id);
        if videos.len() == before {
            return Ok(false);
        }
        self.save(&videos)?;
        drop(videos);
        let _ = fs::remove_file(self.poster_path(id));
        Ok(true)
    }

    /// Bytes straight from your file. Refused when the file moved or changed, so
    /// nobody is sent the wrong video.
    pub fn read_range(&self, id: &str, offset: u64, len: u64) -> Result<Vec<u8>> {
        let v = self.find(id).context("unknown video")?;
        let mut f = File::open(&v.path).with_context(|| format!("{} isn't where it was ({})", v.title, v.path.display()))?;
        if f.metadata()?.len() != v.size {
            bail!("{} changed since it was added. Add it again.", v.title);
        }
        if offset + len > v.size {
            bail!("past the end of the video");
        }
        f.seek(SeekFrom::Start(offset))?;
        let mut buf = vec![0u8; len as usize];
        f.read_exact(&mut buf)?;
        Ok(buf)
    }

    pub fn read_chunk(&self, id: &str, index: u32) -> Result<Vec<u8>> {
        let v = self.find(id).context("unknown video")?;
        let start = index as u64 * CHUNK_SIZE;
        if start >= v.size {
            bail!("chunk out of range");
        }
        self.read_range(id, start, (v.size - start).min(CHUNK_SIZE))
    }

    /// The add-a-video pop-up wants to look at a file: a token the stream server
    /// serves it under, its name and its size.
    pub fn preview(&self, path: &Path) -> Result<(String, String, u64)> {
        let meta = fs::metadata(path).map_err(|e| anyhow::anyhow!("Couldn't open that file: {e}"))?;
        if !meta.is_file() || meta.len() == 0 {
            bail!("That isn't a video file.");
        }
        let token = hex(&rand::random::<[u8; 16]>());
        let mut previews = self.previews.lock().unwrap();
        // Only the last few pop-ups matter.
        if previews.len() >= 8 {
            previews.clear();
        }
        previews.insert(token.clone(), path.to_path_buf());
        Ok((token, title_from_file(path), meta.len()))
    }

    pub fn preview_path(&self, token: &str) -> Option<PathBuf> {
        self.previews.lock().unwrap().get(token).cloned()
    }
}

fn summary(v: &Saved) -> MovieSummary {
    MovieSummary {
        id: v.id.clone(),
        title: v.title.clone(),
        size: v.size,
        duration: v.duration,
        mime: mime_of(&v.path).into(),
        owner: String::new(),
        owner_name: String::new(),
    }
}

fn same_file(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

/// What the player is told a file is, from its extension.
pub fn mime_of(path: &Path) -> &'static str {
    match path.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).as_deref() {
        Some("webm") => "video/webm",
        Some("mkv") => "video/x-matroska",
        Some("ogv") => "video/ogg",
        Some("mov") => "video/quicktime",
        _ => "video/mp4",
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// A video's name as a person would write it: "my_holiday.2024" → "my holiday 2024".
pub fn title_from_file(src: &Path) -> String {
    let t = src.file_stem().map(|s| clean_title(&s.to_string_lossy().replace(['.', '_'], " "))).unwrap_or_default();
    if t.is_empty() {
        "Untitled".into()
    } else {
        t
    }
}

/// One line, no control characters, at most 120 characters.
pub fn clean_title(title: &str) -> String {
    let one_line: String = title.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let words: Vec<&str> = one_line.split_whitespace().collect();
    words.join(" ").chars().take(120).collect::<String>().trim().to_string()
}
