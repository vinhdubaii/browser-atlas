//! Profiles: named, ordered lists of APIs that are kept between launches.
//!
//!   * names, providers, models and base URLs -> `profiles.json` in the app config folder;
//!   * API keys -> Windows Credential Manager, one credential per API entry.
//!
//! A saved key never goes back to a webview. The UI only ever sees its last four
//! characters; the key itself travels from here to the agent's stdin.

use std::{
    collections::HashSet,
    fs,
    io::{self, Write},
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex, MutexGuard,
    },
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, Url};

use crate::{
    agent::AgentState,
    layout::{BAR, PANEL},
};

const PROVIDERS: [&str; 3] = ["openai", "anthropic", "gemini"];
const MAX_NAME: usize = 60;
const MAX_KEY: usize = 512;
const MAX_MODEL: usize = 200;
const MAX_URL: usize = 2000;
const DEFAULT_NAME: &str = "Default";

// ---------------------------------------------------------------------------
// Where the keys live
// ---------------------------------------------------------------------------

pub trait SecretStore: Send {
    fn set(&self, id: &str, secret: &str) -> Result<(), String>;
    fn get(&self, id: &str) -> Result<Option<String>, String>;
    /// Deleting a key that does not exist is not an error.
    fn delete(&self, id: &str) -> Result<(), String>;
}

/// Generic credentials named `<id>.AI Browser Panel`.
#[cfg(windows)]
struct CredentialManager;

#[cfg(windows)]
impl CredentialManager {
    fn entry(id: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new("AI Browser Panel", id).map_err(Self::error)
    }

    fn error(e: keyring::Error) -> String {
        format!("Windows Credential Manager: {e}")
    }
}

#[cfg(windows)]
impl SecretStore for CredentialManager {
    fn set(&self, id: &str, secret: &str) -> Result<(), String> {
        Self::entry(id)?.set_password(secret).map_err(Self::error)
    }

    fn get(&self, id: &str) -> Result<Option<String>, String> {
        match Self::entry(id)?.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(Self::error(e)),
        }
    }

    fn delete(&self, id: &str) -> Result<(), String> {
        match Self::entry(id)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(Self::error(e)),
        }
    }
}

/// Keys held in memory only. Used by tests and by non-Windows development builds
/// (the app itself targets Windows).
#[cfg(any(test, not(windows)))]
#[derive(Default, Clone)]
struct MemoryStore(std::sync::Arc<Mutex<std::collections::HashMap<String, String>>>);

#[cfg(any(test, not(windows)))]
impl SecretStore for MemoryStore {
    fn set(&self, id: &str, secret: &str) -> Result<(), String> {
        self.0.lock().unwrap().insert(id.into(), secret.into());
        Ok(())
    }

    fn get(&self, id: &str) -> Result<Option<String>, String> {
        Ok(self.0.lock().unwrap().get(id).cloned())
    }

    fn delete(&self, id: &str) -> Result<(), String> {
        self.0.lock().unwrap().remove(id);
        Ok(())
    }
}

fn system_store() -> Box<dyn SecretStore> {
    #[cfg(windows)]
    return Box::new(CredentialManager);
    #[cfg(not(windows))]
    return Box::new(MemoryStore::default());
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

/// One API in a profile. Its key is stored under `id`.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Api {
    pub id: String,
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub key_hint: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Profile {
    pub id: String,
    pub name: String,
    /// In priority order: the first one is used whenever it is available.
    #[serde(default)]
    pub apis: Vec<Api>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
struct Data {
    version: u32,
    active: String,
    profiles: Vec<Profile>,
}

impl Data {
    fn profile_mut(&mut self, id: &str) -> Result<&mut Profile, String> {
        self.profiles
            .iter_mut()
            .find(|p| p.id == id)
            .ok_or_else(|| "That profile no longer exists.".into())
    }

    /// There is always at least one profile, and `active` always names one.
    fn normalize(&mut self) {
        self.version = 1;
        if self.profiles.is_empty() {
            self.profiles.push(Profile {
                id: new_id(),
                name: DEFAULT_NAME.into(),
                apis: Vec::new(),
            });
        }
        if !self.profiles.iter().any(|p| p.id == self.active) {
            self.active = self.profiles[0].id.clone();
        }
    }
}

/// What the panel sends when an API is added or edited. Deliberately no `Debug`
/// derive: it holds a key.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiInput {
    /// Absent for a new API.
    id: Option<String>,
    provider: String,
    model: Option<String>,
    base_url: Option<String>,
    /// Absent or empty keeps the saved key.
    api_key: Option<String>,
}

fn new_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{nanos:x}-{:x}", COUNTER.fetch_add(1, Ordering::Relaxed))
}

