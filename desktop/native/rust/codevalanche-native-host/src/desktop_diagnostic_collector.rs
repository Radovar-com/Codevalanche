//! Bounded diagnostic evidence collection. Only reviewed preference fields and
//! redacted inventory/log values enter the preview; source files are untouched.
use crate::desktop_diagnostic_redaction::{pretty, regex, scan, strict, units, value};
use crate::studio_app_ui_state::js_json::{self, JsValue as J, JsValueGuard};
use regress::Match;
use serde_json::Value;
use std::{
    fs,
    io::{Read, Seek, SeekFrom},
    path::Path,
};
const MAX: usize = 128 * 1024;
fn object(entries: Vec<(&str, J)>) -> J {
    J::Object(entries.into_iter().map(|(k, v)| (units(k), v)).collect())
}
fn string(text: &str) -> J {
    J::String(units(text))
}
fn js_string(v: Option<&J>) -> Option<&[u16]> {
    match v? {
        J::String(s) => Some(s),
        _ => None,
    }
}
fn trim(s: &[u16]) -> &[u16] {
    let space = |v: &u16| matches!(v,0x09..=0x0d|0x20|0xa0|0x1680|0x2000..=0x200a|0x2028|0x2029|0x202f|0x205f|0x3000|0xfeff);
    let start = s.iter().position(|v| !space(v)).unwrap_or(s.len());
    let end = s
        .iter()
        .rposition(|v| !space(v))
        .map(|n| n + 1)
        .unwrap_or(start);
    &s[start..end]
}
fn nonempty(v: Option<&J>) -> Option<Vec<u16>> {
    let s = trim(js_string(v)?);
    if s.is_empty() {
        None
    } else {
        Some(s.to_vec())
    }
}
fn matches(pattern: &str, flags: &str, text: &[u16]) -> bool {
    regex(pattern, flags)
        .find_from_ucs2(text, 0)
        .next()
        .is_some()
}
fn replace(
    text: &[u16],
    pattern: &str,
    flags: &str,
    mut replacement: impl FnMut(&Match) -> Vec<u16>,
) -> Vec<u16> {
    let r = regex(pattern, flags);
    let mut result = Vec::new();
    let mut offset = 0;
    for m in r.find_from_ucs2(text, 0) {
        result.extend_from_slice(&text[offset..m.start()]);
        result.extend(replacement(&m));
        offset = m.end();
    }
    result.extend_from_slice(&text[offset..]);
    result
}
fn group<'a>(text: &'a [u16], m: &Match, i: usize) -> &'a [u16] {
    m.group(i).map(|r| &text[r]).unwrap_or(&[])
}

fn read_evidence(path: &Path, root: &Path, tail: bool) -> Option<(String, bool)> {
    read_evidence_bounded(path, root, tail, MAX)
}
/// Reads one admitted profile evidence file under an explicit byte ceiling.
/// Identity, hard-link, reparse-point, and containment checks are shared with
/// the existing diagnostic collector.
pub fn read_evidence_bounded(
    path: &Path,
    root: &Path,
    tail: bool,
    max_bytes: usize,
) -> Option<(String, bool)> {
    let before = fs::symlink_metadata(path).ok()?;
    if !before.is_file() {
        return None;
    }
    #[cfg(windows)]
    let admitted_handle = crate::desktop_boot_timeline::admitted_evidence_handle(path)?;
    let physical = fs::canonicalize(path).ok()?;
    let physical_root = fs::canonicalize(root).ok()?;
    let relative = physical.strip_prefix(&physical_root).ok()?;
    if relative.as_os_str().to_string_lossy().starts_with("..") {
        return None;
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        #[cfg(any(target_os = "linux", target_os = "android"))]
        let nofollow = 0x20000;
        #[cfg(not(any(target_os = "linux", target_os = "android")))]
        let nofollow = 0x100;
        options.custom_flags(nofollow);
    }
    let mut file = options.open(path).ok()?;
    let after = file.metadata().ok()?;
    if !after.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if before.dev() != after.dev()
            || before.ino() != after.ino()
            || before.nlink() != 1
            || after.nlink() != 1
        {
            return None;
        }
    }
    #[cfg(windows)]
    {
        if crate::desktop_boot_timeline::file_identity(&file)?.2 != 1
            || crate::desktop_boot_timeline::file_identity(&admitted_handle)?
                != crate::desktop_boot_timeline::file_identity(&file)?
        {
            return None;
        }
    }
    if !tail && after.len() > max_bytes as u64 {
        return None;
    }
    let start = if tail {
        after.len().saturating_sub(max_bytes as u64)
    } else {
        0
    };
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = vec![0; after.len().min(max_bytes as u64) as usize];
    let mut offset = 0;
    while offset < bytes.len() {
        let n = file.read(&mut bytes[offset..]).ok()?;
        if n == 0 {
            break;
        }
        offset += n;
    }
    let text = String::from_utf8_lossy(&bytes[..offset]).into_owned();
    Some((
        if start > 0 {
            text.find('\n')
                .map(|i| text[i + 1..].to_owned())
                .unwrap_or_default()
        } else {
            text
        },
        start > 0,
    ))
}
fn parse(text: &str) -> Option<J> {
    js_json::parse(text).ok()
}
fn compact(v: &J) -> Vec<u16> {
    units(&js_json::stringify(v, false))
}
fn sanitized_json(v: J) -> Vec<u16> {
    units(&pretty(&value(v, 0)))
}
fn file(path: &str, kind: &str, contents: Vec<u16>, truncated: bool) -> J {
    object(vec![
        ("path", string(path)),
        ("kind", string(kind)),
        ("contents", J::String(contents)),
        ("truncated", J::Bool(truncated)),
    ])
}

