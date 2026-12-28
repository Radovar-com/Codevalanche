//! The files this control plane leaves for its parent: `engine.lock`, the marker
//! that replaces it on a clean exit, and `engine.json`.
use super::{iso8601_utc_ms, now_ms, Config, ProcessIdentity, ENGINE_NAME};
use serde_json::{json, Value};
use std::{fs, path::Path};

/// What replaces engine.lock when this process ends on purpose — W3-F6.
///
/// A tombstone, never a lock: it carries the generation this process held, the
/// reason and the moment, and NOTHING that could be read as a grant. The
/// product's strict reader requires pid, port, token, startedAt, engineName,
/// script, processStartedAtMs, executable and executableIdentity, all of which
/// are absent here, so the file reads as "no lock" — the same answer deletion
/// gave — while `next_generation` can still advance past it.
pub(super) fn write_engine_lock_release_marker(
    config: &Config,
    identity: &ProcessIdentity,
) -> Result<(), String> {
    let marker = json!({
        "reclaimed": true,
        "reason": "engine_control_shutdown",
        "reclaimedAt": iso8601_utc_ms(now_ms().unwrap_or_default()),
        "generation": identity.generation,
    });
    write_text_durable(
        &config.engine_root.join("engine.lock"),
        &format!("{marker:#}"),
    )
}

/// Staleness marker only: previous lock's generation + 1 when readable, 1
/// otherwise. This native control plane is the sole product lock writer.
pub(super) fn next_generation(engine_root: &Path) -> u64 {
    let previous = fs::read_to_string(engine_root.join("engine.lock"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|value| value.get("generation")?.as_u64());
    previous.map(|value| value.saturating_add(1)).unwrap_or(1)
}

pub(super) fn write_private_text_durable(path: &Path, content: &str) -> Result<(), String> {
    #[cfg(unix)]
    {
        // The canonical private door stages at 0600 and publishes at 0600, so
        // an older lock created with the default mode does not keep it.
        codevalanche_fs_atomic::atomic::replace_private_file(path, content.as_bytes())
            .map_err(|error| format!("write_failed: {}: {error}", path.display()))
    }
    #[cfg(not(unix))]
    {
        write_text_durable(path, content)
    }
}

pub(super) fn write_engine_json(config: &Config) -> Result<(), String> {
    let document = json!({
        "name": ENGINE_NAME,
        "version": env!("CARGO_PKG_VERSION"),
        "baseUrl": format!("http://127.0.0.1:{}", config.port),
        "modelStoreRoot": config.model_store_root.to_string_lossy(),
        "managedBy": "Codevalanche",
        "externalProgramsInstalled": [],
        "updatedAt": iso8601_utc_ms(now_ms()?),
    });
    write_text_durable(&config.engine_root.join("engine.json"), &format!("{document:#}\n"))
}

fn write_text_durable(path: &Path, content: &str) -> Result<(), String> {
    codevalanche_fs_atomic::atomic::replace_file(path, content.as_bytes())
        .map_err(|error| format!("write_failed: {}: {error}", path.display()))
}