fn key_hint(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.len() < 8 {
        return String::new();
    }
    chars[chars.len() - 4..].iter().collect()
}

fn clean_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("Enter a profile name.".into());
    }
    if name.chars().count() > MAX_NAME {
        return Err(format!("The name is too long (max {MAX_NAME} characters)."));
    }
    Ok(name.to_string())
}

fn check_api(provider: &str, model: &str, base_url: &str) -> Result<(), String> {
    if !PROVIDERS.contains(&provider) {
        return Err("Unknown provider.".into());
    }
    if provider != "anthropic" && model.is_empty() {
        return Err("Enter a model id for this provider.".into());
    }
    if model.len() > MAX_MODEL {
        return Err("The model id is too long.".into());
    }
    if !base_url.is_empty() {
        if base_url.len() > MAX_URL {
            return Err("The base URL is too long.".into());
        }
        let u = Url::parse(base_url).map_err(|_| "Base URL is not a valid URL.")?;
        let local = matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if !(u.scheme() == "https" || (u.scheme() == "http" && local)) {
            return Err("Base URL must be https (http is allowed only for localhost).".into());
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

pub struct ProfileStore {
    path: PathBuf,
    data: Data,
    secrets: Box<dyn SecretStore>,
    /// Shown in the UI when something was wrong with the saved file.
    warning: Option<String>,
    /// Set when the file exists but cannot be read: saving would destroy it.
    read_only: bool,
}

impl ProfileStore {
    pub fn open(path: PathBuf, secrets: Box<dyn SecretStore>) -> Self {
        let mut warning = None;
        let mut read_only = false;
        let mut data = match fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<Data>(&bytes) {
                Ok(data) => data,
                Err(e) => {
                    // Keep the damaged file for the user instead of overwriting it.
                    let backup = path.with_extension(format!("damaged-{}.json", new_id()));
                    read_only = fs::rename(&path, &backup).is_err();
                    warning = Some(format!(
                        "The saved profiles could not be read ({e}). A copy was kept at {}.",
                        if read_only { &path } else { &backup }.display()
                    ));
                    Data::default()
                }
            },
            Err(e) if e.kind() == io::ErrorKind::NotFound => Data::default(),
            Err(e) => {
                read_only = true;
                warning = Some(format!("Could not open {}: {e}", path.display()));
                Data::default()
            }
        };
        data.normalize();
        Self {
            path,
            data,
            secrets,
            warning,
            read_only,
        }
    }

    /// Everything the UI may know. No keys.
    pub fn snapshot(&self, locked: bool) -> Value {
        json!({
            "activeId": self.data.active,
            "profiles": self.data.profiles,
            "locked": locked,
            "warning": self.warning,
        })
    }

    /// Take over changes saved by another running copy of the app, so that they are
    /// not overwritten. The selected profile stays this copy's own choice.
    pub fn refresh(&mut self) {
        if self.read_only {
            return;
        }
        let saved = fs::read(&self.path)
            .ok()
            .and_then(|b| serde_json::from_slice::<Data>(&b).ok());
        if let Some(mut saved) = saved {
            if saved.profiles.iter().any(|p| p.id == self.data.active) {
                saved.active = self.data.active.clone();
            }
            saved.normalize();
            self.data = saved;
        }
    }

    /// Write the new state to disk, then adopt it. A failed write changes nothing.
    fn commit(&mut self, mut next: Data) -> Result<(), String> {
        if self.read_only {
            return Err(self.warning.clone().unwrap_or_default());
        }
        next.normalize();
        let write = || -> io::Result<()> {
            if let Some(dir) = self.path.parent() {
                fs::create_dir_all(dir)?;
            }
            let tmp = self
                .path
                .with_extension(format!("{}.tmp", std::process::id()));
            let mut file = fs::File::create(&tmp)?;
            file.write_all(&serde_json::to_vec_pretty(&next)?)?;
            file.sync_all()?; // on disk before it replaces the old file
            drop(file);
            fs::rename(&tmp, &self.path)
        };
        write().map_err(|e| format!("Could not save the profiles: {e}"))?;
        self.data = next;
        Ok(())
    }

    /// Add a profile and make it the active one.
    pub fn create(&mut self) -> Result<String, String> {
        self.refresh();
        let names: HashSet<&str> = self.data.profiles.iter().map(|p| p.name.as_str()).collect();
        let name = (self.data.profiles.len() + 1..)
            .map(|n| format!("Profile {n}"))
            .find(|n| !names.contains(n.as_str()))
            .unwrap_or_else(|| DEFAULT_NAME.into());
        let id = new_id();
        let mut next = self.data.clone();
        next.profiles.push(Profile {
            id: id.clone(),
            name,
            apis: Vec::new(),
        });
        next.active = id.clone();
        self.commit(next)?;
        Ok(id)
    }

    pub fn rename(&mut self, id: &str, name: &str) -> Result<(), String> {
        self.refresh();
        let name = clean_name(name)?;
        let mut next = self.data.clone();
        next.profile_mut(id)?.name = name;
        self.commit(next)
    }

    pub fn select(&mut self, id: &str) -> Result<(), String> {
        self.refresh();
        let mut next = self.data.clone();
        next.profile_mut(id)?;
        next.active = id.to_string();
        self.commit(next)
    }

    pub fn delete(&mut self, id: &str) -> Result<(), String> {
        self.refresh();
        let mut next = self.data.clone();
        let at = next
            .profiles
            .iter()
            .position(|p| p.id == id)
            .ok_or("That profile no longer exists.")?;
        if next.profiles.len() == 1 {
            return Err("The last profile cannot be deleted.".into());
        }
        let removed = next.profiles.remove(at);
        if next.active == id {
            next.active = next.profiles[at.min(next.profiles.len() - 1)].id.clone();
        }
        self.commit(next)?;
        for api in removed.apis {
            self.forget(&api.id);
        }
        Ok(())
    }

    /// Best effort: the entry is already gone from the file.
    fn forget(&self, id: &str) {
        if let Err(e) = self.secrets.delete(id) {
            eprintln!("could not delete a saved key: {e}");
        }
    }

    pub fn save_api(&mut self, profile_id: &str, input: ApiInput) -> Result<(), String> {
        self.refresh();
        let provider = input.provider.trim().to_string();
        let model = input.model.as_deref().unwrap_or("").trim().to_string();
        let base_url = input.base_url.as_deref().unwrap_or("").trim().to_string();
        let key = input.api_key.as_deref().unwrap_or("").trim();
        check_api(&provider, &model, &base_url)?;
        if key.len() > MAX_KEY {
            return Err("That API key is too long.".into());
        }

        let mut next = self.data.clone();
        let profile = next.profile_mut(profile_id)?;
        let existing = match input.id.as_deref() {
            Some(id) => Some(
                profile
                    .apis
                    .iter()
                    .position(|a| a.id == id)
                    .ok_or("That API no longer exists.")?,
            ),
            None => None,
        };

        let mut api = Api {
            id: String::new(),
            provider,
            model,
            base_url,
            key_hint: String::new(),
        };
        let mut replaced = None;
        if key.is_empty() {
            let old = existing
                .map(|i| &profile.apis[i])
                .ok_or("Enter an API key.")?;
            // A saved key is never sent to a different service than it was entered for.
            if old.provider != api.provider || old.base_url != api.base_url {
                return Err(
                    "Enter the API key again after changing the provider or base URL.".into(),
                );
            }
            api.id = old.id.clone();
            api.key_hint = old.key_hint.clone();
        } else {
            // A new key gets a new id, so a failed save leaves the old key intact.
            api.id = new_id();
            api.key_hint = key_hint(key);
            replaced = existing.map(|i| profile.apis[i].id.clone());
        }

        let new_secret = (!key.is_empty()).then(|| api.id.clone());
        match existing {
            Some(i) => profile.apis[i] = api,
            None => profile.apis.push(api),
        }

        if let Some(id) = &new_secret {
            self.secrets.set(id, key)?;
        }
        if let Err(e) = self.commit(next) {
            if let Some(id) = &new_secret {
                self.forget(id);
            }
            return Err(e);
        }
        if let Some(id) = replaced {
            self.forget(&id);
        }
        Ok(())
    }

    pub fn delete_api(&mut self, profile_id: &str, api_id: &str) -> Result<(), String> {
        self.refresh();
        let mut next = self.data.clone();
        let profile = next.profile_mut(profile_id)?;
        let before = profile.apis.len();
        profile.apis.retain(|a| a.id != api_id);
        if profile.apis.len() == before {
            return Err("That API no longer exists.".into());
        }
        self.commit(next)?;
        self.forget(api_id);
        Ok(())
    }

    /// Move an API up (`offset` < 0) or down in the priority order.
    pub fn move_api(&mut self, profile_id: &str, api_id: &str, offset: i32) -> Result<(), String> {
        self.refresh();
        let mut next = self.data.clone();
        let profile = next.profile_mut(profile_id)?;
        let from = profile
            .apis
            .iter()
            .position(|a| a.id == api_id)
            .ok_or("That API no longer exists.")?;
        let last = profile.apis.len() as i64 - 1;
        let to = (from as i64 + i64::from(offset)).clamp(0, last) as usize;
        let api = profile.apis.remove(from);
        profile.apis.insert(to, api);
        self.commit(next)
    }

    /// The active profile's APIs with their keys, in priority order.
    pub fn active_apis(&self) -> Result<Vec<(Api, String)>, String> {
        let profile = self
            .data
            .profiles
            .iter()
            .find(|p| p.id == self.data.active)
            .ok_or("No profile is selected.")?;
        if profile.apis.is_empty() {
            return Err(format!(
                "Add an API to the profile \"{}\" first.",
                profile.name
            ));
        }
        profile
            .apis
            .iter()
            .enumerate()
            .map(|(i, api)| {
                // The file may have been edited by hand: check it again.
                check_api(&api.provider, &api.model, &api.base_url)
                    .map_err(|e| format!("API #{}: {e}", i + 1))?;
                let key = self.secrets.get(&api.id)?.ok_or_else(|| {
                    format!(
                        "API #{} has no saved key. Edit it and enter the key again.",
                        i + 1
                    )
                })?;
                Ok((api.clone(), key))
            })
            .collect()
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

pub struct Profiles(Mutex<ProfileStore>);

impl Profiles {
    pub fn load(app_config_dir: PathBuf) -> Self {
        Self(Mutex::new(ProfileStore::open(
            app_config_dir.join("profiles.json"),
            system_store(),
        )))
    }

    pub fn store(&self) -> MutexGuard<'_, ProfileStore> {
        // Every change is committed as a whole, so a poisoned lock is still consistent.
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Send the current profiles to the two UI webviews.
pub fn publish(app: &AppHandle, locked: bool) {
    let snapshot = app.state::<Profiles>().store().snapshot(locked);
    for target in [PANEL, BAR] {
        let _ = app.emit_to(target, "profiles-changed", snapshot.clone());
    }
}

/// Apply a change that is only allowed while no session is running, so that what
/// the UI shows is always what the agent is using.
async fn change_while_idle(
    app: &AppHandle,
    change: impl FnOnce(&mut ProfileStore) -> Result<(), String>,
) -> Result<(), String> {
    let agent = app.state::<AgentState>();
    let session = agent.session.lock().await;
    if session.is_some() {
        return Err("End the session first (Settings in the panel).".into());
    }
    change(&mut app.state::<Profiles>().store())?;
    publish(app, false);
    Ok(())
}

#[tauri::command]
pub async fn get_profiles(
    agent: State<'_, AgentState>,
    profiles: State<'_, Profiles>,
) -> Result<Value, String> {
    let locked = agent.session.lock().await.is_some();
    Ok(profiles.store().snapshot(locked))
}

#[tauri::command]
pub async fn create_profile(app: AppHandle) -> Result<(), String> {
    change_while_idle(&app, |s| s.create().map(|_| ())).await
}

/// Renaming does not affect a running session, so it is always allowed.
#[tauri::command]
pub async fn rename_profile(app: AppHandle, id: String, name: String) -> Result<(), String> {
    let agent = app.state::<AgentState>();
    let session = agent.session.lock().await;
    app.state::<Profiles>().store().rename(&id, &name)?;
    publish(&app, session.is_some());
    Ok(())
}

#[tauri::command]
pub async fn select_profile(app: AppHandle, id: String) -> Result<(), String> {
    change_while_idle(&app, |s| s.select(&id)).await
}

#[tauri::command]
pub async fn delete_profile(app: AppHandle, id: String) -> Result<(), String> {
    change_while_idle(&app, |s| s.delete(&id)).await
}

#[tauri::command]
pub async fn save_api(app: AppHandle, profile_id: String, api: ApiInput) -> Result<(), String> {
    change_while_idle(&app, |s| s.save_api(&profile_id, api)).await
}

#[tauri::command]
pub async fn delete_api(app: AppHandle, profile_id: String, api_id: String) -> Result<(), String> {
    change_while_idle(&app, |s| s.delete_api(&profile_id, &api_id)).await
}

#[tauri::command]
pub async fn move_api(
    app: AppHandle,
    profile_id: String,
    api_id: String,
    offset: i32,
) -> Result<(), String> {
    change_while_idle(&app, |s| s.move_api(&profile_id, &api_id, offset)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn temp_file() -> PathBuf {
        std::env::temp_dir()
            .join(format!("abp-profiles-{}-{}", std::process::id(), new_id()))
            .join("profiles.json")
    }

    fn open(path: &Path, keys: &MemoryStore) -> ProfileStore {
        ProfileStore::open(path.to_path_buf(), Box::new(keys.clone()))
    }

    fn input(id: Option<&str>, provider: &str, model: &str, key: &str) -> ApiInput {
        ApiInput {
            id: id.map(Into::into),
            provider: provider.into(),
            model: Some(model.into()),
            base_url: None,
            api_key: (!key.is_empty()).then(|| key.into()),
        }
    }

    fn active(store: &ProfileStore) -> Profile {
        let id = &store.data.active;
        store
            .data
            .profiles
            .iter()
            .find(|p| &p.id == id)
            .unwrap()
            .clone()
    }

    fn keys_of(store: &ProfileStore) -> Vec<String> {
        store
            .active_apis()
            .unwrap()
            .into_iter()
            .map(|(_, k)| k)
            .collect()
    }

    /// Uses the real Windows Credential Manager, so it runs only on request:
    /// `cargo test -- --ignored`.
    #[cfg(windows)]
    #[test]
    #[ignore = "writes to the Windows Credential Manager"]
    fn credential_manager_round_trip() {
        let store = CredentialManager;
        let id = format!("test-{}", new_id());
        assert_eq!(store.get(&id).unwrap(), None);
        for key in ["first-key".to_string(), "k".repeat(MAX_KEY)] {
            store.set(&id, &key).unwrap();
            assert_eq!(store.get(&id).unwrap(), Some(key));
        }
        store.delete(&id).unwrap();
        store.delete(&id).unwrap();
        assert_eq!(store.get(&id).unwrap(), None);
    }

    #[test]
    fn starts_with_one_empty_default_profile() {
        let s = open(&temp_file(), &MemoryStore::default());
        assert_eq!(s.data.profiles.len(), 1);
        assert_eq!(active(&s).name, "Default");
        assert!(s.active_apis().is_err());
    }

    #[test]
    fn profiles_and_keys_survive_a_restart_and_keys_stay_out_of_the_file() {
        let (path, keys) = (temp_file(), MemoryStore::default());
        let mut s = open(&path, &keys);
        let p = active(&s).id;
        s.save_api(&p, input(None, "gemini", "m", "first-secret-key-1111"))
            .unwrap();
        // Same provider and model twice is allowed.
        s.save_api(&p, input(None, "gemini", "m", "second-secret-key-2222"))
            .unwrap();
        s.rename(&p, "  Study  ").unwrap();

        let s = open(&path, &keys);
        assert_eq!(active(&s).name, "Study");
        assert_eq!(
            keys_of(&s),
            ["first-secret-key-1111", "second-secret-key-2222"]
        );
        assert_eq!(active(&s).apis[0].key_hint, "1111");
        for text in [
            fs::read_to_string(&path).unwrap(),
            s.snapshot(false).to_string(),
        ] {
            assert!(!text.contains("secret-key"), "{text}");
        }
    }

    #[test]
    fn there_is_no_limit_on_profiles() {
        let (path, keys) = (temp_file(), MemoryStore::default());
        let mut s = open(&path, &keys);
        for _ in 0..250 {
            s.create().unwrap();
        }
        let s = open(&path, &keys);
        assert_eq!(s.data.profiles.len(), 251);
        let names: HashSet<_> = s.data.profiles.iter().map(|p| &p.name).collect();
        assert_eq!(names.len(), 251);
        assert_eq!(s.data.active, s.data.profiles[250].id);
    }

    #[test]
    fn priority_order_can_be_changed() {
        let mut s = open(&temp_file(), &MemoryStore::default());
        let p = active(&s).id;
        for key in ["key-aaaaaaaa", "key-bbbbbbbb", "key-cccccccc"] {
            s.save_api(&p, input(None, "anthropic", "", key)).unwrap();
        }
        let third = active(&s).apis[2].id.clone();
        s.move_api(&p, &third, -1).unwrap();
        assert_eq!(
            keys_of(&s),
            ["key-aaaaaaaa", "key-cccccccc", "key-bbbbbbbb"]
        );
        s.move_api(&p, &third, -99).unwrap();
        s.move_api(&p, &third, -1).unwrap();
        assert_eq!(keys_of(&s)[0], "key-cccccccc");
    }

    #[test]
    fn editing_keeps_or_replaces_the_key() {
        let keys = MemoryStore::default();
        let mut s = open(&temp_file(), &keys);
        let p = active(&s).id;
        s.save_api(&p, input(None, "gemini", "m", "old-key-00000000"))
            .unwrap();
        let id = active(&s).apis[0].id.clone();

        s.save_api(&p, input(Some(&id), "gemini", "other-model", ""))
            .unwrap();
        assert_eq!(active(&s).apis[0].model, "other-model");
        assert_eq!(keys_of(&s), ["old-key-00000000"]);

        // The saved key must not follow a change of service.
        assert!(s.save_api(&p, input(Some(&id), "openai", "m", "")).is_err());
        let mut moved = input(Some(&id), "gemini", "m", "");
        moved.base_url = Some("https://elsewhere.example".into());
        assert!(s.save_api(&p, moved).is_err());

        s.save_api(&p, input(Some(&id), "openai", "m", "new-key-11111111"))
            .unwrap();
        assert_eq!(keys_of(&s), ["new-key-11111111"]);
        assert_eq!(keys.0.lock().unwrap().len(), 1, "the old key is removed");
    }

    #[test]
    fn deleting_removes_keys_and_keeps_one_profile() {
        let keys = MemoryStore::default();
        let mut s = open(&temp_file(), &keys);
        let first = active(&s).id;
        assert!(s.delete(&first).is_err());
        s.save_api(&first, input(None, "anthropic", "", "key-of-first"))
            .unwrap();
        let second = s.create().unwrap();
        s.save_api(&second, input(None, "anthropic", "", "key-of-second"))
            .unwrap();
        s.save_api(&second, input(None, "anthropic", "", "another-of-second"))
            .unwrap();

        let api = active(&s).apis[1].id.clone();
        s.delete_api(&second, &api).unwrap();
        assert_eq!(keys.0.lock().unwrap().len(), 2);

        s.delete(&second).unwrap();
        assert_eq!(s.data.active, first);
        assert_eq!(keys_of(&s), ["key-of-first"]);
        assert_eq!(keys.0.lock().unwrap().len(), 1);
    }

    #[test]
    fn rejects_bad_input_without_saving_anything() {
        let keys = MemoryStore::default();
        let mut s = open(&temp_file(), &keys);
        let p = active(&s).id;
        assert!(s
            .save_api(&p, input(None, "other", "m", "key-123456789"))
            .is_err());
        assert!(s
            .save_api(&p, input(None, "openai", "", "key-123456789"))
            .is_err());
        assert!(s.save_api(&p, input(None, "openai", "m", "")).is_err());
        assert!(s
            .save_api(&p, input(None, "openai", "m", &"k".repeat(513)))
            .is_err());
        let mut http = input(None, "openai", "m", "key-123456789");
        http.base_url = Some("http://example.com/v1".into());
        assert!(s.save_api(&p, http).is_err());
        assert!(s.rename(&p, "   ").is_err());
        assert!(s.rename(&p, &"x".repeat(61)).is_err());
        assert!(active(&s).apis.is_empty());
        assert!(keys.0.lock().unwrap().is_empty());
    }

    #[test]
    fn a_failed_write_leaves_no_trace() {
        let path = temp_file();
        let keys = MemoryStore::default();
        let mut s = open(&path, &keys);
        // A directory where the file should be makes every save fail.
        fs::create_dir_all(&path).unwrap();
        let p = active(&s).id;
        assert!(s
            .save_api(&p, input(None, "anthropic", "", "key-123456789"))
            .is_err());
        assert!(s.create().is_err());
        assert!(active(&s).apis.is_empty());
        assert_eq!(s.data.profiles.len(), 1);
        assert!(keys.0.lock().unwrap().is_empty());
    }

    #[test]
    fn a_damaged_file_is_kept_and_reported() {
        let (path, keys) = (temp_file(), MemoryStore::default());
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "{ not json").unwrap();
        let mut s = open(&path, &keys);
        assert!(s.warning.is_some());
        s.create().unwrap();
        let kept = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(Result::ok)
            .find(|f| f.file_name().to_string_lossy().contains("damaged"))
            .expect("backup");
        assert_eq!(fs::read_to_string(kept.path()).unwrap(), "{ not json");
    }

    #[test]
    fn two_running_copies_do_not_overwrite_each_other() {
        let (path, keys) = (temp_file(), MemoryStore::default());
        let mut a = open(&path, &keys);
        let p = active(&a).id;
        a.save_api(&p, input(None, "anthropic", "", "key-123456789"))
            .unwrap();
        let mut b = open(&path, &keys);
        b.save_api(&p, input(None, "anthropic", "", "key-987654321"))
            .unwrap();
        let other = b.create().unwrap();
        a.rename(&p, "Renamed").unwrap();
        assert_eq!(a.data.active, p, "each copy keeps its own selection");
        let last = open(&path, &keys);
        assert!(last.data.profiles.iter().any(|x| x.id == other));
        assert_eq!(keys_of(&a), ["key-123456789", "key-987654321"]);
    }

    #[test]
    fn a_missing_key_is_explained() {
        let keys = MemoryStore::default();
        let mut s = open(&temp_file(), &keys);
        let p = active(&s).id;
        s.save_api(&p, input(None, "anthropic", "", "key-123456789"))
            .unwrap();
        keys.0.lock().unwrap().clear();
        let error = s.active_apis().err().unwrap();
        assert!(error.contains("API #1 has no saved key"), "{error}");
    }
}
