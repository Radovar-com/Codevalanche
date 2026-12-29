use super::tree::{generated, protected};
use crate::{ProjectsError, ProjectsResult};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};
/// Generated code answers to the whole check; what a person writes, to theirs.
pub fn assert_allowed(
    generated: bool,
    root: &Path,
    edits: &[(String, Option<String>, Option<String>)],
    previous: &[Option<Vec<u8>>],
    label: &str,
) -> ProjectsResult<()> {
    if generated { assert_writes(root, edits, label) } else { assert_person_writes(edits, previous, label) }
}
fn assert_writes(
    root: &Path,
    edits: &[(String, Option<String>, Option<String>)],
    label: &str,
) -> ProjectsResult<()> {
    let mut inventory = BTreeMap::new();
    collect(root, "", &mut inventory, &mut 0, 0)?;
    let before = if super::allow_existing_conformance() {
        let available = inventory.keys().cloned().collect::<BTreeSet<_>>();
        let old = edits
            .iter()
            .map(|(path, _, _)| (path.clone(), inventory.get(path).cloned(), None))
            .collect::<Vec<_>>();
        blocking_issues(&old, &available)
    } else {
        vec![]
    };
    for (path, content, _) in edits {
        if let Some(content) = content {
            inventory.insert(path.clone(), content.clone());
        }
    }
    let available: BTreeSet<_> = inventory.keys().cloned().collect();
    let mut issues = blocking_issues(edits, &available);
    issues.retain(|issue| !before.contains(issue));
    refuse(issues, label)
}
/// For a write the person asked for: only a credential that was not already
/// in the file (or in the file it was renamed from) stops it. The rest is
/// theirs: an import this app cannot follow (an alias, an image, a file that
/// comes next) is no reason to refuse it.
fn assert_person_writes(
    edits: &[(String, Option<String>, Option<String>)],
    previous: &[Option<Vec<u8>>],
    label: &str,
) -> ProjectsResult<()> {
    let had = |bytes: &Option<Vec<u8>>| bytes.as_ref().is_some_and(|b| has_credential(&String::from_utf8_lossy(b)));
    let renamed = edits.iter().zip(previous).any(|((_, content, _), before)| content.is_none() && had(before));
    let new = edits.iter().zip(previous).filter(|(_, before)| !renamed && !had(before)).map(|(edit, _)| edit.clone()).collect::<Vec<_>>();
    refuse(credential_issues(&new), label)
}
fn refuse(issues: Vec<String>, label: &str) -> ProjectsResult<()> {
    if issues.is_empty() {
        Ok(())
    } else {
        Err(ProjectsError::new(
            500,
            "conformance_hard_gate",
            format!(
                "Conformance hard gate blocked {label}: {} blocking issue(s). {}",
                issues.len(),
                issues.into_iter().take(4).collect::<Vec<_>>().join(" ")
            ),
        ))
    }
}
fn has_credential(content: &str) -> bool {
    // JavaScript's non-u word boundary is ASCII. A Unicode boundary would
    // let a credential token preceded by a Unicode letter evade the gate.
    let secret=regex::Regex::new(&r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b|\bghp_[A-Za-z0-9]{30,}\b|\bxox[baprs]-[A-Za-z0-9-]{20,}\b|\bsk-[A-Za-z0-9]{24,}\b".replace(r"\b",r"(?-u:\b)"));
    // Plus every vendor shape of the one shared list (github_pat_, glpat-, hf_, ...).
    secret.is_ok_and(|secret| secret.is_match(content)) || codevalanche_redaction::contains_token(content)
}
fn credential_issues(edits: &[(String, Option<String>, Option<String>)]) -> Vec<String> {
    edits.iter()
        .filter(|(_, content, _)| content.as_deref().is_some_and(has_credential))
        .map(|(path, _, _)| format!("{path}: A credential-like value is embedded in source. Use runtime secret configuration instead."))
        .collect()
}
fn blocking_issues(
    edits: &[(String, Option<String>, Option<String>)],
    available: &BTreeSet<String>,
) -> Vec<String> {
    let mut issues = Vec::new();
    for (path, content, _) in edits {
        let Some(content) = content else { continue };
        if regex::Regex::new(r"\.[cm]?[jt]sx?$")
            .unwrap()
            .is_match(path)
        {
            let mut seen = BTreeSet::new();
            for pattern in [
                r#"\bfrom\s+["']([^"']+)["']"#,
                r#"\bimport\s*["']([^"']+)["']"#,
                r#"\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)"#,
            ] {
                let pattern=pattern.replace(r"\b",r"(?-u:\b)").replace(r"\s",r"[\t\n\x0b\x0c\r \u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]");
                for cap in regex::Regex::new(&pattern).unwrap().captures_iter(content) {
                    let spec = &cap[1];
                    if !seen.insert(spec.to_owned())
                        || (!spec.starts_with('.') && !spec.starts_with("@/"))
                    {
                        continue;
                    }
                    let without = spec.split(['?', '#']).next().unwrap_or("");
                    let base = if without.starts_with("@/") {
                        without[2..].to_owned()
                    } else {
                        let parent = path.rsplit_once('/').map(|x| x.0).unwrap_or("");
                        format!("{parent}/{without}")
                            .trim_start_matches('/')
                            .to_owned()
                    };
                    let mut parts = Vec::new();
                    for p in base.split('/') {
                        if p == ".." {
                            if parts.last().is_some_and(|s| *s != "..") {
                                parts.pop();
                            } else {
                                parts.push("..");
                            }
                        } else if p != "." && !p.is_empty() {
                            parts.push(p);
                        }
                    }
                    let normalized = parts.join("/");
                    let escaped = normalized.starts_with("../") || base.starts_with('/');
                    let exists = [
                        "", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".css", ".scss",
                    ]
                    .iter()
                    .any(|ext| {
                        available.contains(&format!("{normalized}{ext}"))
                            || available.contains(&format!("{normalized}/index{ext}"))
                    });
                    if escaped || !exists {
                        issues.push(format!(
                            "{path}: Local import {}: {spec}.",
                            if escaped {
                                "escapes the workspace"
                            } else {
                                "cannot be resolved"
                            }
                        ));
                    }
                }
            }
        }
    }
    issues.extend(credential_issues(edits));
    issues
}
fn collect(
    root: &Path,
    rel: &str,
    out: &mut BTreeMap<String, String>,
    total: &mut u64,
    depth: usize,
) -> ProjectsResult<()> {
    let mut entries = std::fs::read_dir(root.join(rel))?.collect::<Result<Vec<_>, _>>()?;
    entries.sort_by(|a, b| {
        crate::recovery::locale_compare(
            &a.file_name().to_string_lossy(),
            &b.file_name().to_string_lossy(),
        )
    });
    for entry in entries {
        let ty = entry.file_type()?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = if rel.is_empty() {
            name.clone()
        } else {
            format!("{rel}/{name}")
        };
        if ty.is_symlink() || (ty.is_dir() && generated(&name, rel)) {
            continue;
        }
        if ty.is_dir() {
            if depth < 12 {
                collect(root, &path, out, total, depth + 1)?;
            }
        } else if ty.is_file() && entry.metadata()?.len() <= 262144 {
            let ext = entry
                .path()
                .extension()
                .map(|s| s.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            if [
                "bin", "class", "dll", "dylib", "exe", "gif", "gz", "ico", "jar", "jpeg", "jpg",
                "mp3", "mp4", "otf", "pdf", "png", "so", "tar", "ttf", "wav", "webp", "woff",
                "woff2", "zip",
            ]
            .contains(&ext.as_str())
            {
                continue;
            }
            let bytes = std::fs::read(crate::fs::checked_path(root, &path, false)?)?;
            if bytes.iter().take(1024).any(|b| *b == 0) || *total + bytes.len() as u64 > 67108864 {
                continue;
            }
            *total += bytes.len() as u64;
            if !protected(&path) {
                out.insert(path, String::from_utf8_lossy(&bytes).into_owned());
            }
        }
    }
    Ok(())
}

/// Vendor shapes from the shared list (`codevalanche-redaction`). Fake tokens
/// are assembled at run time so no scanner stops at this file.
#[cfg(test)]
mod vendor_tokens {
    use super::*;
    fn tokens() -> [String; 4] {
        [
            format!("{}{}", "github_pat_", "A1b2".repeat(10)),
            format!("{}{}", "AKIA", "ABCD1234EFGH5678"),
            format!("{}{}", "glpat-", "x1Y2".repeat(6)),
            format!("{}{}", "xoxb-", "1234567890ab"),
        ]
    }
    #[test]
    fn every_shared_shape_blocks_the_write() {
        for token in tokens() {
            let edits = vec![("src/a.txt".to_owned(), Some(format!("key = {token}\n")), None)];
            let issues = blocking_issues(&edits, &BTreeSet::new());
            assert!(issues.iter().any(|i| i.contains("credential-like")), "{token}: {issues:?}");
        }
    }
    #[test]
    fn ordinary_pages_and_styles_pass() {
        let page = "export default function Page() {\n  return <button style={{ color: '#7c3aed' }}>Run</button>\n}";
        let edits = vec![("app/page.tsx".to_owned(), Some(page.to_owned()), None)];
        assert!(blocking_issues(&edits, &BTreeSet::new()).is_empty());
    }
}
