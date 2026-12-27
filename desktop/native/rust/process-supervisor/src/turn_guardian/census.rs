//! The processes this guardian started that still exist.
use super::*;

pub(super) fn children() -> Result<Vec<libc::pid_t>, String> {
    let own = std::process::id();
    let mut children = Vec::new();
    for entry in fs::read_dir("/proc").map_err(|_| "guardian_child_census_failed")? {
        let entry = entry.map_err(|_| "guardian_child_census_failed")?;
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|s| s.parse::<libc::pid_t>().ok())
        else {
            continue;
        };
        let text = match fs::read_to_string(entry.path().join("stat")) {
            Ok(text) => text,
            Err(e)
                if [
                    std::io::ErrorKind::NotFound,
                    std::io::ErrorKind::PermissionDenied,
                ]
                .contains(&e.kind()) =>
            {
                continue
            }
            Err(_) => return Err("guardian_child_census_failed".into()),
        };
        let Some(end) = text.rfind(')') else { continue };
        if text[end + 1..]
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u32>().ok())
            == Some(own)
        {
            children.push(pid);
        }
    }
    Ok(children)
}

/// Closes in `record` the attempts a power cut left armed. The guardian that would have closed them died with
/// everything it watched, so nobody else ever did, and every later turn in that folder was refused. A dead guardian alone proves nothing: what it
/// started may live on. Another boot does. `arm` checked the owner's birth in the guardian's own boot, and no
/// process of that boot exists in this one.
pub(super) fn close_attempts_of_an_earlier_boot(record: &mut Value) -> Result<(), String> {
    let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").map_err(|_| "guardian_owner_identity_unavailable")?;
    let armed_in = record["owner"]["birth"].as_str().and_then(|birth| birth.strip_prefix("linux:")?.split(':').next()).unwrap_or("");
    if !uuid(armed_in) || !uuid(boot.trim()) || armed_in == boot.trim() {
        return Ok(());
    }
    for attempt in record["attempts"].as_array_mut().into_iter().flatten().filter(|attempt| attempt["phase"] == "armed") {
        attempt["phase"] = json!("closed");
    }
    Ok(())
}