/// "system" and the languages of the interface (`lib/localization/texts/languages.json`).
const UI_LOCALE_CHOICES: &[&str] =
    include!("../../../../../lib/localization/generated/ui_locale_choices.rs");

fn safe_settings(source: &J) -> J {
    let enums: [(&str, &[&str]); 7] = [
        ("theme", &["light", "dark", "system"]),
        (
            "routingPolicy",
            &["balanced", "best_quality", "local_first"],
        ),
        (
            "localization.uiLocale",
            UI_LOCALE_CHOICES,
        ),
        ("localization.timeFormat", &["system", "12-hour", "24-hour"]),
        (
            "notifications.approvalRequests",
            &["never", "unfocused", "always"],
        ),
        (
            "notifications.agentFinished",
            &["never", "unfocused", "always"],
        ),
        ("notifications.failures", &["never", "unfocused", "always"]),
    ];
    let booleans = [
        "updates.automaticDownload",
        "updates.automaticCliUpdates",
        "power.keepAwakeDuringActiveTasks",
        "notifications.enabled",
        "notifications.sound",
        "notifications.systemNotifications",
        "notifications.hideSensitiveDetails",
        "composer.autoContinueNonCriticalQuestions",
        "diff.ignoreWhitespaceByDefault",
    ];
    let mut output: Vec<(Vec<u16>, J)> = Vec::new();
    for key in std::iter::once("schemaVersion")
        .chain(enums.iter().map(|e| e.0))
        .chain(booleans)
    {
        let (parent, child) = key
            .split_once('.')
            .map(|(p, c)| (p, Some(c)))
            .unwrap_or((key, None));
        let v = if let Some(child) = child {
            match source.get(parent) {
                Some(block @ (J::Object(_) | J::Array(_))) => block.get(child),
                _ => source.get(key),
            }
        } else {
            source.get(key)
        };
        let valid = if key == "schemaVersion" {
            js_string(v).is_some_and(|s| matches("^[0-9]+(?:\\.[0-9]+){0,2}$", "", s))
        } else if booleans.contains(&key) {
            matches!(v, Some(J::Bool(_)))
        } else {
            js_string(v).is_some_and(|s| {
                enums
                    .iter()
                    .find(|e| e.0 == key)
                    .is_some_and(|e| e.1.iter().any(|a| units(a) == s))
            })
        };
        if !valid {
            continue;
        }
        let v = v.unwrap().clone();
        if let Some(child) = child {
            if let Some((_, J::Object(nested))) =
                output.iter_mut().find(|(k, _)| *k == units(parent))
            {
                nested.push((units(child), v));
            } else {
                output.push((units(parent), J::Object(vec![(units(child), v)])));
            }
        } else {
            output.push((units(parent), v));
        }
    }
    J::Object(output)
}
fn safe_filename(v: Option<&J>) -> Option<String> {
    let text = nonempty(v)?;
    if text == units(".")
        || text == units("..")
        || text.first() == Some(&46)
        || matches("[\\\\/:*?\"<>|]", "", &text)
    {
        return None;
    }
    Some(String::from_utf16_lossy(&text))
}
fn models(store: &Path) -> J {
    let Ok(directory) = fs::read_dir(store.join("installations")) else {
        return object(vec![
            ("status", string("unavailable")),
            ("truncated", J::Bool(false)),
            ("models", J::Array(vec![])),
        ]);
    };
    let mut models = Vec::new();
    let mut truncated = false;
    for (i, entry) in directory.enumerate() {
        if i >= 100 {
            truncated = true;
            break;
        }
        let Ok(entry) = entry else {
            continue;
        };
        if !entry.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if !matches("^[a-zA-Z0-9_-]+\\.json$", "", &units(&name)) {
            continue;
        }
        let Some((text, _)) = read_evidence(&entry.path(), store, false) else {
            continue;
        };
        let Some(raw) = parse(&text) else {
            continue;
        };
        let record = JsValueGuard::new(raw);
        let format = js_string(record.get("format"));
        if ![
            "codevalanche-model-installation/v1",
            "creator-model-installation/v1",
        ]
        .iter()
        .any(|s| format == Some(units(s).as_slice()))
        {
            continue;
        }
        let (
            Some(_installation),
            Some(tag),
            Some(model_id),
            Some(label),
            Some(sha),
            Some(_imported),
        ) = (
            nonempty(record.get("installationId")),
            nonempty(record.get("tag")),
            nonempty(record.get("modelId")),
            nonempty(record.get("label")),
            nonempty(record.get("sha256")),
            record
                .get("provenance")
                .and_then(|p| nonempty(p.get("importedAt"))),
        )
        else {
            continue;
        };
        if !matches(
            "^[a-z0-9][a-z0-9._-]{0,63}(:[a-z0-9][a-z0-9._-]{0,63})?$",
            "i",
            &tag,
        ) || model_id != [units("creator-local:"), tag].concat()
            || !matches("^[a-f0-9]{64}$", "", &sha)
            || js_string(record.get("artifactFormat")) != Some(units("gguf").as_slice())
        {
            continue;
        }
        let Some(J::Number(size)) = record.get("sizeBytes") else {
            continue;
        };
        if !size.is_finite() || *size <= 0.0 || size.fract() != 0.0 || *size > 9007199254740991.0 {
            continue;
        }
        let source = record
            .get("provenance")
            .and_then(|p| js_string(p.get("source")));
        if !["catalog-seed", "user-import-file", "user-import-url"]
            .iter()
            .any(|s| source == Some(units(s).as_slice()))
        {
            continue;
        }
        let Some(artifact) = record.get("artifact") else {
            continue;
        };
        let Some(file_name) = safe_filename(artifact.get("fileName")) else {
            continue;
        };
        let path = if js_string(artifact.get("kind")) == Some(units("blob").as_slice()) {
            let Some(digest) = nonempty(artifact.get("digest")) else {
                continue;
            };
            if !matches("^[a-f0-9]{64}$", "", &digest) {
                continue;
            }
            store
                .join("blobs/sha256")
                .join(String::from_utf16_lossy(&digest))
                .join(file_name)
        } else if js_string(artifact.get("kind")) == Some(units("legacy-dir").as_slice()) {
            let Some(dir) = safe_filename(artifact.get("directoryName")) else {
                continue;
            };
            store.join(dir).join(file_name)
        } else {
            continue;
        };
        let architecture = nonempty(record.get("architecture"));
        truncated |= label.len() > 160 || architecture.as_ref().is_some_and(|s| s.len() > 64);
        let mut label = strict(&label);
        label.truncate(160);
        let architecture = architecture
            .map(|s| {
                let mut s = strict(&s);
                s.truncate(64);
                J::String(s)
            })
            .unwrap_or(J::Null);
        let installed = fs::metadata(path).is_ok_and(|m| m.is_file() && m.len() as f64 == *size);
        models.push(object(vec![
            ("label", J::String(label)),
            ("sizeBytes", J::Number(*size)),
            ("architecture", architecture),
            (
                "state",
                string(if installed {
                    "installed"
                } else {
                    "artifact_unavailable"
                }),
            ),
        ]));
    }
    object(vec![
        ("status", string("available")),
        ("truncated", J::Bool(truncated)),
        ("models", J::Array(models)),
    ])
}

