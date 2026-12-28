use std::{fs, path::PathBuf};

use serde::{Deserialize, Serialize};

/// All we keep about the user: what they want to be called, and their avatar.
#[derive(Serialize, Deserialize, Default, Clone)]
pub struct Profile {
    pub name: Option<String>,
    /// "style:seed" from the DiceBear styles in src/avatar.ts, or None for the first letter.
    #[serde(default)]
    pub avatar: Option<String>,
}

pub struct ProfileStore {
    path: PathBuf,
    current: std::sync::Mutex<Profile>,
}

impl ProfileStore {
    pub fn open(data_dir: &PathBuf) -> Self {
        let path = data_dir.join("profile.json");
        let current = fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        Self {
            path,
            current: std::sync::Mutex::new(current),
        }
    }

    pub fn name(&self) -> Option<String> {
        self.current.lock().unwrap().name.clone()
    }

    /// Name shown to the other person, never empty.
    pub fn display_name(&self) -> String {
        self.name().unwrap_or_else(|| "Someone".into())
    }

    pub fn avatar(&self) -> String {
        self.current.lock().unwrap().avatar.clone().unwrap_or_default()
    }

    pub fn profile(&self) -> Profile {
        self.current.lock().unwrap().clone()
    }

    /// Saves the name and avatar together. An avatar that isn't one of ours becomes the letter.
    pub fn set(&self, name: &str, avatar: &str) -> anyhow::Result<()> {
        let name = name.trim();
        anyhow::ensure!(!name.is_empty(), "Name can't be empty");
        anyhow::ensure!(name.chars().count() <= 32, "Keep the name under 32 characters");
        anyhow::ensure!(!name.chars().any(char::is_control), "That name has characters Hearth can't show");
        let avatar = crate::net::clean_avatar(avatar);
        let mut p = self.current.lock().unwrap();
        p.name = Some(name.to_string());
        p.avatar = (!avatar.is_empty()).then_some(avatar);
        fs::write(&self.path, serde_json::to_vec_pretty(&*p)?)?;
        Ok(())
    }
}
