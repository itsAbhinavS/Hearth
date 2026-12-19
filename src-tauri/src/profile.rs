use std::{fs, path::PathBuf};

use serde::{Deserialize, Serialize};

/// The only thing we keep about the user: what they want to be called.
#[derive(Serialize, Deserialize, Default, Clone)]
pub struct Profile {
    pub name: Option<String>,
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

    pub fn set_name(&self, name: &str) -> anyhow::Result<()> {
        let name = name.trim();
        anyhow::ensure!(!name.is_empty(), "Name can't be empty");
        anyhow::ensure!(name.chars().count() <= 32, "Keep the name under 32 characters");
        let mut p = self.current.lock().unwrap();
        p.name = Some(name.to_string());
        fs::write(&self.path, serde_json::to_vec_pretty(&*p)?)?;
        Ok(())
    }
}
