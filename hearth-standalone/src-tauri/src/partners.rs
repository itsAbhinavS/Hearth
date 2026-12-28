//! This install's permanent identity, and the friends and family it trusts.
//!
//! Every install has one ed25519 key (`identity.key`), so its iroh EndpointId never
//! changes. QUIC/TLS proves that id on every connection, so "trusted" just means
//! "this EndpointId was let in before and the host ticked Remember". A trusted
//! friend or family member can join without a code or an approval prompt, and the two apps can see
//! each other's online / hosting status.

use std::{
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result};
use iroh::{EndpointId, SecretKey};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Partner {
    pub id: String,
    pub name: String,
    /// Unix seconds when they were first remembered.
    pub added: u64,
}

pub struct Partners {
    path: PathBuf,
    list: Mutex<Vec<Partner>>,
}

impl Partners {
    pub fn open(dir: &Path) -> Self {
        let path = dir.join("partners.json");
        let list = std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        Self {
            path,
            list: Mutex::new(list),
        }
    }

    pub fn list(&self) -> Vec<Partner> {
        self.list.lock().unwrap().clone()
    }

    pub fn is_trusted(&self, id: &EndpointId) -> bool {
        let id = id.to_string();
        self.list.lock().unwrap().iter().any(|p| p.id == id)
    }

    /// Add a person, or update their name if they changed it.
    pub fn remember(&self, id: &EndpointId, name: &str) {
        let id = id.to_string();
        let name: String = name.chars().take(32).collect();
        let mut list = self.list.lock().unwrap();
        match list.iter_mut().find(|p| p.id == id) {
            Some(p) if p.name == name => return,
            Some(p) => p.name = name,
            None => list.push(Partner {
                id,
                name,
                added: SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0),
            }),
        }
        self.save(&list);
    }

    /// Update the stored name of someone who is already trusted.
    pub fn update_name(&self, id: &EndpointId, name: &str) {
        if self.is_trusted(id) {
            self.remember(id, name);
        }
    }

    pub fn forget(&self, id: &str) {
        let mut list = self.list.lock().unwrap();
        list.retain(|p| p.id != id);
        self.save(&list);
    }

    fn save(&self, list: &[Partner]) {
        let tmp = self.path.with_extension("json.tmp");
        let ok = serde_json::to_vec_pretty(list)
            .ok()
            .and_then(|b| std::fs::write(&tmp, b).ok())
            .and_then(|_| std::fs::rename(&tmp, &self.path).ok());
        if ok.is_none() {
            tracing::warn!("couldn't save partners.json");
        }
    }
}

/// Load this install's key, or create it on first run.
pub fn identity(dir: &Path) -> Result<SecretKey> {
    let path = dir.join("identity.key");
    if let Ok(bytes) = std::fs::read(&path) {
        if let Ok(bytes) = <[u8; 32]>::try_from(bytes.as_slice()) {
            return Ok(SecretKey::from_bytes(&bytes));
        }
        tracing::warn!("identity.key is damaged, making a new one");
    }
    let key = SecretKey::generate();
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, key.to_bytes()).context("couldn't save identity.key")?;
    std::fs::rename(&tmp, &path).context("couldn't save identity.key")?;
    Ok(key)
}
