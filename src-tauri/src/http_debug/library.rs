use crate::{
    credentials::CredentialStore,
    profiles::{
        CredentialChange, HttpWorkspaceSettings, ProfileDraft, ProfileSettings, ProfileStore,
    },
};
use serde::Serialize;
use std::{path::PathBuf, sync::Arc};
pub struct LibraryStore(Result<Arc<ProfileStore>, String>);

impl LibraryStore {
    pub fn open(path: PathBuf) -> Self {
        Self(ProfileStore::open(path, Arc::new(CredentialStore::system())).map(Arc::new))
    }

    fn store(&self) -> Result<Arc<ProfileStore>, String> {
        self.0.as_ref().cloned().map_err(Clone::clone)
    }
}

const INVALID: &str = "HTTP集合文档必须为JSON对象且不超过2MiB";
pub(crate) fn validate_document_bytes(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() > crate::credentials::MAX_SECRET_BYTES
        || !serde_json::from_slice::<serde_json::Value>(bytes).is_ok_and(|v| v.is_object())
    {
        return Err(INVALID.into());
    }
    Ok(())
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryItem {
    pub id: String,
    pub name: String,
    pub revision: u64,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryDocument {
    pub id: String,
    pub name: String,
    pub revision: u64,
    pub document: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub durability_confirmed: Option<bool>,
    pub cleanup_pending: usize,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryRemoval {
    pub durability_confirmed: bool,
    pub cleanup_pending: usize,
}
pub fn list(store: &ProfileStore) -> Result<Vec<LibraryItem>, String> {
    Ok(store
        .list()?
        .profiles
        .into_iter()
        .filter(|p| matches!(p.settings, ProfileSettings::Httpworkspace(_)))
        .map(|p| LibraryItem {
            id: p.id,
            name: p.name,
            revision: p.revision,
        })
        .collect())
}
fn settings(store: &ProfileStore, id: &str, revision: u64) -> Result<ProfileSettings, String> {
    let p = store.snapshot(id, revision)?;
    if !matches!(p.settings, ProfileSettings::Httpworkspace(_)) {
        return Err("所选记录不是HTTP集合".into());
    }
    Ok(p.settings)
}
pub fn save(
    store: &ProfileStore,
    id: Option<String>,
    revision: Option<u64>,
    name: String,
    document: serde_json::Value,
) -> Result<LibraryDocument, String> {
    let bytes = serde_json::to_vec(&document).map_err(|_| INVALID)?;
    validate_document_bytes(&bytes)?;
    let target = match (&id, revision) {
        (Some(id), Some(revision)) => settings(store, id, revision)?,
        (None, None) => ProfileSettings::Httpworkspace(HttpWorkspaceSettings {
            workspace_id: uuid::Uuid::new_v4().to_string(),
        }),
        _ => return Err("HTTP集合版本无效，请刷新后重试".into()),
    };
    let receipt = store.save(
        ProfileDraft {
            id,
            expected_revision: revision,
            name,
            settings: target,
        },
        CredentialChange::Replace(bytes),
    )?;
    let profile = receipt.profile.ok_or("HTTP集合保存结果不可用")?;
    Ok(LibraryDocument {
        id: profile.id,
        name: profile.name,
        revision: profile.revision,
        document,
        durability_confirmed: Some(receipt.durability_confirmed),
        cleanup_pending: receipt.cleanup_pending,
    })
}
pub fn load(store: &ProfileStore, id: &str, revision: u64) -> Result<LibraryDocument, String> {
    settings(store, id, revision)?;
    let result = store.resolve(id, revision)?;
    let bytes = result.secret.ok_or("HTTP集合安全文档不存在，请重新保存")?;
    validate_document_bytes(&bytes)?;
    store.snapshot(id, revision)?;
    Ok(LibraryDocument {
        id: result.profile.id,
        name: result.profile.name,
        revision,
        document: serde_json::from_slice(&bytes).map_err(|_| INVALID)?,
        durability_confirmed: None,
        cleanup_pending: store.list()?.cleanup_pending,
    })
}
pub fn remove(store: &ProfileStore, id: &str, revision: u64) -> Result<LibraryRemoval, String> {
    settings(store, id, revision)?;
    let receipt = store.remove(id, revision)?;
    Ok(LibraryRemoval {
        durability_confirmed: receipt.durability_confirmed,
        cleanup_pending: receipt.cleanup_pending,
    })
}
#[tauri::command]
pub async fn http_library_list(
    state: tauri::State<'_, LibraryStore>,
) -> Result<Vec<LibraryItem>, String> {
    let store = state.store()?;
    tokio::task::spawn_blocking(move || list(&store))
        .await
        .map_err(|_| "HTTP集合读取任务停止")?
}
#[tauri::command]
pub async fn http_library_load(
    state: tauri::State<'_, LibraryStore>,
    id: String,
    revision: u64,
) -> Result<LibraryDocument, String> {
    let store = state.store()?;
    tokio::task::spawn_blocking(move || load(&store, &id, revision))
        .await
        .map_err(|_| "HTTP集合读取任务停止")?
}
#[tauri::command]
pub async fn http_library_save(
    state: tauri::State<'_, LibraryStore>,
    id: Option<String>,
    revision: Option<u64>,
    name: String,
    document: serde_json::Value,
) -> Result<LibraryDocument, String> {
    let store = state.store()?;
    tokio::task::spawn_blocking(move || save(&store, id, revision, name, document))
        .await
        .map_err(|_| "HTTP集合保存任务停止")?
}
#[tauri::command]
pub async fn http_library_remove(
    state: tauri::State<'_, LibraryStore>,
    id: String,
    revision: u64,
) -> Result<LibraryRemoval, String> {
    let store = state.store()?;
    tokio::task::spawn_blocking(move || remove(&store, &id, revision))
        .await
        .map_err(|_| "HTTP集合删除任务停止")?
}
