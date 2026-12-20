//! The journal records the native workspace diff; this is not a verification grant.
use codevalanche_deepseek_launcher::trim_js;
use serde_json::{json, Value};
use std::collections::HashSet;
#[derive(Default)]
struct Paths {
    list: Vec<String>,
    seen: HashSet<String>,
}
impl Paths {
    fn add(&mut self, s: String) {
        if self.seen.insert(s.clone()) {
            self.list.push(s)
        }
    }
}
pub fn decode_git_path(value: &str) -> Option<String> {
    if !value.starts_with('"') {
        return (!value.ends_with('"')).then(|| value.to_owned());
    }
    if value.len() < 2 || !value.ends_with('"') {
        return None;
    }
    let mut chars = value[1..value.len() - 1].chars().peekable();
    let mut bytes = Vec::new();
    while let Some(c) = chars.next() {
        if c != '\\' {
            let mut buf = [0; 4];
            bytes.extend(c.encode_utf8(&mut buf).as_bytes());
            continue;
        }
        let escaped = chars.next()?;
        let byte = match escaped {
            'a' => 7,
            'b' => 8,
            't' => 9,
            'n' => 10,
            'v' => 11,
            'f' => 12,
            'r' => 13,
            '"' => 34,
            '\\' => 92,
            '0'..='7' => {
                let mut digits = escaped.to_string();
                for _ in 0..2 {
                    if chars.peek().is_some_and(|c| matches!(c, '0'..='7')) {
                        digits.push(chars.next().unwrap());
                    } else {
                        break;
                    }
                }
                u8::from_str_radix(&digits, 8).ok()?
            }
            _ => return None,
        };
        bytes.push(byte);
    }
    let text = String::from_utf8(bytes).ok()?;
    (!text.contains('\0')).then_some(text)
}
fn path_token(raw: &str) -> Option<String> {
    let trimmed = trim_js(raw);
    if !trimmed.starts_with('"') {
        return Some(trim_js(raw.split('\t').next().unwrap_or("")).into());
    }
    let mut escaped = false;
    for (i, c) in trimmed.char_indices().skip(1) {
        if escaped {
            escaped = false;
            continue;
        }
        if c == '\\' {
            escaped = true;
            continue;
        }
        if c == '"' {
            let suffix = &trimmed[i + 1..];
            return (suffix.is_empty() || suffix.starts_with('\t'))
                .then(|| trimmed[..i + 1].into());
        }
    }
    None
}
fn add_path(paths: &mut Paths, raw: &str, strip: bool) -> bool {
    let Some(token) = path_token(raw) else {
        return false;
    };
    if token.is_empty() || token == "/dev/null" {
        return true;
    }
    let Some(decoded) = decode_git_path(&token) else {
        return false;
    };
    if decoded == "/dev/null" {
        return true;
    }
    let mut normalized = decoded.replace('\\', "/");
    if normalized.starts_with("./") {
        normalized = normalized[1..].trim_start_matches('/').into();
    }
    let path = if strip {
        match normalized.find('/') {
            Some(i) if i + 1 < normalized.len() => &normalized[i + 1..],
            _ => &normalized,
        }
    } else {
        &normalized
    };
    let path = trim_js(path);
    if !path.is_empty() {
        paths.add(path.into())
    }
    true
}
fn header_tokens(header: &str) -> Option<Vec<String>> {
    if header.starts_with("a/") {
        for (boundary, _) in header.match_indices(" b/") {
            if header[2..boundary] == header[boundary + 3..] {
                return Some(vec![
                    header[..boundary].into(),
                    header[boundary + 1..].into(),
                ]);
            }
        }
    }
    let chars: Vec<char> = header.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        while chars.get(i).is_some_and(|c| c.is_whitespace()) {
            i += 1
        }
        if i >= chars.len() {
            break;
        }
        let start = i;
        if chars[i] != '"' {
            while chars.get(i).is_some_and(|c| !c.is_whitespace()) {
                i += 1
            }
            out.push(chars[start..i].iter().collect());
            continue;
        }
        i += 1;
        let mut closed = false;
        while i < chars.len() {
            let c = chars[i];
            if c == '\\' {
                i += 2;
                continue;
            }
            i += 1;
            if c == '"' {
                closed = true;
                break;
            }
        }
        if !closed || chars.get(i).is_some_and(|c| !c.is_whitespace()) {
            return None;
        }
        out.push(chars[start..i].iter().collect());
    }
    Some(out)
}
pub fn parse_paths(diff: &str) -> Value {
    let mut paths = Paths::default();
    let mut provisional: Option<Paths> = None;
    let mut named = false;
    let mut hunk: Option<(f64, f64)> = None;
    let counts = regex::Regex::new(r"^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@").unwrap();
    let invalid =
        |p: &Paths| json!({"ok":false,"paths":p.list,"error":"invalid_git_path_encoding"});
    for line in diff.split('\n').map(|s| s.strip_suffix('\r').unwrap_or(s)) {
        if let Some(header) = line.strip_prefix("diff --git ") {
            if !named {
                if let Some(old) = provisional.take() {
                    for path in old.list {
                        paths.add(path)
                    }
                }
            }
            provisional = None;
            named = false;
            hunk = None;
            let Some(tokens) = header_tokens(header) else {
                return invalid(&paths);
            };
            if tokens.len() > 2 {
                provisional = Some(Paths::default())
            }
            let target = provisional.as_mut().unwrap_or(&mut paths);
            for token in tokens {
                if !add_path(target, &token, true) {
                    return invalid(&paths);
                }
            }
            continue;
        }
        if let Some((old, new)) = hunk.as_mut() {
            let consumed = if line.starts_with('\\') {
                true
            } else if line.is_empty() || line.starts_with(' ') {
                *old -= 1.;
                *new -= 1.;
                true
            } else if line.starts_with('-') {
                *old -= 1.;
                true
            } else if line.starts_with('+') {
                *new -= 1.;
                true
            } else {
                false
            };
            if consumed {
                if *old <= 0. && *new <= 0. {
                    hunk = None
                }
                continue;
            }
            hunk = None;
        }
        if let Some(c) = counts.captures(line) {
            let old = c
                .get(1)
                .map(|s| s.as_str().parse::<f64>().unwrap_or(f64::INFINITY))
                .unwrap_or(1.);
            let new = c
                .get(2)
                .map(|s| s.as_str().parse::<f64>().unwrap_or(f64::INFINITY))
                .unwrap_or(1.);
            hunk = if old <= 0. && new <= 0. {
                None
            } else {
                Some((old, new))
            };
            continue;
        }
        if line.starts_with("+++ ") || line.starts_with("--- ") {
            named = true;
            if !add_path(&mut paths, &line[4..], true) {
                return invalid(&paths);
            }
            continue;
        }
        for prefix in ["rename to ", "rename from ", "copy to ", "copy from "] {
            if let Some(path) = line.strip_prefix(prefix) {
                named = true;
                if !add_path(&mut paths, path, false) {
                    return invalid(&paths);
                }
                break;
            }
        }
    }
    if !named {
        if let Some(old) = provisional {
            for path in old.list {
                paths.add(path)
            }
        }
    }
    json!({"ok":true,"paths":paths.list})
}
pub fn settled_decision(tool: &str, artifact: &Value, output: &Value) -> Value {
    let diff = artifact["content"].as_str().unwrap_or("");
    let mut paths = Paths::default();
    for path in parse_paths(diff)["paths"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(
            artifact["omittedCreatedPaths"]
                .as_array()
                .into_iter()
                .flatten(),
        )
    {
        if let Some(path) = path.as_str() {
            paths.add(path.into())
        }
    }
    json!({"approvalId":format!("external_diff_{tool}"),"toolCallId":tool,"artifactId":artifact["artifactId"],"decision":"approve","worktreePath":output["worktreePath"].as_str(),"changedPaths":paths.list,"diffSha256":codevalanche_agent_control::sha256_text(diff),"result":"applied","applied":true,"disposedSandbox":false})
}
impl super::NativeRuntime {
    pub(super) fn record_external_diff(
        &self,
        id: &str,
        tool: &str,
        output: &Value,
        at: &str,
    ) -> crate::AgentResult<bool> {
        use super::transitions::fail;
        let artifact = &output["diffArtifact"];
        if !artifact.is_object()
            || artifact["format"] != "unified_diff"
            || artifact["artifactId"]
                .as_str()
                .is_none_or(|s| s.trim().is_empty())
            || !artifact["content"].is_string()
        {
            return Err(fail("external_agent_output_invalid"));
        }
        let state = self.state_unchecked(id)?;
        let decisions = state.logic_view()["externalDiffDecisions"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let own = decisions
            .iter()
            .find(|d| d["toolCallId"] == tool && d["artifactId"] == artifact["artifactId"]);
        if decisions.iter().any(|d| Some(d) != own) {
            return Ok(false);
        }
        if own.is_none()
            && (!artifact["content"].as_str().unwrap().trim().is_empty()
                || artifact["omittedCreatedPaths"]
                    .as_array()
                    .is_some_and(|a| !a.is_empty()))
        {
            self.commit(
                id,
                "external_diff.decided",
                &settled_decision(tool, artifact, output),
                at,
            )?;
        }
        Ok(true)
    }
}
