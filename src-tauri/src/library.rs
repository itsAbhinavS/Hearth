//! The video library.
//!
//! Every video lives in its own folder under `<data>/library/<id>/`:
//!   movie.mp4      the streaming-ready copy (the user's original is never touched)
//!   manifest.json  id, title, size, duration and the BLAKE3 hash of every 1 MiB chunk
//!   thumb.jpg      poster frame
//!   have.bin       only while partly downloaded: one byte per chunk (1 = have it)
//!   opened         when it was last opened (unix seconds): a video nobody opens for
//!                  UNUSED_DAYS is deleted by itself (Net::remove_unused)
//!
//! The video ID is the BLAKE3 hash of movie.mp4, so the same file has the same ID
//! on every machine. That is how someone who already downloaded a video skips it.

use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use crate::media;

pub const CHUNK_SIZE: u64 = 1 << 20;

/// A video that isn't opened for this many days is removed from the computer.
pub const UNUSED_DAYS: u64 = 28;

/// "opened" is only rewritten when it's this much out of date, not on every read.
const OPENED_GRANULARITY_SECS: u64 = 3600;

pub fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub id: String,
    pub title: String,
    pub size: u64,
    pub chunk_size: u64,
    pub duration: f64,
    pub chunks: Vec<String>,
    pub added_at: u64,
}

impl Manifest {
    pub fn chunk_count(&self) -> u32 {
        self.size.div_ceil(self.chunk_size) as u32
    }

    pub fn chunk_len(&self, index: u32) -> u64 {
        let start = index as u64 * self.chunk_size;
        (self.size - start).min(self.chunk_size)
    }

    /// Sanity check for manifests that came from the network.
    pub fn validate(&self) -> Result<()> {
        if self.chunk_size != CHUNK_SIZE {
            bail!("unexpected chunk size");
        }
        if self.size == 0 || self.chunks.len() as u32 != self.chunk_count() {
            bail!("manifest chunk list doesn't match the file size");
        }
        if blake3::Hash::from_hex(&self.id).is_err() {
            bail!("bad video id");
        }
        Ok(())
    }

    pub fn summary(&self) -> MovieSummary {
        MovieSummary {
            id: self.id.clone(),
            title: self.title.clone(),
            size: self.size,
            duration: self.duration,
        }
    }
}

/// What the host shares about a video before anyone downloads it.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MovieSummary {
    pub id: String,
    pub title: String,
    pub size: u64,
    pub duration: f64,
}

/// What the UI shows on a card.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MovieInfo {
    pub id: String,
    pub title: String,
    pub size: u64,
    pub duration: f64,
    /// "ready", "partial" or "missing"
    pub status: &'static str,
    pub progress: f64,
    pub has_thumb: bool,
}

struct Entry {
    manifest: Manifest,
    have: Vec<bool>,
    have_count: u32,
    has_thumb: bool,
    /// When it was last opened (unix seconds).
    opened: u64,
}

impl Entry {
    fn complete(&self) -> bool {
        self.have_count == self.manifest.chunk_count()
    }

    fn info(&self) -> MovieInfo {
        let total = self.manifest.chunk_count().max(1);
        MovieInfo {
            id: self.manifest.id.clone(),
            title: self.manifest.title.clone(),
            size: self.manifest.size,
            duration: self.manifest.duration,
            status: if self.complete() { "ready" } else { "partial" },
            progress: self.have_count as f64 / total as f64,
            has_thumb: self.has_thumb,
        }
    }
}

pub struct Library {
    root: PathBuf,
    entries: Mutex<HashMap<String, Entry>>,
    /// Bumped every time a chunk lands, so waiting readers can re-check.
    tick: watch::Sender<u64>,
}

pub type ProgressFn = Arc<dyn Fn(&str, f64) + Send + Sync>;

impl Library {
    pub fn open(data_dir: &Path) -> Result<Arc<Self>> {
        let root = data_dir.join("library");
        fs::create_dir_all(&root)?;
        let mut entries = HashMap::new();
        for dir in fs::read_dir(&root)?.flatten() {
            let path = dir.path();
            let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            // Deleted videos Windows wouldn't let go of last time, and imports cut short.
            if name.starts_with(".trash-") || name.starts_with(".import-") {
                let _ = fs::remove_dir_all(&path);
                continue;
            }
            if !path.is_dir() || name.starts_with('.') {
                continue;
            }
            match load_entry(&path) {
                Ok(e) => {
                    entries.insert(e.manifest.id.clone(), e);
                }
                Err(err) => tracing::warn!("skipping {}: {err:#}", path.display()),
            }
        }
        let (tick, _) = watch::channel(0);
        Ok(Arc::new(Self {
            root,
            entries: Mutex::new(entries),
            tick,
        }))
    }

