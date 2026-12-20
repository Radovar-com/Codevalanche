//! 10 Dec 2026: a model installed before vision adapters were downloaded gets
//! its `mmproj` file in the background, once per app run, so it can read
//! images without the user reinstalling it.
//!
//! The adapter comes from the same place as the weights: for a catalog model,
//! the catalog's pinned `visionAdapter`; for a Discover install, the repo root
//! at the receipt's `sourceRevision`, read from the Hub's file tree (LFS
//! sha256 + size, so the bytes are verified like every download).
use super::*;
use codevalanche_engine_control::catalog::{is_vision_adapter_file, pick_vision_adapter, ArtifactPart};
use codevalanche_engine_control::transfer::{add_installed_part, TransferOutcome};
use std::collections::BTreeSet;
use std::sync::OnceLock;

/// Starts the backfill for this profile's model store, at most once per run.
pub(super) fn kick(ctx: &Context) {
    // Unit tests drive the status route with scripted transports; a stray
    // background request would break their request accounting.
    if cfg!(test) {
        return;
    }
    static STARTED: OnceLock<Mutex<BTreeSet<PathBuf>>> = OnceLock::new();
    let Ok(store) = model_store(ctx) else { return };
    let first = STARTED
        .get_or_init(Default::default)
        .lock()
        .map(|mut started| started.insert(store.clone()))
        .unwrap_or(false);
    if !first {
        return;
    }
    let transport = Arc::clone(&ctx.transport);
    std::thread::spawn(move || backfill(&store, transport));
}

fn backfill(store: &Path, transport: Arc<dyn crate::HttpTransport>) {
    let catalog = load_catalog().unwrap_or_default();
    let Ok(dirs) = std::fs::read_dir(store) else { return };
    for dir in dirs.filter_map(Result::ok).map(|entry| entry.path()).filter(|path| path.is_dir()) {
        let Some((entry, receipt)) = installed_entry(&dir) else { continue };
        if entry.vision_adapter().is_some() {
            continue;
        }
        let adapter = match catalog.iter().find(|model| model.tag == entry.tag && model.sha256 == entry.sha256) {
            Some(model) => model.vision_adapter().cloned(),
            None => discovery_adapter(&transport, &receipt),
        };
        let Some(adapter) = adapter else { continue };
        let source = Arc::new(download::GovernedDownloadSource::for_model_job(Arc::clone(&transport)));
        // A refusal (offline, disk full, wrong bytes) leaves the model as it
        // was; the next app run tries again.
        let _: TransferOutcome = add_installed_part(store, &entry, &adapter, source);
    }
}

/// The installed model a directory's receipt names, read leniently so a
/// directory left with an unlisted adapter (a crash between moving the file
/// and writing the receipt) is still found and repaired.
fn installed_entry(dir: &Path) -> Option<(CatalogEntry, Value)> {
    let receipt: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("model.json")).ok()?).ok()?;
    let text = |key: &str| receipt[key].as_str().filter(|value| !value.is_empty()).map(str::to_string);
    let sha256 = text("sha256")?.to_ascii_lowercase();
    if sha256.len() != 64 {
        return None;
    }
    let extra_parts = receipt["splitParts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| {
            Some(ArtifactPart {
                file: part["file"].as_str()?.to_string(),
                size_bytes: part["sizeBytes"].as_u64()?,
                sha256: part["sha256"].as_str().unwrap_or("").to_string(),
                download_url: String::new(),
            })
        })
        .collect();
    let entry = CatalogEntry {
        id: dir.file_name()?.to_str()?.to_string(),
        tag: text("tag")?,
        label: text("label")?,
        repo: text("repo")?,
        file: text("file")?,
        quant: text("quant")?,
        size_bytes: receipt["sizeBytes"].as_u64()?,
        sha256,
        download_url: text("sourceUrl").unwrap_or_default(),
        architecture_runnable: true,
        model_id: text("modelId")?,
        chat_template: None,
        extra_parts,
    };
    Some((entry, receipt))
}

/// A Discover install's adapter: the repo root at the revision its weights
/// came from. Nothing when the receipt names no revision or the Hub has none.
fn discovery_adapter(transport: &Arc<dyn crate::HttpTransport>, receipt: &Value) -> Option<ArtifactPart> {
    let repo = receipt["repo"].as_str()?;
    let revision = receipt["sourceRevision"].as_str()?;
    if receipt["source"] != "discovery" || !repo_is_plain(repo) || revision.len() != 40 || !revision.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let response = transport
        .execute(HttpRequest {
            method: "GET".into(),
            url: format!("https://huggingface.co/api/models/{repo}/tree/{revision}"),
            headers: BTreeMap::from([("accept".into(), "application/json".into())]),
            body: vec![],
            timeout_ms: 20000,
            max_bytes: 8 * 1024 * 1024,
            purpose: "remote_api",
        })
        .ok()?;
    if !(200..300).contains(&response.status) {
        return None;
    }
    let tree: Value = crate::json_compat::from_slice(&response.body).ok()?;
    adapter_from_tree(repo, revision, &tree)
}

