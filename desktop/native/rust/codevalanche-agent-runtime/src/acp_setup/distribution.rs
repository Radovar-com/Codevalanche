//! `selectCodevalancheAcpDistribution` and `codevalancheAcpDedicatedIntegration`.
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Clone, Debug, PartialEq)]
pub enum Distribution {
    Binary {
        archive: String,
        command: String,
        args: Vec<String>,
        env: BTreeMap<String, String>,
        publisher_checksum: bool,
        sha256: Option<String>,
    },
    Npx {
        package: String,
        args: Vec<String>,
        env: BTreeMap<String, String>,
    },
    Uvx {
        package: String,
        args: Vec<String>,
        env: BTreeMap<String, String>,
    },
    Unavailable(&'static str),
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect()
}
fn environment(value: &Value) -> BTreeMap<String, String> {
    value
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_owned())))
        .collect()
}

/// `platform` and `arch` are Node's `process.platform` / `process.arch` spellings.
pub fn select(entry: &Value, platform: &str, arch: &str) -> Distribution {
    let os = match platform {
        "win32" => Some("windows"),
        "darwin" => Some("darwin"),
        "linux" => Some("linux"),
        _ => None,
    };
    let cpu = match arch {
        "x64" => Some("x86_64"),
        "arm64" => Some("aarch64"),
        _ => None,
    };
    let distribution = &entry["distribution"];
    if let (Some(os), Some(cpu)) = (os, cpu) {
        let own = &distribution["binary"][format!("{os}-{cpu}")];
        if own.is_object() {
            let sha = own["sha256"].as_str().filter(|s| !s.is_empty());
            return Distribution::Binary {
                archive: own["archive"].as_str().unwrap_or_default().to_owned(),
                command: own["cmd"].as_str().unwrap_or_default().to_owned(),
                args: strings(&own["args"]),
                env: environment(&own["env"]),
                publisher_checksum: sha.is_some(),
                sha256: sha.map(str::to_lowercase),
            };
        }
    }
    for kind in ["npx", "uvx"] {
        let package = &distribution[kind];
        if package.is_object() {
            let (name, args, env) = (
                package["package"].as_str().unwrap_or_default().to_owned(),
                strings(&package["args"]),
                environment(&package["env"]),
            );
            return if kind == "npx" {
                Distribution::Npx {
                    package: name,
                    args,
                    env,
                }
            } else {
                Distribution::Uvx {
                    package: name,
                    args,
                    env,
                }
            };
        }
    }
    Distribution::Unavailable(if distribution["binary"].is_object() {
        "platform_unsupported"
    } else {
        "distribution_unsupported"
    })
}

/// The registry ids that route to a dedicated setup instead.
pub fn dedicated_integration(agent_id: &str) -> Option<&'static str> {
    Some(match agent_id {
        "claude-acp" => "claude-code",
        "codex-acp" => "codex",
        "gemini" => "gemini-cli",
        "cursor" => "cursor",
        "grok-build" | "grok" => "grok",
        "opencode" => "opencode",
        "antigravity-acp" => "antigravity",
        "pi-acp" => "pi",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_studio_chooses_the_same_distribution() {
        let cases: Value = serde_json::from_str(include_str!(
            "../../../../../../tests/fixtures/contracts/shared-calculations/acp-distribution.json"
        ))
        .unwrap();
        for case in cases["cases"].as_array().unwrap() {
            let selected = match select(case, case["platform"].as_str().unwrap(), case["arch"].as_str().unwrap()) {
                Distribution::Binary { archive, command, args, env, publisher_checksum, sha256 } => {
                    assert_eq!(publisher_checksum, sha256.is_some());
                    json!({"kind":"binary","archive":archive,"command":command,"args":args,"env":env,"sha256":sha256})
                }
                Distribution::Npx { package, args, env } => json!({"kind":"npx","package":package,"args":args,"env":env}),
                Distribution::Uvx { package, args, env } => json!({"kind":"uvx","package":package,"args":args,"env":env}),
                Distribution::Unavailable(reason) => json!({"kind":"unavailable","reason":reason}),
            };
            assert_eq!(selected, case["expected"], "{case}");
        }
    }
}
