//! The loaded window wins. Preview inactive entries with a single settings
//! document and hardware sample, on the caller's scoped environment.
use crate::catalog::CatalogEntry;
use crate::runtime::{ModelPreview, RuntimeSupervisor};
use crate::store::ModelInventory;

pub(crate) fn listing<'a>(
    catalog: &'a [CatalogEntry],
    store_entries: &'a [CatalogEntry],
) -> Vec<&'a CatalogEntry> {
    let tags: std::collections::HashSet<_> = catalog.iter().map(|m| m.tag.as_str()).collect();
    catalog.iter().chain(store_entries.iter().filter(|m| !tags.contains(m.tag.as_str()))).collect()
}

pub(crate) fn advertised_all(
    runtime: &RuntimeSupervisor,
    entries: &[&CatalogEntry],
    inventory: &ModelInventory<'_>,
) -> Vec<Option<(u64, String)>> {
    let preview = std::cell::OnceCell::new();
    entries.iter().map(|entry| {
        runtime.loaded_context_for(&entry.tag).or_else(|| {
            let preview = preview.get_or_init(ModelPreview::capture).as_ref()?;
            preview.window_at(entry, inventory.root(), &inventory.preview_path(entry)?)
        })
    }).collect()
}