    fn dir(&self, id: &str) -> PathBuf {
        self.root.join(id)
    }

    /// Someone opened this video (played it here, or a friend in the room is watching
    /// it from this copy). Keeps it from being removed as unused.
    pub fn touch(&self, id: &str) {
        let now = now_secs();
        let mut entries = self.entries.lock().unwrap();
        let Some(e) = entries.get_mut(id) else { return };
        if now.saturating_sub(e.opened) < OPENED_GRANULARITY_SECS {
            return;
        }
        e.opened = now;
        drop(entries);
        if let Err(err) = fs::write(self.dir(id).join("opened"), now.to_string()) {
            tracing::warn!("{id}: couldn't save when it was opened: {err}");
        }
    }

    /// Videos last opened before `cutoff` (unix seconds): id and title.
    pub fn unused_since(&self, cutoff: u64) -> Vec<(String, String)> {
        let entries = self.entries.lock().unwrap();
        let mut out: Vec<_> = entries.values().filter(|e| e.opened < cutoff).map(|e| (e.manifest.id.clone(), e.manifest.title.clone())).collect();
        out.sort();
        out
    }

    pub fn movie_path(&self, id: &str) -> PathBuf {
        self.dir(id).join("movie.mp4")
    }

    pub fn thumb_path(&self, id: &str) -> PathBuf {
        self.dir(id).join("thumb.jpg")
    }

    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.tick.subscribe()
    }

    pub fn list(&self) -> Vec<MovieInfo> {
        let entries = self.entries.lock().unwrap();
        let mut out: Vec<_> = entries.values().map(|e| (e.manifest.added_at, e.info())).collect();
        out.sort_by(|a, b| b.0.cmp(&a.0));
        out.into_iter().map(|(_, i)| i).collect()
    }

    pub fn info(&self, id: &str) -> Option<MovieInfo> {
        self.entries.lock().unwrap().get(id).map(|e| e.info())
    }

    /// Complete videos only: that's what a host offers to the guest.
    pub fn shareable(&self) -> Vec<MovieSummary> {
        let entries = self.entries.lock().unwrap();
        let mut out: Vec<_> = entries
            .values()
            .filter(|e| e.complete())
            .map(|e| (e.manifest.added_at, e.manifest.summary()))
            .collect();
        out.sort_by(|a, b| b.0.cmp(&a.0));
        out.into_iter().map(|(_, s)| s).collect()
    }

    pub fn manifest(&self, id: &str) -> Option<Manifest> {
        self.entries.lock().unwrap().get(id).map(|e| e.manifest.clone())
    }

    pub fn has(&self, id: &str) -> bool {
        self.entries.lock().unwrap().contains_key(id)
    }

    pub fn is_complete(&self, id: &str) -> bool {
        self.entries.lock().unwrap().get(id).is_some_and(|e| e.complete())
    }

    pub fn has_chunk(&self, id: &str, index: u32) -> bool {
        self.entries
            .lock()
            .unwrap()
            .get(id)
            .is_some_and(|e| e.have.get(index as usize).copied().unwrap_or(false))
    }

    /// Seconds of video that are downloaded without gaps from `position` onwards.
    pub fn downloaded_ahead(&self, id: &str, position: f64) -> Option<(f64, f64)> {
        let entries = self.entries.lock().unwrap();
        let e = entries.get(id)?;
        let m = &e.manifest;
        let progress = e.have_count as f64 / m.chunk_count().max(1) as f64;
        if e.complete() || m.duration <= 0.0 {
            return Some((f64::INFINITY, progress));
        }
        let bytes_per_sec = m.size as f64 / m.duration;
        let start_byte = (position.max(0.0) * bytes_per_sec) as u64;
        let first = (start_byte / m.chunk_size) as usize;
        let mut end_byte = start_byte;
        for i in first..e.have.len() {
            if !e.have[i] {
                break;
            }
            end_byte = (i as u64 + 1) * m.chunk_size;
        }
        let ahead = end_byte.saturating_sub(start_byte) as f64 / bytes_per_sec;
        Some((ahead, progress))
    }

    /// Next run of chunks to download: first missing chunk at or after `from`,
    /// wrapping round to the start, skipping chunks already being fetched.
    pub fn next_missing(&self, id: &str, from: u32, busy: &HashSet<u32>, max: u32) -> Option<(u32, u32)> {
        let entries = self.entries.lock().unwrap();
        let e = entries.get(id)?;
        let n = e.have.len() as u32;
        let wanted = |i: u32| !e.have[i as usize] && !busy.contains(&i);
        let start = (from.min(n.saturating_sub(1))..n).chain(0..from.min(n)).find(|&i| wanted(i))?;
        let mut count = 1;
        while count < max && start + count < n && wanted(start + count) {
            count += 1;
        }
        Some((start, count))
    }

    /// Start a partial copy of a video that will be downloaded from the host.
    pub fn create_partial(&self, manifest: Manifest) -> Result<()> {
        manifest.validate()?;
        if self.has(&manifest.id) {
            return Ok(());
        }
        let dir = self.dir(&manifest.id);
        fs::create_dir_all(&dir)?;
        let file = File::create(dir.join("movie.mp4"))?;
        file.set_len(manifest.size)?;
        let n = manifest.chunk_count() as usize;
        fs::write(dir.join("have.bin"), vec![0u8; n])?;
        fs::write(dir.join("manifest.json"), serde_json::to_vec_pretty(&manifest)?)?;
        let opened = now_secs();
        fs::write(dir.join("opened"), opened.to_string())?;
        self.entries.lock().unwrap().insert(
            manifest.id.clone(),
            Entry {
                manifest,
                have: vec![false; n],
                have_count: 0,
                has_thumb: false,
                opened,
            },
        );
        Ok(())
    }

    pub fn save_thumb(&self, id: &str, bytes: &[u8]) -> Result<()> {
        if bytes.is_empty() {
            return Ok(());
        }
        fs::write(self.thumb_path(id), bytes)?;
        if let Some(e) = self.entries.lock().unwrap().get_mut(id) {
            e.has_thumb = true;
        }
        Ok(())
    }

    /// Verify and store one downloaded chunk. Returns true when the video became complete.
    pub fn write_chunk(&self, id: &str, index: u32, data: &[u8]) -> Result<bool> {
        let (expected, offset, len) = {
            let entries = self.entries.lock().unwrap();
            let e = entries.get(id).context("unknown video")?;
            if e.have.get(index as usize).copied().unwrap_or(true) {
                return Ok(false);
            }
            (
                e.manifest.chunks[index as usize].clone(),
                index as u64 * e.manifest.chunk_size,
                e.manifest.chunk_len(index),
            )
        };
        if data.len() as u64 != len || blake3::hash(data).to_hex().as_str() != expected {
            bail!("chunk {index} failed verification");
        }
        let mut f = OpenOptions::new().write(true).open(self.movie_path(id))?;
        f.seek(SeekFrom::Start(offset))?;
        f.write_all(data)?;

        let (complete, have_bytes) = {
            let mut entries = self.entries.lock().unwrap();
            let e = entries.get_mut(id).context("unknown video")?;
            if !e.have[index as usize] {
                e.have[index as usize] = true;
                e.have_count += 1;
            }
            (e.complete(), e.have.iter().map(|&h| h as u8).collect::<Vec<_>>())
        };
        if complete {
            f.sync_all()?;
            let _ = fs::remove_file(self.dir(id).join("have.bin"));
        } else {
            fs::write(self.dir(id).join("have.bin"), have_bytes)?;
        }
        self.tick.send_modify(|v| *v += 1);
        Ok(complete)
    }

    pub fn read_chunk(&self, id: &str, index: u32) -> Result<Vec<u8>> {
        let m = self.manifest(id).context("unknown video")?;
        if index >= m.chunk_count() {
            bail!("chunk out of range");
        }
        self.read_range(id, index as u64 * m.chunk_size, m.chunk_len(index))
    }

    pub fn read_range(&self, id: &str, offset: u64, len: u64) -> Result<Vec<u8>> {
        let mut f = File::open(self.movie_path(id))?;
        f.seek(SeekFrom::Start(offset))?;
        let mut buf = vec![0u8; len as usize];
        f.read_exact(&mut buf)?;
        Ok(buf)
    }

    /// Remove a video (complete or partly downloaded) from this computer.
    /// Returns false when it wasn't here.
    pub fn delete(&self, id: &str) -> Result<bool> {
        if self.entries.lock().unwrap().remove(id).is_none() {
            return Ok(false);
        }
        let dir = self.dir(id);
        // Move it out of the way first, so it's gone from the library at once even if
        // Windows still has the file open (the player, an upload to a guest).
        let trash = self.root.join(format!(".trash-{}", rand::random::<u32>()));
        let target = if fs::rename(&dir, &trash).is_ok() { trash } else { dir };
        if let Err(e) = fs::remove_dir_all(&target) {
            tracing::warn!("{id}: couldn't delete everything yet ({e}); cleaned up on the next start");
        }
        self.tick.send_modify(|v| *v += 1);
        Ok(true)
    }

    /// Copy a video into the library, converting it to a streaming-friendly MP4.
    /// `title` is the name the person gave it; empty means the file's name.
    pub async fn import(self: &Arc<Self>, src: PathBuf, title: &str, progress: ProgressFn) -> Result<MovieInfo> {
        let title = match clean_title(title) {
            t if !t.is_empty() => t,
            _ => title_from_file(&src),
        };
        let work = self.root.join(format!(".import-{}", rand::random::<u32>()));
        fs::create_dir_all(&work)?;
        let result = self.import_into(&src, &work, title, progress).await;
        let _ = fs::remove_dir_all(&work);
        result
    }

    async fn import_into(self: &Arc<Self>, src: &Path, work: &Path, title: String, progress: ProgressFn) -> Result<MovieInfo> {
        let out = work.join("movie.mp4");
        progress("Preparing", 0.0);
        let duration = media::convert(src, &out, progress.clone()).await?;

        progress("Creating video ID", 0.0);
        let (id, chunks, size) = {
            let out = out.clone();
            let progress = progress.clone();
            tokio::task::spawn_blocking(move || hash_file(&out, &progress)).await??
        };

        if let Some(existing) = self.info(&id) {
            if existing.status == "ready" {
                self.touch(&id);
                return Ok(existing);
            }
            // A half-downloaded copy of the same video: replace it with this complete one.
            self.entries.lock().unwrap().remove(&id);
            let _ = fs::remove_dir_all(self.dir(&id));
        }

        progress("Making poster", 0.0);
        let has_thumb = media::thumbnail(&out, &work.join("thumb.jpg"), duration).await.is_ok();

        let manifest = Manifest {
            id: id.clone(),
            title,
            size,
            chunk_size: CHUNK_SIZE,
            duration,
            chunks,
            added_at: SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs(),
        };
        fs::write(work.join("manifest.json"), serde_json::to_vec_pretty(&manifest)?)?;
        let opened = now_secs();
        fs::write(work.join("opened"), opened.to_string())?;
        fs::rename(work, self.dir(&id)).context("moving the video into the library")?;

        let n = manifest.chunk_count() as usize;
        let entry = Entry {
            manifest,
            have: vec![true; n],
            have_count: n as u32,
            has_thumb,
            opened,
        };
        let info = entry.info();
        self.entries.lock().unwrap().insert(id, entry);
        progress("Done", 1.0);
        Ok(info)
    }

    /// After the last chunk lands: make sure the whole file really hashes to its ID.
    pub fn verify_full(&self, id: &str) -> Result<bool> {
        let (hash, _, _) = hash_file(&self.movie_path(id), &(Arc::new(|_: &str, _: f64| {}) as ProgressFn))?;
        if hash == id {
            return Ok(true);
        }
        tracing::error!("{id} failed the full-file check, starting over");
        self.entries.lock().unwrap().remove(id);
        let _ = fs::remove_dir_all(self.dir(id));
        Ok(false)
    }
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

