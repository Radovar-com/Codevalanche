//! Independent, signed llama.cpp channel. Never take an executable URL or a file
//! name from catalog metadata. The compiled r3/r1 pack remains an offline fallback.
use super::*;
use crate::accounts::process::NativeExecutable;
use metadata::VerifiedMetadata;

const INVALID: &str = "llama_channel_invalid";
const SEED: (&str, &str) = if ARM64 {
    (
        include_str!("../../../../../../runtime-packs/llama-arm64.v1.json"),
        include_str!("../../../../../../runtime-packs/llama-arm64.v1.json.sig"),
    )
} else {
    (
        include_str!("../../../../../../runtime-packs/llama-x64.v1.json"),
        include_str!("../../../../../../runtime-packs/llama-x64.v1.json.sig"),
    )
};

#[derive(Clone)]
pub(crate) struct Release {
    raw: String,
    sig: String,
    doc: Value,
}

impl Release {
    fn revision(&self) -> u64 {
        self.doc["descriptor"]["packRevision"].as_u64().unwrap_or(0)
    }
    pub(crate) fn supports(&self, name: &str) -> bool {
        self.doc["architectures"]
            .as_array()
            .is_some_and(|a| a.iter().any(|v| v == name))
    }
    pub(super) fn metadata(&self) -> Option<VerifiedMetadata> {
        let version = self.doc["descriptor"]["engineVersion"].as_str()?;
        let flavor = if ARM64 { "cpu-arm64" } else { "vulkan-x64" };
        let archive = format!("llama-{version}-bin-win-{flavor}.zip");
        let archive_data = &self.doc["archive"];
        Some(VerifiedMetadata {
            descriptor: self.doc["descriptor"].clone(),
            manifest: Some((self.raw.clone(), self.sig.clone())),
            thumbprint: String::new(),
            source: Source {
                url: format!(
                    "https://github.com/ggml-org/llama.cpp/releases/download/{version}/{archive}"
                ),
                archive,
                payload: String::new(),
                descriptor: String::new(),
                size: archive_data["sizeBytes"].as_u64()? as usize,
                sha256: archive_data["sha256"].as_str()?.into(),
                sha512: archive_data["sha512"].as_str()?.into(),
            },
        })
    }
}

fn hash(v: &Value) -> bool {
    v.as_str()
        .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn check(doc: &Value) -> bool {
    let Ok(pin) = packs::descriptor(LLAMA_PACK) else {
        return false;
    };
    let d = &doc["descriptor"];
    let archive = &doc["archive"];
    let Some(rows) = d["payload"].as_array() else {
        return false;
    };
    let Some(files) = pin["payload"].as_array() else {
        return false;
    };
    doc["format"] == "codevalanche-llama-channel/v1"
        && [
            "format",
            "packId",
            "engine",
            "os",
            "arch",
            "accelerators",
            "artifactFormats",
            "operations",
            "protocolVersions",
            "entrypoint",
        ]
        .iter()
        .all(|k| d[*k] == pin[*k])
        && d["packRevision"]
            .as_u64()
            .is_some_and(|r| (4..=u32::MAX as u64).contains(&r))
        && d["engineVersion"]
            .as_str()
            .and_then(|v| v.strip_prefix('b'))
            .is_some_and(|v| {
                v.bytes().all(|b| b.is_ascii_digit()) && v.parse::<u32>().is_ok_and(|n| n >= 13572)
            })
        && rows.len() == files.len()
        && rows.iter().zip(files).all(|(r, f)| {
            r["file"] == f["file"]
                && hash(&r["sha256"])
                && r["sizeBytes"]
                    .as_u64()
                    .is_some_and(|s| (1..=268435456).contains(&s))
        })
        && hash(&archive["sha256"])
        && archive["sizeBytes"]
            .as_u64()
            .is_some_and(|s| (1..=268435456).contains(&s))
        && archive["sha512"].as_str().is_some_and(|s| {
            base64::engine::general_purpose::STANDARD
                .decode(s)
                .is_ok_and(|v| v.len() == 64)
        })
        && doc["architectures"].as_array().is_some_and(|a| {
            !a.is_empty()
                && a.len() <= 2048
                && a.iter().all(|v| {
                    v.as_str().is_some_and(|s| {
                        !s.is_empty()
                            && s.len() <= 100
                            && !super::super::engine_architectures::auxiliary(s)
                    })
                })
        })
}

fn verify(raw: &str, sig: &str) -> Result<Release, String> {
    if raw.len() > 131072 || sig.len() > 256 || !packs::verify_pack_signature(raw, sig) {
        return Err(INVALID.into());
    }
    let doc: Value = crate::json_compat::from_str(raw).map_err(|_| INVALID)?;
    if !check(&doc) {
        return Err(INVALID.into());
    }
    Ok(Release {
        doc,
        raw: raw.into(),
        sig: sig.into(),
    })
}

pub(crate) fn seed() -> Option<&'static Release> {
    static RELEASE: std::sync::LazyLock<Option<Release>> =
        std::sync::LazyLock::new(|| verify(SEED.0, SEED.1).ok());
    RELEASE.as_ref()
}

