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