fn observability_line(line: &[u16]) -> Vec<u16> {
    let mut line = line.to_vec();
    if let Some(start) = line.iter().position(|&c| c == 123) {
        let prefix = line[..start].to_vec();
        let suffix = String::from_utf16_lossy(&line[start..]);
        let tail = if let Some(v) = parse(&suffix) {
            compact(&value(v, 0))
        } else {
            units("[redacted:unsafe]")
        };
        line = [prefix, tail].concat();
    }
    let copy = line.clone();
    line = replace(&copy, "([?&])[^\\s\"'<>#]*", "gu", |m| {
        [
            group(&copy, m, 1),
            units("[redacted:query_credential]").as_slice(),
        ]
        .concat()
    });
    let copy = line.clone();
    line = replace(
        &copy,
        "(\"(?:account|workspace|tenant|user)Id\"\\s*:\\s*\")[^\"]*(\")",
        "giu",
        |m| {
            [
                group(&copy, m, 1),
                units("[redacted:assignment]").as_slice(),
                group(&copy, m, 2),
            ]
            .concat()
        },
    );
    line = replace(
        &line,
        "\\b(?:cws|acct|account|workspace|tenant|user)_[A-Za-z0-9_-]{4,}\\b",
        "giu",
        |_| units("[redacted:assignment]"),
    );
    let mut line = strict(&line);
    line.truncate(4096);
    line
}
fn log_export(text: &str) -> (Vec<u16>, bool) {
    let input = units(text);
    let mut text=replace(&input,"-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----[\\s\\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----|$)","gi",|m|strict(&input[m.range()]));
    if let Some(end) = regex("-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----", "gi")
        .find_from_ucs2(&text, 0)
        .last()
        .map(|m| m.end())
    {
        text = text[end..].to_vec();
    }
    let raw: Vec<&[u16]> = text
        .split(|&c| c == 10)
        .map(|s| s.strip_suffix(&[13]).unwrap_or(s))
        .collect();
    let mut records = Vec::new();
    let mut folded = false;
    let mut index = 0;
    while index < raw.len() {
        let line = raw[index];
        index += 1;
        if folded && matches("^\\s", "u", line) {
            continue;
        }
        folded=matches("^\\s*(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|token)\\s*[:=]","iu",line);
        if trim(line).is_empty() || matches("^\\s|^[\"}\\]]", "u", line) {
            continue;
        }
        let Some(start) = line.iter().position(|&c| c == 123) else {
            records.push(line.to_vec());
            continue;
        };
        let prefix = &line[..start];
        let mut block = Vec::new();
        let mut depth = 0i32;
        let mut quoted = false;
        let mut escaped = false;
        let mut complete = false;
        let mut suffix = Vec::new();
        let mut row = index - 1;
        while row < raw.len() {
            let fragment = if block.is_empty() {
                &raw[row][start..]
            } else {
                raw[row]
            };
            for (at, &c) in fragment.iter().enumerate() {
                block.push(c);
                if escaped {
                    escaped = false;
                    continue;
                }
                if quoted && c == 92 {
                    escaped = true;
                    continue;
                }
                if c == 34 {
                    quoted = !quoted;
                    continue;
                }
                if quoted {
                    continue;
                }
                if c == 123 || c == 91 {
                    depth += 1;
                }
                if c == 125 || c == 93 {
                    depth -= 1;
                }
                if depth == 0 {
                    complete = true;
                    suffix = fragment[at + 1..].to_vec();
                    break;
                }
            }
            if complete {
                break;
            }
            block.push(10);
            row += 1;
        }
        index = row + 1;
        if complete {
            if let Some(parsed) = parse(&String::from_utf16_lossy(&block)) {
                let parsed = JsValueGuard::new(parsed);
                records.push([prefix, compact(&parsed).as_slice(), suffix.as_slice()].concat());
            }
        }
    }
    let truncated = records.len() > 200;
    let mut output = Vec::new();
    for line in &records[records.len().saturating_sub(200)..] {
        if !output.is_empty() {
            output.push(10);
        }
        output.extend(observability_line(line));
    }
    output.push(10);
    (output, truncated)
}