fn load_entry(dir: &Path) -> Result<Entry> {
    let manifest: Manifest = serde_json::from_slice(&fs::read(dir.join("manifest.json"))?)?;
    let n = manifest.chunk_count() as usize;
    let have = match fs::read(dir.join("have.bin")) {
        Ok(bytes) if bytes.len() == n => bytes.iter().map(|&b| b == 1).collect(),
        Ok(_) => vec![false; n],
        Err(_) => vec![true; n],
    };
    let have_count = have.iter().filter(|&&h| h).count() as u32;
    // Videos from before Hearth kept track have no "opened" yet: their 28 days start now.
    let opened = match fs::read_to_string(dir.join("opened")).ok().and_then(|s| s.trim().parse::<u64>().ok()) {
        Some(t) => t,
        None => {
            let now = now_secs();
            let _ = fs::write(dir.join("opened"), now.to_string());
            now
        }
    };
    Ok(Entry {
        has_thumb: dir.join("thumb.jpg").exists(),
        manifest,
        have,
        have_count,
        opened,
    })
}

/// BLAKE3 of the whole file (the video ID) plus the hash of every chunk.
fn hash_file(path: &Path, progress: &ProgressFn) -> Result<(String, Vec<String>, u64)> {
    let mut f = File::open(path)?;
    let size = f.metadata()?.len();
    let mut full = blake3::Hasher::new();
    let mut chunks = Vec::with_capacity(size.div_ceil(CHUNK_SIZE) as usize);
    let mut buf = vec![0u8; CHUNK_SIZE as usize];
    let mut done = 0u64;
    loop {
        let mut filled = 0;
        while filled < buf.len() {
            let n = f.read(&mut buf[filled..])?;
            if n == 0 {
                break;
            }
            filled += n;
        }
        if filled == 0 {
            break;
        }
        full.update(&buf[..filled]);
        chunks.push(blake3::hash(&buf[..filled]).to_hex().to_string());
        done += filled as u64;
        if chunks.len() % 64 == 0 {
            progress("Creating video ID", done as f64 / size.max(1) as f64);
        }
        if filled < buf.len() {
            break;
        }
    }
    if size == 0 {
        bail!("the file is empty");
    }
    Ok((full.finalize().to_hex().to_string(), chunks, size))
}
