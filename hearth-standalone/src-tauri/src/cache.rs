//! Pieces of other people's videos, in memory only.
//!
//! Watching someone else's video never writes anything to disk: the pieces around
//! the playhead are fetched from whoever has the file (through the host) and kept
//! here, up to CACHE_BYTES. When it's full the piece used longest ago goes first.
//! The host keeps the pieces it passes on too, so several people watching the same
//! guest's video don't each pull it from that guest's upload.

use std::{
    collections::HashMap,
    sync::Mutex,
};

use bytes::Bytes;
use tokio::sync::watch;

/// About 6 minutes of a 1080p video, or a whole short clip.
pub const CACHE_BYTES: usize = 384 << 20;

#[derive(Default)]
struct Inner {
    chunks: HashMap<(String, u32), (Bytes, u64)>,
    bytes: usize,
    clock: u64,
}

pub struct Cache {
    inner: Mutex<Inner>,
    cap: usize,
    /// Bumped whenever a piece lands, so waiting readers can look again.
    tick: watch::Sender<u64>,
}

impl Default for Cache {
    fn default() -> Self {
        Self::new(CACHE_BYTES)
    }
}

impl Cache {
    pub fn new(cap: usize) -> Self {
        Self { inner: Mutex::new(Inner::default()), cap, tick: watch::channel(0).0 }
    }

    pub fn get(&self, id: &str, index: u32) -> Option<Bytes> {
        let mut g = self.inner.lock().unwrap();
        g.clock += 1;
        let now = g.clock;
        let entry = g.chunks.get_mut(&(id.to_string(), index))?;
        entry.1 = now;
        Some(entry.0.clone())
    }

    pub fn has(&self, id: &str, index: u32) -> bool {
        self.inner.lock().unwrap().chunks.contains_key(&(id.to_string(), index))
    }

    pub fn put(&self, id: &str, index: u32, data: Bytes) {
        {
            let mut g = self.inner.lock().unwrap();
            g.clock += 1;
            let now = g.clock;
            let len = data.len();
            if let Some((old, _)) = g.chunks.insert((id.to_string(), index), (data, now)) {
                g.bytes -= old.len();
            }
            g.bytes += len;
            while g.bytes > self.cap && g.chunks.len() > 1 {
                let Some(oldest) = g.chunks.iter().filter(|(_, (_, t))| *t != now).min_by_key(|(_, (_, t))| *t).map(|(k, _)| k.clone()) else { break };
                if let Some((gone, _)) = g.chunks.remove(&oldest) {
                    g.bytes -= gone.len();
                }
            }
        }
        self.tick.send_modify(|v| *v += 1);
    }

    /// How many pieces in a row are here, starting at `from` (at most `max`).
    pub fn run_from(&self, id: &str, from: u32, max: u32) -> u32 {
        let g = self.inner.lock().unwrap();
        (0..max).take_while(|i| g.chunks.contains_key(&(id.to_string(), from + i))).count() as u32
    }

    /// Wake anyone waiting on a piece, e.g. after a fetch that failed.
    pub fn nudge(&self) {
        self.tick.send_modify(|v| *v += 1);
    }

    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.tick.subscribe()
    }

    /// Bytes held right now.
    pub fn bytes(&self) -> usize {
        self.inner.lock().unwrap().bytes
    }

    /// Drop the pieces of every video not in `keep` (they left the room).
    pub fn keep_only(&self, keep: &std::collections::HashSet<String>) {
        let mut g = self.inner.lock().unwrap();
        let gone: Vec<_> = g.chunks.keys().filter(|(id, _)| !keep.contains(id)).cloned().collect();
        for k in gone {
            if let Some((b, _)) = g.chunks.remove(&k) {
                g.bytes -= b.len();
            }
        }
    }

    pub fn clear(&self) {
        let mut g = self.inner.lock().unwrap();
        g.chunks.clear();
        g.bytes = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oldest_piece_goes_first_when_full() {
        let c = Cache::new(3 * 10);
        for i in 0..3 {
            c.put("a", i, Bytes::from(vec![0u8; 10]));
        }
        // Using piece 0 makes piece 1 the oldest.
        assert!(c.get("a", 0).is_some());
        c.put("a", 3, Bytes::from(vec![0u8; 10]));
        assert!(c.has("a", 0) && !c.has("a", 1) && c.has("a", 2) && c.has("a", 3));
        assert_eq!(c.bytes(), 30);
        assert_eq!(c.run_from("a", 2, 10), 2);
        c.clear();
        assert_eq!(c.bytes(), 0);
    }
}
