//! Replays Node's stale-authority pass (`scripts/fn7/stale-authority-oracle.mts`):
//! the census over real registry folders, the verdict of each scheduler entry,
//! and the retirements asked of the host.
use codevalanche_automations_domain::retirement::*;
use codevalanche_automations_domain::workspace_digest;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

fn vectors() -> Value {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../tests/fixtures/fn7-automations/stale-authority-node.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn write(file: &Path, text: &str) {
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, text).unwrap();
}

fn defs(dir: &Path, defs: &Value) {
    if defs.is_null() {
        return;
    }
    let file = dir.join(".creator/automations/automations.json");
    let text = match defs.as_str() {
        Some("corrupt") => "{\"not\":\"a list\"}".to_owned(),
        Some("badid") => json!([{"id": "atm_ok"}, {"name": "no id"}]).to_string(),
        _ => json!(defs.as_array().unwrap().iter().map(|id| json!({"id": id})).collect::<Vec<_>>()).to_string(),
    };
    write(&file, &text);
}

#[test]
fn the_stale_entry_pass_is_nodes() {
    let vectors = vectors();
    for case in vectors["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let temp = std::env::temp_dir().canonicalize().unwrap();
        // On Windows the canonical prefix preserves the deliberate trailing dots
        // in a fixture registration name, so the census can reject that exact name.
        let base = temp.join(format!("stale-authority-{}", uuid_like()));
        std::fs::create_dir(&base).unwrap();
        assert_eq!(base.canonicalize().unwrap().parent(), Some(temp.as_path()));
        let code = base.join("code");
        std::fs::create_dir_all(&code).unwrap();
        let stores: Vec<PathBuf> = (0..case["stores"].as_u64().unwrap_or(1))
            .map(|i| {
                let dir = base.join(format!("registry{i}"));
                std::fs::create_dir_all(&dir).unwrap();
                dir
            })
            .collect();
        let folder_of = |folder: &str| -> PathBuf {
            match folder.strip_prefix("$SELF:") {
                Some(rest) => stores[0].join(rest),
                None => code.join(folder),
            }
        };
        #[cfg(windows)]
        let mut registry_links = Vec::new();
        for reg in case["registrations"].as_array().unwrap() {
            let store = &stores[reg["store"].as_u64().unwrap_or(0) as usize];
            let (tenant, reg_name) = (reg["tenant"].as_str().unwrap_or(""), reg["name"].as_str().unwrap());
            let dir = match reg["at"].as_str().unwrap() {
                "root" => store.join(reg_name),
                "tenant" => store.join(tenant).join(reg_name),
                _ => store.join(tenant).join(tenant).join(reg_name),
            };
            if reg["link"] == true {
                std::fs::create_dir_all(dir.parent().unwrap()).unwrap();
                #[cfg(unix)]
                std::os::unix::fs::symlink(&code, &dir).unwrap();
                #[cfg(windows)]
                {
                    std::os::windows::fs::symlink_dir(&code, &dir).unwrap();
                    registry_links.push(dir);
                }
                continue;
            }
            std::fs::create_dir_all(&dir).unwrap();
            if reg["removed"] == true {
                write(&dir.join("registry-removed.json"), &json!({"appDataDeletedAt": "2026-10-01T00:00:00.000Z"}).to_string());
            }
            if let Some(pointer) = reg["pointer"].as_str() {
                let text = match pointer {
                    "corrupt" => "{ not json".to_owned(),
                    "relative" => json!({"rootDir": "relative/folder"}).to_string(),
                    other => json!({"rootDir": folder_of(other)}).to_string(),
                };
                write(&dir.join(".creator/workspace-root.json"), &text);
            }
            if reg["manifest"] == true {
                write(&dir.join(".creator/workspace.json"), "{}");
            }
            defs(&dir, &reg["defs"]);
            if reg.get("adopted").is_some() {
                let folder = folder_of(reg["pointer"].as_str().unwrap());
                write(&folder.join(".creator/workspace.json"), "{}");
                defs(&folder, &reg["adopted"]["defs"]);
            }
        }
        // Digests as the oracle's folder names.
        let mut names: BTreeMap<String, String> = BTreeMap::new();
        let mut known: Vec<String> = ["alpha", "beta", "gamma", "delta", "epsilon"].iter().map(|s| s.to_string()).collect();
        known.extend(case["records"].as_array().unwrap().iter().map(|r| r["folder"].as_str().unwrap().to_owned()));
        for folder in known {
            names.insert(workspace_digest(&folder_of(&folder).to_string_lossy()), folder);
        }
        for reg in case["registrations"].as_array().unwrap() {
            if reg.get("pointer").is_none() {
                let (tenant, reg_name) = (reg["tenant"].as_str().unwrap_or(""), reg["name"].as_str().unwrap());
                let dir = stores[reg["store"].as_u64().unwrap_or(0) as usize].join(tenant).join(reg_name);
                names.insert(workspace_digest(&dir.to_string_lossy()), format!("$SELF:{tenant}/{reg_name}"));
            }
        }
        let named = |value: Value| -> Value {
            let mut text = value.to_string();
            for (digest, name) in &names {
                text = text.replace(digest, &format!("#{name}"));
            }
            serde_json::from_str(&text).unwrap()
        };

        let entries: Vec<Entry> = case["records"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|r| r["broken"] != true)
            .map(|r| {
                let digest = workspace_digest(&folder_of(r["folder"].as_str().unwrap()).to_string_lossy());
                let id = r["automationId"].as_str().unwrap();
                Entry { authority_id: format!("adv1:{digest}:{id}"), automation_id: id.into(), workspace_root_digest: digest, fingerprint: format!("fp_{id}") }
            })
            .collect();
        let mut calls = Vec::new();
        let report = sweep(&entries, &stores, |entry| {
            calls.push(json!({"authorityId": entry.authority_id, "fingerprint": entry.fingerprint}));
            match case["failing"][&entry.automation_id].as_str() {
                Some(code) => Err(code.to_owned()),
                None => Ok(()),
            }
        });

        let census = read_census(&stores);
        let census_json = json!({
            "definitions": census.definitions_by_digest.iter().map(|(d, ids)| (d.clone(), ids.as_ref().map_or(Value::Null, |ids| json!(ids)))).collect::<serde_json::Map<_, _>>(),
            "registrations": census.registrations,
            "undetermined": census.undetermined,
        });
        assert_eq!(named(census_json), case["census"], "{name}: census");

        let got = named(json!({
            "retired": report.retired,
            "disabled": [],
            "failed": report.failed,
            "kept": {
                "defined": report.defined,
                "unknown_owner": report.unknown_owner,
                "unreadable_owner": report.unreadable_owner,
                "census_incomplete": report.census_incomplete,
            },
            "registrations": report.registrations,
            "undeterminedRegistrations": report.undetermined_registrations,
        }));
        let sort_lists = |mut report: Value| {
            for path in ["/retired", "/failed", "/kept/defined", "/kept/unknown_owner", "/kept/unreadable_owner", "/kept/census_incomplete"] {
                let list = report.pointer_mut(path).unwrap();
                let mut items: Vec<String> = list.as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_owned()).collect();
                items.sort();
                *list = json!(items);
            }
            report
        };
        let got = sort_lists(got);
        let expected = sort_lists(case["report"].clone());
        assert_eq!(got, expected, "{name}: report");

        let mut calls_named: Vec<Value> = named(json!(calls)).as_array().unwrap().clone();
        let mut calls_expected: Vec<Value> = case["calls"].as_array().unwrap().clone();
        calls_named.sort_by_key(|c| c.to_string());
        calls_expected.sort_by_key(|c| c.to_string());
        assert_eq!(calls_named, calls_expected, "{name}: retire calls");
        #[cfg(windows)]
        for link in registry_links {
            std::fs::remove_dir(link).unwrap();
        }
        let _ = std::fs::remove_dir_all(&base);
    }
}

fn uuid_like() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    format!("{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos())
}
