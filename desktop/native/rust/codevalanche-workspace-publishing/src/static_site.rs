use crate::{err, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{path::Path, sync::OnceLock};
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Site {
    pub kind: String,
    pub output: String,
    pub command: Option<Vec<String>>,
    #[serde(rename = "basePath", skip_serializing_if = "Option::is_none")]
    pub base_path: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Finding {
    pub file: String,
    pub line: usize,
}
#[derive(Clone, Debug)]
pub struct File {
    pub name: String,
    pub content: Vec<u8>,
}
pub struct Scan {
    pub files: Vec<File>,
    pub findings: Vec<Finding>,
}
fn optional(root: &Path, name: &str) -> Result<Option<String>> {
    match crate::files::read(root, name, 1024 * 1024) {
        Ok(b) => Ok(Some(String::from_utf8_lossy(&b).into_owned())),
        Err(e) if e.code == "missing" => Ok(None),
        Err(_) => Err(err("scanBlocked")),
    }
}
pub fn detect(root: &Path) -> Result<Option<Site>> {
    let Some(raw) = optional(root, "package.json")? else {
        return Ok(optional(root, "index.html")?.map(|_| Site {
            kind: "html".into(),
            output: ".".into(),
            command: None,
            base_path: None,
        }));
    };
    let Ok(pkg) = serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}')) else {
        return Ok(None);
    };
    let dep = |name: &str| {
        pkg["dependencies"]
            .get(name)
            .or_else(|| pkg["devDependencies"].get(name))
            .is_some_and(|v| match v {
                Value::Null => false,
                Value::Bool(b) => *b,
                Value::String(s) => !s.is_empty(),
                Value::Number(n) => n.as_f64() != Some(0.0),
                _ => true,
            })
    };
    if dep("vite") && pkg["scripts"]["build"] == "vite build" {
        return Ok(Some(Site {
            kind: "vite".into(),
            output: "dist".into(),
            command: Some(vec!["npm".into(), "run".into(), "build".into()]),
            base_path: None,
        }));
    }
    if dep("next") && pkg["scripts"]["build"] == "next build" {
        let configs = ["next.config.js", "next.config.mjs", "next.config.ts"]
            .iter()
            .map(|n| optional(root, n))
            .collect::<Result<Vec<_>>>()?
            .into_iter()
            .flatten()
            .collect::<Vec<_>>();
        if configs.len() == 1 {
            let pattern=Regex::new(r#"^\s*export\s+default\s*\{\s*output\s*:\s*(?:"export"|'export')\s*(?:,\s*basePath\s*:\s*(?:"(/[A-Za-z0-9_.-]*)"|'(/[A-Za-z0-9_.-]*)')\s*)?,?\s*\}\s*;?\s*$"#).unwrap();
            if let Some(c) = pattern.captures(&configs[0]) {
                return Ok(Some(Site {
                    kind: "next".into(),
                    output: "out".into(),
                    command: Some(vec!["npm".into(), "run".into(), "build".into()]),
                    base_path: Some(
                        c.get(1)
                            .or_else(|| c.get(2))
                            .map(|m| m.as_str())
                            .unwrap_or("")
                            .into(),
                    ),
                }));
            }
        }
    }
    Ok(None)
}
fn patterns() -> Option<&'static [Regex; 4]> {
    static P: OnceLock<Option<[Regex; 4]>> = OnceLock::new();
    P.get_or_init(||Some([
 Regex::new(r"(?i)^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|id_(?:rsa|ed25519)|credentials(?:\.json)?|.*\.(?:pem|key|p12|pfx))$").ok()?,
 Regex::new(r"(?i)(?:-----BEGIN (?:[A-Z ]*PRIVATE KEY)|(?-u:\b)(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,}))").ok()?,
 Regex::new(r#"(?i)["']?[\w.-]*(?:token|secret|password|api[_-]?key)["']?\s*[:=]\s*["'][^\s"'`,;}{]{4,}["']"#).ok()?,
 Regex::new(r#"^\s*(?:export\s+)?(?:[A-Z][A-Z0-9_]*_)?(?:TOKEN|SECRET|PASSWORD|API_KEY)\s*=\s*[^\s"']{4,}\s*$"#).ok()?])).as_ref()
}
/// A content line that must not be published: the site rules, plus every
/// vendor shape of the one shared list (xox*, glpat-, hf_, sk_live_, npm_, ...).
fn line_has_secret(line: &str) -> bool {
    patterns().is_none_or(|p| p[1..].iter().any(|r| r.is_match(line))) || codevalanche_redaction::contains_token(line)
}
pub fn scan(root: &Path, source: bool) -> Result<Scan> {
    codevalanche_projects::fs::assert_physical_directory(root).map_err(|_| err("scanBlocked"))?;
    let mut result = Scan {
        files: vec![],
        findings: vec![],
    };
    let mut bytes = 0;
    let mut seen = 0;
    fn walk(
        root: &Path,
        relative: &str,
        source: bool,
        result: &mut Scan,
        bytes: &mut usize,
        seen: &mut usize,
    ) -> Result<()> {
        let directory = if relative.is_empty() {
            root.to_owned()
        } else {
            root.join(relative)
        };
        for entry in crate::files::entries(&directory).map_err(|_| err("scanBlocked"))? {
            *seen += 1;
            if *seen > 10000 {
                return Err(err("scanBlocked"));
            }
            let leaf = entry.file_name().to_string_lossy().into_owned();
            let name = if relative.is_empty() {
                leaf.clone()
            } else {
                format!("{relative}/{leaf}")
            };
            let meta = std::fs::symlink_metadata(entry.path()).map_err(|_| err("scanBlocked"))?;
            if crate::files::indirection(&meta) {
                return Err(err("scanBlocked"));
            }
            if meta.is_dir() {
                if source
                    && [".git", "node_modules", ".creator", ".next", ".cache"]
                        .contains(&leaf.as_str())
                {
                    continue;
                }
                walk(root, &name, source, result, bytes, seen)?
            } else {
                let content = crate::files::read(root, &name, 5 * 1024 * 1024)
                    .map_err(|_| err("scanBlocked"))?;
                *bytes += content.len();
                if *bytes > 50 * 1024 * 1024 {
                    return Err(err("scanBlocked"));
                }
                let p = patterns().ok_or_else(|| err("scanBlocked"))?;
                if p[0].is_match(&leaf) {
                    result.findings.push(Finding {
                        file: name.clone(),
                        line: 1,
                    })
                } else {
                    for (index, line) in String::from_utf8_lossy(&content).split('\n').enumerate() {
                        if line_has_secret(line.trim_end_matches('\r')) {
                            result.findings.push(Finding {
                                file: name.clone(),
                                line: index + 1,
                            })
                        }
                    }
                }
                result.files.push(File { name, content });
            }
        }
        Ok(())
    }
    walk(root, "", source, &mut result, &mut bytes, &mut seen)?;
    Ok(result)
}
pub fn select_assets(files: Vec<File>) -> Vec<File> {
    let asset=Regex::new(r"(?i)\.(?:html?|css|js|mjs|json|txt|xml|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|wasm|webmanifest|mp4|webm|mp3|wav|pdf)$").unwrap();
    let exclude =
        Regex::new(r"(?i)(?:^|/)(?:package(?:-lock)?\.json|tsconfig\.json|.*\.map)$").unwrap();
    files
        .into_iter()
        .filter(|f| {
            asset.is_match(&f.name)
                && !f.name.split('/').any(|s| s.starts_with('.'))
                && !exclude.is_match(&f.name)
        })
        .collect()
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
    fn a_key_straight_after_a_letter_is_a_finding() {
        let key = format!("{}{}", "sk-", "Ab1Cd2Ef3Gh4Ij5Kl6Mn");
        for line in [format!("<p>密钥是{key}</p>"), format!("cheieé{key}"), format!("key {key}")] {
            assert!(line_has_secret(&line), "{line}");
        }
        assert!(!line_has_secret(&format!("<p>a di{key}</p>")), "part of a longer word");
    }
    #[test]
    fn every_shared_shape_is_a_finding() {
        for token in tokens() {
            assert!(line_has_secret(&format!("const key = {token}")), "{token}");
        }
        assert!(!line_has_secret("const greeting = 'hello'"));
    }
}
