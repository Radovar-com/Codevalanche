//! Public model list. The runtime has already selected each advertised window.
use crate::catalog::CatalogEntry;
use serde::Serialize;

const LIST: &str = "list";
const MODEL: &str = "model";
const OWNER: &str = "creator-local";
const CREATED: u64 = 0;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdvertisedWindow {
    pub context_window_tokens: u64,
    pub kv_cache_type: String,
}

#[derive(Serialize)]
pub struct AdvertisedModel<'a> {
    pub id: &'a str,
    pub label: &'a str,
    pub object: &'static str,
    pub created: u64,
    pub owned_by: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codevalanche: Option<AdvertisedWindow>,
}

#[derive(Serialize)]
pub struct ModelList<'a> {
    pub object: &'static str,
    pub data: Vec<AdvertisedModel<'a>>,
}

pub fn list<'a>(
    entries: &[&'a CatalogEntry],
    windows: Vec<Option<(u64, String)>>,
) -> ModelList<'a> {
    let data = entries
        .iter()
        .copied()
        .zip(windows)
        .map(|(entry, window)| AdvertisedModel {
            id: &entry.tag,
            label: &entry.label,
            object: MODEL,
            created: CREATED,
            owned_by: OWNER,
            codevalanche: window.map(|(context_window_tokens, kv_cache_type)| AdvertisedWindow {
                context_window_tokens,
                kv_cache_type,
            }),
        })
        .collect();
    ModelList { object: LIST, data }
}