fn installed(root: &Path) -> Result<Release, String> {
    let read = |suffix: &str, max| {
        let path = PathBuf::from(format!("{}.manifest.json{suffix}", root.display()));
        let bytes = storage::read_bytes(&path, max)?.ok_or(INVALID)?;
        String::from_utf8(bytes).map_err(|_| INVALID.to_owned())
    };
    verify(&read("", 131072)?, &read(".sig", 256)?)
}

pub(crate) fn anchored(root: &Path) -> Result<Value, String> {
    Ok(installed(root)?.doc["descriptor"].clone())
}

fn cache(ctx: &Context) -> PathBuf {
    ctx.user_data
        .join("runtime-packs")
        .join(format!("{LLAMA_PACK}.channel.json"))
}

fn current(ctx: &Context) -> Option<Release> {
    let base = seed()?;
    let newer = storage::read_bytes(&cache(ctx), 300000)
        .ok()
        .flatten()
        .and_then(|bytes| {
            let pair: Value = crate::json_compat::from_slice(&bytes).ok()?;
            verify(pair["raw"].as_str()?, pair["sig"].as_str()?).ok()
        });
    let cached = newer
        .filter(|r| advances(base, r))
        .unwrap_or_else(|| base.clone());
    // Cache eviction must not forget a newer authenticated activation while offline.
    let folder = ctx.user_data.join("runtime-packs");
    let held = storage::read_json(&folder.join(format!("active-{LLAMA_PACK}.json")))
        .ok()
        .flatten();
    let revision = held
        .as_ref()
        .and_then(|v| v["packRevision"].as_u64())
        .unwrap_or(0);
    if revision > cached.revision() {
        let path = folder
            .join("payloads")
            .join(format!("{LLAMA_PACK}-r{revision}"));
        if let Ok(active) = installed(&path) {
            if active.revision() == revision && advances(&cached, &active) {
                return Some(active);
            }
        }
    }
    Some(cached)
}

fn advances(held: &Release, next: &Release) -> bool {
    let build = |r: &Release| {
        r.doc["descriptor"]["engineVersion"]
            .as_str()
            .and_then(|s| s.strip_prefix('b'))
            .and_then(|s| s.parse::<u32>().ok())
    };
    next.revision() > held.revision()
        && build(next) > build(held)
        && held.doc["architectures"].as_array().is_some_and(|names| {
            names
                .iter()
                .all(|name| name.as_str().is_some_and(|v| next.supports(v)))
        })
}

pub(crate) fn supports(ctx: &Context, arch: &str) -> bool {
    super::super::engine_architectures::engine_runs(arch)
        || current(ctx).is_some_and(|release| release.supports(arch))
}

pub(super) fn metadata(ctx: &Context) -> Result<VerifiedMetadata, LocalError> {
    current(ctx)
        .and_then(|r| r.metadata())
        .ok_or_else(|| pack_error("signature_invalid"))
}

fn accept(ctx: &Context, candidate: Release) -> Result<(), String> {
    static WRITE: Mutex<()> = Mutex::new(());
    let _guard = WRITE.lock().map_err(|_| INVALID)?;
    let held = current(ctx).ok_or(INVALID)?;
    if !advances(&held, &candidate) {
        return if held.doc == candidate.doc {
            Ok(())
        } else {
            Err(INVALID.into())
        };
    }
    storage::write_json_atomic(
        &cache(ctx),
        &json!({"raw":candidate.raw,"sig":candidate.sig}),
    )
}

