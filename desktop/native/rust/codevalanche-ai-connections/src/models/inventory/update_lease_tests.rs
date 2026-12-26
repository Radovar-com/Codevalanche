#[cfg(feature = "qualification")]
fn lease_fixture() -> (tempfile::TempDir, Context) {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    let data = root.path().join("data");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&data).unwrap();
    let env = BTreeMap::from([
        ("HOME".into(), home.display().to_string()),
        ("USERPROFILE".into(), home.display().to_string()),
        ("PATH".into(), String::new()),
        ("APPDATA".into(), home.display().to_string()),
        ("LOCALAPPDATA".into(), home.display().to_string()),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), data.display().to_string()),
        ("CODEVALANCHE_ZCODE_CLI_PATH".into(), home.join("absent.cjs").display().to_string()),
    ]);
    let ctx = Context::new(data, env, 1_800_000_000_000, std::sync::Arc::new(Offline), std::sync::Arc::new(Offline)).unwrap();
    (root, ctx)
}

#[cfg(feature = "qualification")]
fn leave_old_record(ctx: &Context) {
    const LEGACY_LEASE_SCHEMA: &str = "codevalanche.cli-update.lease@1";
    let folder = ctx.user_data.join("harnesses/update-leases");
    std::fs::create_dir_all(&folder).unwrap();
    let record = serde_json::json!({
        "schema": LEGACY_LEASE_SCHEMA, "cliId": "claude",
        "leaseId": "a".repeat(64), "createdAt": "2025-01-01T00:00:00.000Z"
    });
    std::fs::write(folder.join("claude.json"), record.to_string()).unwrap();
    age_record(ctx);
}

#[cfg(feature = "qualification")]
fn age_record(ctx: &Context) {
    let path = ctx.user_data.join("harnesses/update-leases/claude.json");
    let past = std::time::SystemTime::now() - std::time::Duration::from_secs(86_400);
    std::fs::File::options().write(true).open(path).unwrap().set_modified(past).unwrap();
}

#[cfg(feature = "qualification")]
#[test]
fn abandoned_update_does_not_pin_inventory() {
    use super::{Cell, Entry};
    let (_root, ctx) = lease_fixture();
    leave_old_record(&ctx);
    let service = ModelsService::new();
    let cache = &service.inventory_cache;
    let prior = ctx.now_ms - 61_000;
    let inventory = serde_json::json!({"providers":[{"providerId":"obsolete-fixture"}]});
    let mut old = super::parts(&ctx, Some(&inventory));
    old.machine = "before-the-change".into();
    let entry = Entry {
        plan_rows: None,
        parts: Some(old),
        inventory, key: super::evidence::generation(&ctx),
        epoch: service.generation.load(super::Ordering::Acquire),
        live: true, landed: prior, full_at: prior, source: "observed", retry: None,
    };
    cache.cells.lock().unwrap().insert(ctx.user_data.clone(), Cell { entry: Some(entry), flight: false });
    let request = Request::new("GET", CACHE_INVENTORY_PATH, Value::Null);
    let response = cache.resolve(&service, &ctx, &request);
    assert_eq!(response.status, 200);
    let value: Value = serde_json::from_slice(&response.body).unwrap();
    let rows = value["inventory"]["providers"].as_array().unwrap();
    assert!(!rows.is_empty());
    assert!(rows.iter().all(|row| row["providerId"] != "obsolete-fixture"));
    let cells = cache.cells.lock().unwrap();
    let current = cells[&ctx.user_data].entry.as_ref().unwrap();
    assert!(ctx.user_data.join("harnesses/update-leases/claude.json").is_file());
    assert_eq!(current.landed, ctx.now_ms, "the current inventory was never checked");
    assert_eq!(current.full_at, ctx.now_ms, "the machine changed while the app was closed");
}

#[cfg(feature = "qualification")]
#[test]
fn an_abandoned_record_allows_the_next_update() {
    let (_root, ctx) = lease_fixture();
    leave_old_record(&ctx);
    let next = crate::qualification::UpdateLeaseGate::new();
    let old = next.inspect(&ctx, "claude").unwrap().unwrap();
    let codex = next.acquire(&ctx, "codex", false).unwrap();
    let id = next.acquire(&ctx, "claude", false).unwrap();
    assert_eq!(next.inspect(&ctx, "claude").unwrap(), Some(id.clone()));
    assert_ne!(old, id);
    assert!(next.release(&ctx, "claude", &old).is_err());
    assert_eq!(next.inspect(&ctx, "codex").unwrap(), Some(codex.clone()));
    next.release(&ctx, "claude", &id).unwrap();
    next.release(&ctx, "codex", &codex).unwrap();
}

#[cfg(feature = "qualification")]
#[test]
fn fresh_legacy_record_stays_exclusive_without_an_open_handle() {
    let (_root, ctx) = lease_fixture();
    leave_old_record(&ctx);
    let path = ctx.user_data.join("harnesses/update-leases/claude.json");
    std::fs::File::options().write(true).open(&path).unwrap()
        .set_modified(std::time::SystemTime::now()).unwrap();
    let before = std::fs::read(&path).unwrap();
    let gate = crate::qualification::UpdateLeaseGate::new();
    assert!(super::update_in_progress(&ctx));
    assert_eq!(gate.acquire(&ctx, "claude", false).unwrap_err(), "cli_update_busy");
    assert_eq!(gate.with_swap(&ctx, "claude", false, || Ok(())).unwrap_err(), "cli_update_busy");
    assert_eq!(std::fs::read(path).unwrap(), before);
}

#[cfg(feature = "qualification")]
#[test]
fn a_live_update_remains_exclusive() {
    let (_root, ctx) = lease_fixture();
    let active = crate::qualification::UpdateLeaseGate::new();
    let id = active.acquire(&ctx, "claude", false).unwrap();
    age_record(&ctx);
    let other = crate::qualification::UpdateLeaseGate::new();
    assert!(super::update_in_progress(&ctx));
    assert_eq!(other.acquire(&ctx, "claude", false).unwrap_err(), "cli_update_busy");
    assert_eq!(other.with_swap(&ctx, "claude", false, || Ok(())).unwrap_err(), "cli_update_busy");
    other.release(&ctx, "claude", &id).unwrap();
    assert!(!super::update_in_progress(&ctx));
    let next = active.acquire(&ctx, "claude", false).unwrap();
    active.release(&ctx, "claude", &next).unwrap();
}