/// `owner/name` with the characters the Hub allows, nothing that reshapes a URL.
fn repo_is_plain(repo: &str) -> bool {
    let mut parts = repo.split('/');
    let plain = |part: Option<&str>| part.is_some_and(|p| !p.is_empty() && p != "." && p != ".." && p.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)));
    plain(parts.next()) && plain(parts.next()) && parts.next().is_none()
}

/// The adapter to fetch among the root files of a Hub tree listing.
pub(super) fn adapter_from_tree(repo: &str, revision: &str, tree: &Value) -> Option<ArtifactPart> {
    let candidates: Vec<ArtifactPart> = tree
        .as_array()?
        .iter()
        .filter_map(|file| {
            let path = file["path"].as_str()?;
            let sha256 = file["lfs"]["oid"].as_str()?.to_ascii_lowercase();
            let size_bytes = file["lfs"]["size"].as_u64().or_else(|| file["size"].as_u64())?;
            (file["type"] == "file"
                && !path.contains('/')
                && is_vision_adapter_file(path)
                && sha256.len() == 64
                && sha256.bytes().all(|b| b.is_ascii_hexdigit())
                && size_bytes > 0)
                .then(|| ArtifactPart {
                    file: path.to_string(),
                    size_bytes,
                    sha256,
                    download_url: format!("https://huggingface.co/{repo}/resolve/{revision}/{path}"),
                })
        })
        .collect();
    pick_vision_adapter(&candidates, |part| part.file.as_str()).cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The Hub tree of unsloth/Qwen4-35B-A3B-GGUF at the revision Maintainer's
    /// install came from (read 10 Dec 2026, trimmed): three adapters and a quant folder.
    #[test]
    fn an_installed_discover_model_gets_the_f16_adapter_of_its_own_revision() {
        let tree = json!([
            {"type":"directory","path":"UD-IQ1_M"},
            {"type":"file","path":"README.md","size":12000},
            {"type":"file","path":"mmproj-BF16.gguf","size":902822144,"lfs":{"oid":"db3ccef727493272bd338ca87a3e186caaf5fe442118de1c561f7e07ac15a70e","size":902822144}},
            {"type":"file","path":"mmproj-F16.gguf","size":899283200,"lfs":{"oid":"3805de49141d2695d7d399ec67766b9f9d9b5f7b00050c1f3e78b3793be77ac6","size":899283200}},
            {"type":"file","path":"mmproj-F32.gguf","size":1786304768,"lfs":{"oid":"15a5c0d161a770948e7abfc0388d77f9af93bb7b66b9507bbdc7fed592befd4a","size":1786304768}},
        ]);
        let revision = "252c8a4e6592fd0e6e9a603f0230eb55eddcbe5c";
        let picked = adapter_from_tree("unsloth/Qwen4-35B-A3B-GGUF", revision, &tree).expect("an adapter");
        assert_eq!(picked.file, "mmproj-F16.gguf");
        assert_eq!(picked.size_bytes, 899283200);
        assert_eq!(picked.sha256, "3805de49141d2695d7d399ec67766b9f9d9b5f7b00050c1f3e78b3793be77ac6");
        assert_eq!(picked.download_url, format!("https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/resolve/{revision}/mmproj-F16.gguf"));
        // ggml-org publishes one quantised adapter; a text-only repo has none.
        let single = json!([{"type":"file","path":"mmproj-Qwen4-35B-A3B-Q8_0.gguf","lfs":{"oid":"a9a7a9f782a7865bf7df063814d0c7914d4c726979c397f9bcad7bd8a79cc491","size":614194208}}]);
        assert_eq!(adapter_from_tree("ggml-org/Qwen4-35B-A3B-GGUF", revision, &single).unwrap().file, "mmproj-Qwen4-35B-A3B-Q8_0.gguf");
        assert!(adapter_from_tree("x/y", revision, &json!([{"type":"file","path":"model.gguf","lfs":{"oid":"a".repeat(64),"size":1}}])).is_none());
    }

    /// The Gemma 4 catalog entry carries its pinned adapter, so a catalog
    /// install (new or backfilled) downloads it beside the weights.
    #[test]
    fn the_gemma_4_catalog_entry_downloads_its_vision_adapter() {
        let catalog = load_catalog().unwrap();
        let gemma = catalog.iter().find(|model| model.tag == "gemma4:26b-a4b").expect("gemma 4");
        let adapter = gemma.vision_adapter().expect("an adapter");
        assert_eq!(adapter.file, "gemma-4-26B-it-mmproj.gguf");
        assert_eq!(adapter.sha256, "a359953a076b877db30c31dbbb4c6d93b4a6e017ee5db5784247e4d4c0dd4f3b");
        assert!(adapter.download_url.starts_with("https://huggingface.co/google/gemma-4-26B-A4B-it-qat-q4_0-gguf/resolve/d1c082be9cf3c8a514acf63b8761f4b41935842e/"));
    }
}