// Initiated by use of the catalog or a local model. Never wait for GitHub at app boot.
pub(crate) fn refresh(ctx: &Context) {
    if !cfg!(windows) || !metadata::resources(ctx).is_absolute() || !ctx.secret_authority_current()
    {
        return;
    }
    static DUE: Mutex<BTreeMap<PathBuf, std::time::Instant>> = Mutex::new(BTreeMap::new());
    let Ok(mut due) = DUE.lock() else {
        return;
    };
    if due
        .get(&ctx.user_data)
        .is_some_and(|last| last.elapsed() < Duration::from_secs(6 * 3600))
    {
        return;
    }
    due.insert(ctx.user_data.clone(), std::time::Instant::now());
    drop(due);
    let ctx = ctx.clone();
    std::thread::spawn(move || {
        let url=format!("https://github.com/Radovar-com/codevalanche-desktop-releases/releases/download/llama-engine/llama-{ARCH}.v1.json");
        let started = std::time::Instant::now();
        let read = |url: &str, max| {
            String::from_utf8(crate::release_asset::fetch(&ctx, url, max, started, INVALID).ok()?)
                .ok()
        };
        let Some(raw) = read(&url, 131072) else {
            return;
        };
        let Some(sig) = read(&format!("{url}.sig"), 256) else {
            return;
        };
        if let Ok(release) = verify(&raw, &sig) {
            if ctx.secret_authority_current() {
                let _ = accept(&ctx, release);
            }
        }
    });
}

pub(super) fn pending(ctx: &Context) -> bool {
    if !cfg!(windows) || !metadata::resources(ctx).is_absolute() {
        return false;
    }
    let path = ctx
        .user_data
        .join("runtime-packs")
        .join(format!("active-{LLAMA_PACK}.json"));
    let Ok(Some(active)) = storage::read_json(&path) else {
        return false;
    };
    current(ctx).is_some_and(|r| {
        active["packId"] == LLAMA_PACK
            && active["packRevision"]
                .as_u64()
                .is_some_and(|n| n > 0 && n < r.revision())
    })
}

// A swap must never be the first time we learn that a DLL or CLI flag is missing.
pub(super) fn probe(ctx: &Context, descriptor: &Value, root: &Path) -> Result<(), LocalError> {
    let fail = || pack_error("canary_failed");
    let _lease = packs::lease_payload(descriptor, root).map_err(|_| fail())?;
    if fs::read_dir(root).map_err(|_| fail())?.count()
        != descriptor["payload"].as_array().ok_or_else(fail)?.len()
    {
        return Err(fail());
    }
    let engine = NativeExecutable::leased(root.join("llama-server.exe")).map_err(|_| fail())?;
    let mut command = engine.base_command();
    let windows = system_root(ctx);
    command
        .current_dir(root)
        .env_clear()
        .env("SystemRoot", windows)
        .env("WINDIR", windows)
        .env("PATH", Path::new(windows).join("System32"))
        .arg("--help");
    let run = codevalanche_process_supervisor::bounded_probe::run(
        &mut command,
        Duration::from_secs(15),
        262144,
        &AtomicBool::new(false),
    )
    .map_err(|_| fail())?;
    let help = String::from_utf8_lossy(&run.stdout);
    let args = [
        "--jinja",
        "--cors-origins",
        "--parallel",
        "--mmproj",
        "--n-gpu-layers",
        "--ctx-size",
        "--api-key",
        "--no-webui",
    ];
    if run.success && args.iter().all(|arg| help.contains(arg)) {
        Ok(())
    } else {
        Err(fail())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn embedded_update_is_authenticated_for_this_target() {
        let release = verify(SEED.0, SEED.1).unwrap();
        assert_eq!(release.revision(), 4);
        for arch in ["lfm3", "muse-glimmer", "nemochonk", "inkling2_loop"] {
            assert!(release.supports(arch));
        }
        assert!(!release.supports("dflash"));
        assert!(verify(&SEED.0.replace("b13572", "b13573"), SEED.1).is_err());
        assert!(verify(SEED.0, "").is_err());
        let mut next = release.clone();
        next.doc["descriptor"]["packRevision"] = json!(5);
        assert!(!advances(&release, &next));
        next.doc["descriptor"]["engineVersion"] = json!("b13573");
        assert!(advances(&release, &next));
        assert!(!advances(&next, &release));
        next.doc["architectures"] = json!(["lfm3"]);
        assert!(!advances(&release, &next));
        for key in [
            "packId",
            "arch",
            "engineVersion",
            "entrypoint",
            "packRevision",
        ] {
            let mut other = release.doc.clone();
            other["descriptor"][key] = Value::Null;
            assert!(!check(&other));
        }
        let mut other = release.doc.clone();
        other["descriptor"]["payload"][0]["file"] = json!("../another.exe");
        assert!(!check(&other));
    }
}
