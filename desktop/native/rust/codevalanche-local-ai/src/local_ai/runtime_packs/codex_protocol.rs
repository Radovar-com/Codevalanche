use super::{canary_home_matches, json, Context, Path, Trial, Value};

pub(super) fn verify(
    isolated: &Context,
    executable: &Path,
    codex: &Path,
    descriptor: &Value,
    version_output: &[u8],
    trial: &mut Trial,
) -> Result<(), String> {
    if crate::trim_ecma(&String::from_utf8_lossy(version_output))
        != format!(
            "codex-cli {}",
            descriptor["engineVersion"].as_str().unwrap_or("")
        )
    {
        return Err("version_mismatch".into());
    }
    trial.next("initialize");
    let remaining = trial.remaining().as_millis() as u64;
    if remaining == 0 {
        return Err("timed_out".into());
    }
    let mut session =
        crate::codex_metadata::MetadataSession::start(isolated, executable, codex, remaining)?;
    let initialized = session.initialize_result();
    if !["userAgent", "codexHome", "platformFamily", "platformOs"]
        .iter()
        .all(|key| initialized[*key].as_str().is_some_and(|s| !s.is_empty()))
        || !initialized["codexHome"]
            .as_str()
            .is_some_and(|home| canary_home_matches(home, codex))
    {
        return Err("answer_invalid".into());
    }
    trial.next("model_list");
    match session.request(
        "model/list",
        json!({"limit":100,"cursor":null,"includeHidden":false}),
    ) {
        Ok(value) => {
            let rows = value
                .as_array()
                .or_else(|| value["models"].as_array())
                .or_else(|| value["data"].as_array())
                .ok_or("answer_invalid")?;
            if rows.iter().any(|row| {
                !row["id"]
                    .as_str()
                    .or_else(|| row["model"].as_str())
                    .is_some_and(|s| !s.is_empty() && s == crate::trim_ecma(s))
            }) {
                return Err("answer_invalid".into());
            }
            Ok(())
        }
        Err(code) => {
            if session
                .last_protocol_error_code()
                .is_some_and(|code| [401, 403].contains(&code))
            {
                Ok(())
            } else {
                Err(code)
            }
        }
    }
}
