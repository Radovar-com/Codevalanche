//! Composing Missions v2 at boot (moved out of `missions.rs`, Ș5 28 Nov 2026).
//! The `native.missions-v2` line says what each step cost: 1.5-3.1 s passed
//! between the journal and this line on a copy of a real profile.
use super::*;

impl ShellPorts {
    pub fn new(runtime: Arc<NativeRuntime>, base: ProjectsContext) -> Self {
        Self { runtime, base, checkout_settings_path: None, turn_errors: Mutex::default(), changed: Mutex::default() }
    }
}

fn compose_ports(
    values: &BTreeMap<String, String>,
    runtime: Arc<NativeRuntime>,
    base: ProjectsContext,
) -> Arc<ShellPorts> {
    let mut ports = ShellPorts::new(runtime, base);
    ports.checkout_settings_path = codevalanche_projects::git::settings_path_from_launch(values).map(str::to_owned);
    Arc::new(ports)
}

pub fn compose_over(values: &BTreeMap<String, String>, runtime: Arc<NativeRuntime>) -> bool {
    // RV2b N1: known before the flag check, so a Missions store left on disk
    // still vetoes restart resumes when Missions is off or fails to start.
    let _ = MISSIONS_STORE_SEEN.set(crate::native_composition::agents_owners_quota::user_data(values).map(|profile| restore::store_seen(&database_path(&profile))).unwrap_or(true));
    if values.get(FLAG).map(String::as_str) != Some("1") {
        return false;
    }
    if ENGINE.get().is_some() {
        return true;
    }
    let env: HashMap<&str, &str> = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let Some(mut base) = crate::native_route_extensions::agents::base_context(&env) else { return false };
    base.authorization = Some(Arc::new(crate::native_composition::projects_owners::LocalDevWorkspaceAuthorization));
    let Some(profile) = crate::native_composition::agents_owners_quota::user_data(values) else { return false };
    // Ș5, 28 Nov 2026: what each step of composing Missions costs on the boot
    // path (1.5-3.1 s between the journal and this line on a real profile).
    let step = std::time::Instant::now();
    let mut cost = serde_json::Map::new();
    let options = codevalanche_store::StoreOptions::default();
    let opened = codevalanche_store::Store::open_with_pre_migration_observer(
        database_path(&profile),
        options,
        crate::commands::authorities::update_migration_provenance::capture,
    );
    cost.insert("storeOpenMs".into(), json!(step.elapsed().as_millis() as u64));
    if let Ok((_, report)) = &opened {
        cost.insert("backupTaken".into(), json!(report.backup_taken.is_some()));
        cost.insert("migrationsApplied".into(), json!(report.migrations_applied));
    }
    let store = match opened {
        Ok((store, report)) => {
            if let Some(hold) = &report.migration_hold {
                crate::logging::boot_event("native.missions-v2", "migration_held", Some(json!({"code": hold.code.message_key()})));
            }
            let _ = MIGRATION_HOLD.set(report.migration_hold.as_ref().map(migration_hold_view).unwrap_or(Value::Null));
            match MissionsStore::after_open(Arc::new(store), &report) {
                Ok(missions) => missions,
                Err(error) => {
                    crate::logging::boot_event("native.missions-v2", "restore_failed", Some(json!({"errorCode": error.code})));
                    return false;
                }
            }
        }
        Err(error) => {
            crate::logging::boot_event("native.missions-v2", "unavailable", Some(json!({"errorCode": error.to_string()})));
            return false;
        }
    };
    let step = std::time::Instant::now();
    let ports = compose_ports(values, runtime, base);
    let _ = PORTS.set(ports.clone());
    if let Some(owners) = crate::native_composition::shared_owners::ShellOwners::from_values(values) {
        let _ = OWNERS.set(owners);
    }
    cost.insert("portsMs".into(), json!(step.elapsed().as_millis() as u64));
    let step = std::time::Instant::now();
    // n10 S3: the git guard's approval channel, on this database.
    crate::native_composition::missions_approvals::start(&store, Some(profile.join(".state-notifications")));
    cost.insert("approvalsMs".into(), json!(step.elapsed().as_millis() as u64));
    let step = std::time::Instant::now();
    install(Missions::new(store, ports));
    cost.insert("missionsMs".into(), json!(step.elapsed().as_millis() as u64));
    crate::logging::boot_event("native.missions-v2", "ok", Some(Value::Object(cost)));
    true
}

#[cfg(test)]
#[path = "missions_checkout_settings_tests.rs"]
mod checkout_settings_tests;