pub fn collect(request: &Value) -> Result<J, ()> {
    let root = Path::new(request["userDataRoot"].as_str().ok_or(())?);
    let store = Path::new(request["modelStoreRoot"].as_str().ok_or(())?);
    let app =
        parse(request["appVersionJson"].as_str().unwrap_or("\"\"")).unwrap_or_else(|| string(""));
    let mut cli_versions = request["cliVersionsJson"].as_str().and_then(parse);
    let mut observed = J::Null;
    if cli_versions.is_none() {
        if let Some((cached, _)) =
            read_evidence(&root.join("runtime-inventory-cache.json"), root, false)
        {
            if let Some(v) = parse(&cached) {
                let v = JsValueGuard::new(v);
                if let Some(J::Array(providers)) = v.get("providers") {
                    let clis = providers
                        .iter()
                        .take(30)
                        .filter_map(|p| {
                            let cli = p.get("cli")?;
                            let label = js_string(cli.get("label"))?;
                            let version = js_string(cli.get("detectedVersion"))
                                .map(|s| J::String(s[..s.len().min(120)].to_vec()))
                                .unwrap_or(J::Null);
                            Some(object(vec![
                                ("name", J::String(label[..label.len().min(120)].to_vec())),
                                ("version", version),
                            ]))
                        })
                        .collect();
                    cli_versions = Some(J::Array(clis));
                    observed = js_string(v.get("observedAt"))
                        .map(|s| J::String(s[..s.len().min(80)].to_vec()))
                        .unwrap_or(J::Null);
                }
            }
        }
    }
    let mut versions_entries = vec![
        ("app", app),
        (
            "cliObservation",
            string(if cli_versions.is_some() {
                "available"
            } else {
                "unavailable"
            }),
        ),
        ("cliObservedAt", observed),
        ("clis", cli_versions.unwrap_or(J::Array(vec![]))),
        (
            "os",
            object(vec![
                (
                    "platform",
                    string(request["platform"].as_str().unwrap_or("")),
                ),
                ("release", string(request["release"].as_str().unwrap_or(""))),
                ("arch", string(request["arch"].as_str().unwrap_or(""))),
            ]),
        ),
    ];
    // The Node version is named only by a caller that runs under Node.
    if let Some(node) = request["nodeVersion"].as_str() {
        versions_entries.push(("node", string(node)));
    }
    let versions = object(versions_entries);
    let mut files = vec![file(
        "versions.json",
        "versions",
        sanitized_json(versions),
        false,
    )];
    let mut unavailable = Vec::new();
    for (kind, name, relative) in [
        ("appLog", "app-log.txt", "logs/main.log"),
        ("sidecarLog", "sidecar-log.txt", "logs/sidecar.log"),
        (
            "engineHostLog",
            "engine-host-log.txt",
            "logs/engine-control-facade.jsonl",
        ),
        (
            "localEngineLog",
            "local-engine-log.txt",
            "codevalanche-engine/logs/backing-engine.log",
        ),
    ] {
        let mut present = Vec::new();
        for suffix in [".2", ".1", ""] {
            if let Some(v) = read_evidence(&root.join(format!("{relative}{suffix}")), root, true) {
                present.push(v);
            }
        }
        if present.is_empty() {
            unavailable.push(string(kind));
            continue;
        }
        let combined = present
            .iter()
            .map(|p| p.0.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        let tail =
            String::from_utf8_lossy(&combined.as_bytes()[combined.len().saturating_sub(MAX)..]);
        let text = if combined.len() > MAX {
            tail.find('\n').map(|i| &tail[i + 1..]).unwrap_or("")
        } else {
            tail.as_ref()
        };
        let (contents, truncated) = log_export(text);
        files.push(file(
            name,
            kind,
            contents,
            combined.len() > MAX || present.iter().any(|p| p.1) || truncated,
        ));
    }
    let local = models(store);
    let truncated = matches!(local.get("truncated"), Some(J::Bool(true)));
    files.push(file(
        "local-models.json",
        "localModels",
        sanitized_json(local),
        truncated,
    ));
    let default_settings = root.join("settings.json");
    let settings = request["settingsPath"]
        .as_str()
        .map(Path::new)
        .unwrap_or(&default_settings);
    let settings_root = settings
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let settings = read_evidence(settings, settings_root, false)
        .and_then(|(s, _)| parse(s.strip_prefix('\u{feff}').unwrap_or(&s)));
    if let Some(v) = settings {
        let v = JsValueGuard::new(v);
        files.push(file(
            "settings.json",
            "settings",
            sanitized_json(safe_settings(&v)),
            false,
        ));
    } else {
        unavailable.push(string("settings"));
    }
    for f in &files {
        if scan(js_string(f.get("path")).ok_or(())?)
            || scan(js_string(f.get("contents")).ok_or(())?)
        {
            return Err(());
        }
    }
    Ok(object(vec![
        ("files", J::Array(files)),
        ("unavailable", J::Array(unavailable)),
    ]))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn empty_profile_has_versions_and_local_models() {
        let input = serde_json::json!({"userDataRoot":"/astra130-no-such-profile","modelStoreRoot":"/astra130-no-such-profile/models","settingsPath":"/astra130-no-such-profile/settings.json","appVersionJson":"\"1.0\"","platform":"linux","release":"kernel","arch":"x64","nodeVersion":"24.18.1"});
        let preview = collect(&input).expect("missing evidence is not a collector failure");
        assert!(preview.get("files").is_some());
    }
}
