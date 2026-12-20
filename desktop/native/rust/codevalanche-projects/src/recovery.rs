//! Durable session recovery. Agent execution is supplied in-process by its owner.
#[path = "recovery_api.rs"]
mod api;
#[path = "recovery_lock.rs"]
mod lock;
pub use api::{
    continue_session, end_session, read_plan, read_selection, save_snapshot, InventoryScope,
    RecoveryHost, RecoveryStopReceipt, RunProcessRef, RunStopOutcome, StopInventory,
};
#[path = "recovery_process.rs"]
mod process;
#[path = "recovery_report.rs"]
mod report;
#[path = "recovery_snapshot.rs"]
mod snapshot;
pub use process::{process_alive, process_fingerprint, process_matches, process_started_at_ms};
pub use report::{build_plan, build_report, locale_compare, resume_plan, status_at_rest};
pub use snapshot::{canonical_json, normalize_snapshot, RecoveryStore};

use crate::{fs, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub fn resume_once(
    ctx: &ProjectsContext,
    run_id: &str,
    token: &str,
    perform: impl FnOnce() -> ProjectsResult<Value>,
) -> ProjectsResult<Value> {
    let mut hash = Sha256::new();
    hash.update(run_id);
    hash.update([0]);
    hash.update(token);
    let entry = ctx
        .profile_dir
        .join("session-recovery/resume-ledger")
        .join(format!("{:x}.json", hash.finalize()));
    let claimed_at = ctx.timestamp()?;
    let claim = {
        let _guard = lock::acquire(
            &entry.with_extension("json.lock"),
            "codevalanche_resume_ledger_lock_held",
        )?;
        if entry.exists() {
            match fs::read_json(&entry) {
                Ok(v)
                    if v["v"] == 1
                        && v["claimedAt"].is_string()
                        && v["state"] == "completed"
                        && v["settledAt"].is_string() =>
                {
                    Some(json!({"state":"already_performed","result":v["result"]}))
                }
                Ok(v) if v["v"] == 1 && v["claimedAt"].is_string() && v["state"] == "claimed" => {
                    Some(json!({"state":"uncertain","claimedAt":v["claimedAt"]}))
                }
                _ => Some(json!({"state":"uncertain","claimedAt":""})),
            }
        } else {
            fs::write_json(
                &entry,
                &json!({"v":1,"state":"claimed","claimedAt":claimed_at}),
            )?;
            None
        }
    };
    if let Some(result) = claim {
        return Ok(result);
    }
    // A rejected or lost completion deliberately retains the durable claim.
    let result = perform()?;
    if result.get("ok") == Some(&Value::Bool(false)) {
        return Err(ProjectsError::new(
            409,
            "resume_refused",
            result["error"].as_str().unwrap_or("resume_refused"),
        ));
    }
    let _guard = lock::acquire(
        &entry.with_extension("json.lock"),
        "codevalanche_resume_ledger_lock_held",
    )?;
    let stored = fs::read_json(&entry)?;
    if stored["state"] != "claimed" || stored["claimedAt"] != claimed_at {
        return Err(ProjectsError::new(
            409,
            "resume_claim_mismatch",
            "codevalanche_resume_settlement_claim_mismatch",
        ));
    }
    fs::write_json(
        &entry,
        &json!({"v":1,"state":"completed","claimedAt":claimed_at,"settledAt":ctx.timestamp()?,"result":result}),
    )?;
    Ok(json!({"state":"performed","result":result}))
}
