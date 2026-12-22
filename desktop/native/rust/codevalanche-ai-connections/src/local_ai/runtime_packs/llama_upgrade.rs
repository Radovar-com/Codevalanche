//! Which llama.cpp activation a start uses: the pinned or channel revision, an
//! upgrade past an older one, or the last verified one on this PC.
use super::*;

/// 1.1.79.1 (Maintainer, 6 Dec 2026: "facem sa se instaleze"): after an app update
/// a PC that already used the local engine still points at the older llama
/// pack revision, which the new pinned descriptor no longer verifies, so every
/// local model refused to start until the user found the install button.
/// True when `pointer` is an activation of an OLDER revision of the pinned pack:
/// a PC that never installed the engine (no pointer) is never sent a download.
pub fn llama_pointer_is_stale(pointer: &Value, pinned: &Value) -> bool {
    let older = |p: &Value| p["packRevision"].as_u64().filter(|n| *n > 0);
    pointer["packId"] == LLAMA_PACK
        && matches!((older(pointer), older(pinned)), (Some(active), Some(pin)) if active < pin)
}

/// Installs the pinned llama pack when the active one is an older revision (see
/// [`llama_pointer_is_stale`]), through the same verified install as the
/// "Install" button. True only when it installed now; any refusal leaves the
/// state as it was and the caller reports the missing runtime as before.
pub fn upgrade_stale_llama(ctx: &Context) -> bool {
    channel::refresh(ctx);
    if restore_previous_llama(ctx) {return true;}
    if !llama_upgrade_pending(ctx) {
        return false;
    }
    match RuntimePackService::new().install(ctx, LLAMA_PACK, None) {
        Ok(_) => true,
        // Settings' Install (or another start) is installing it right now: wait
        // for that one instead of refusing this start.
        Err(error) if error.code == "runtime_pack_busy" => {
            let key = (ctx.user_data.clone(), LLAMA_PACK.to_string());
            let deadline = std::time::Instant::now() + Duration::from_secs(600);
            while std::time::Instant::now() < deadline
                && shared_flights().lock().map(|flights| flights.contains(&key)).unwrap_or(false)
            {
                std::thread::sleep(Duration::from_millis(250));
            }
            packs::resolve_active(ctx, LLAMA_PACK).is_ok()
        }
        Err(_) => false,
    }
}

/// 6 Dec 2026 (1.1.79.2, Neon): after the upgrade, the older llama revisions
/// (r1, r2: about 40 MB each) stayed on disk for good. Each one below `pinned`
/// is removed; one still open by a running engine refuses and stays for the
/// next upgrade. Only this pack's own `-r<n>` folders are ever touched.
pub(crate) fn retire_older_llama_payloads(payloads: &Path, pinned: u64) -> Vec<String> {
    let prefix = format!("{LLAMA_PACK}-r");
    let mut retired = Vec::new();
    for entry in fs::read_dir(payloads).into_iter().flatten().filter_map(Result::ok) {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(revision) = name.strip_prefix(&prefix).and_then(|n| n.parse::<u64>().ok()) else { continue };
        let is_dir = entry.file_type().is_ok_and(|kind| kind.is_dir() && !kind.is_symlink());
        if revision < pinned && is_dir && fs::remove_dir_all(entry.path()).is_ok() {
            retired.push(name);
        }
    }
    retired.sort();
    retired
}

/// Recovery is limited to the last verified activation on this PC. Never
/// accept a lower revision from the network or overwrite a concurrent swap.
pub(super) fn restore_previous_llama(ctx: &Context) -> bool {
    if packs::resolve_active(ctx, LLAMA_PACK).is_ok() {return false;}
    let shared=shared_flights();
    let Ok(flights)=shared.lock() else { return false };
    if flights.contains(&(ctx.user_data.clone(), LLAMA_PACK.to_owned())) {return false;}
    let dir=ctx.user_data.join("runtime-packs");
    let path=dir.join(format!("active-{LLAMA_PACK}.json"));
    let Ok(Some(active))=storage::read_json(&path) else {return false};
    let Ok(Some(old))=storage::read_json(&dir.join(format!("previous-{LLAMA_PACK}.json"))) else {return false};
    if active["packId"]!=LLAMA_PACK || active["packRevision"].as_u64() <= old["packRevision"].as_u64()
        || packs::validate_pointer(ctx, LLAMA_PACK, &old).is_err()
        || storage::read_json(&path).ok().flatten()!=Some(active) {return false;}
    storage::write_json_atomic(&path,&old).is_ok()
}
/// True when the active llama pack is an older revision of the pinned one (an
/// app update moved past it): a start upgrades it instead of refusing (412).
pub fn llama_upgrade_pending(ctx: &Context) -> bool {
    if channel::pending(ctx) { return true; }
    if packs::resolve_active(ctx, LLAMA_PACK).is_ok() {
        return false;
    }
    let pointer = storage::read_json(&ctx.user_data.join("runtime-packs").join(format!("active-{LLAMA_PACK}.json")));
    if let Ok(Some(ref active))=pointer {
        if active["packRevision"].as_u64().unwrap_or(0) >= 4 &&
           storage::read_json(&ctx.user_data.join("runtime-packs").join(format!("previous-{LLAMA_PACK}.json")))
              .ok().flatten().is_some_and(|old| packs::validate_pointer(ctx, LLAMA_PACK, &old).is_ok()) {return true;}
    }
    matches!((pointer, packs::descriptor(LLAMA_PACK)), (Ok(Some(pointer)), Ok(pinned)) if llama_pointer_is_stale(&pointer, &pinned))
}
