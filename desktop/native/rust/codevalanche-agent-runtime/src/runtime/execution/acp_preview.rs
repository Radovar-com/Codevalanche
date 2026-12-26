//! The words shown for a command asked over ACP.
use super::*;

/// What an ACP approval card shows for the tool's input: the command itself
/// when the agent names one (`command`, Antigravity's `CommandLine`, `cmd`, in
/// any casing, as text or as argv), else the file it edits, else the input as JSON. Before this the
/// card showed `{"CommandLine":"node test.js",...}` (21 Nov 2026 probe).
pub(crate) fn acp_command_preview(raw: &Value) -> String {
    if let Value::String(text) = raw {
        return text.clone();
    }
    if let Some(fields) = raw.as_object() {
        for wanted in ["command", "commandline", "cmd"] {
            let found = fields.iter().find(|(key, _)| key.to_ascii_lowercase() == wanted).map(|(_, value)| value);
            match found {
                Some(Value::String(text)) if !text.trim().is_empty() => return text.clone(),
                Some(Value::Array(parts)) if !parts.is_empty() && parts.iter().all(Value::is_string) => {
                    return parts.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" ");
                }
                _ => {}
            }
        }
        // A file edit names its file (Antigravity sent {"Path":"calc.js","Replacement":...}
        // and the card showed that JSON whole, 1.1.72.18 probe).
        for wanted in ["path", "filepath", "targetfile", "absolutepath", "file", "url"] {
            let found = fields.iter().find(|(key, _)| key.to_ascii_lowercase().replace('_', "") == wanted).map(|(_, value)| value);
            if let Some(Value::String(text)) = found {
                if !text.trim().is_empty() {
                    return text.clone();
                }
            }
        }
    }
    raw.to_string()
}

/// A command or file field alone cannot describe a tool with other targets.
pub(super) fn compact_input(kind: Option<&str>, title: &str, raw: &Value) -> bool {
    if title.trim_start().starts_with("mcp__") {
        return false;
    }
    let Some(fields) = raw.as_object() else {
        return kind == Some("execute") && raw.is_string();
    };
    !fields.is_empty() && fields.keys().all(|key| {
        let key = key.to_ascii_lowercase().replace('_', "");
        match kind {
            Some("execute") => matches!(key.as_str(), "command" | "cmd" | "commandline" |
                "cwd" | "workdir" | "workingdirectory" | "waitmsbeforeasync" | "toolsummary" | "description"),
            Some("edit") => matches!(key.as_str(), "path" | "filepath" | "targetfile" | "absolutepath" |
                "file" | "content" | "replacement" | "oldstring" | "newstring" | "description"),
            _ => false,
        }
    })
}
