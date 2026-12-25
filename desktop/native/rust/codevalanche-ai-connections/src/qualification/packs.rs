//! Runtime descriptors retain their existing signed bytes and payload closure.
use crate::{storage, Context};
use base64::Engine;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
pub use codevalanche_engine_control::windows_packs;
const CODEX: &str = if windows_packs::ARM64 {
    include_str!("../../../../../runtime-packs/codex-cli-0.179.0-win32-arm64.codevalanche-runtime-pack.json")
} else {
    include_str!("../../../../../runtime-packs/codex-cli-0.179.0-win32-x64.codevalanche-runtime-pack.json")
};
const LLAMA: &str = if windows_packs::ARM64 {
    include_str!("../../../../../runtime-packs/llama-cpp-b12977-arm64.codevalanche-runtime-pack.json")
} else {
    include_str!("../../../../../runtime-packs/llama-cpp-b12977.codevalanche-runtime-pack.json")
};
const KEY: &str = include_str!("../../../../../runtime-packs/codevalanche-pack-signing-public.pem");
pub fn descriptor(id: &str) -> Result<Value, String> {
    crate::json_compat::from_str(match id {
        windows_packs::CODEX => CODEX,
        windows_packs::LLAMA => LLAMA,
        _ => return Err("runtime_pack_not_approved".into()),
    })
    .map_err(|_| "descriptor_invalid".into())
}
/// Whether a Codex descriptor is an older release than the one this app ships.
pub fn behind_bundled_codex(descriptor: &Value) -> bool {
    descriptor["engineVersion"].as_str().is_some_and(|version| {
        super::manifest::version_core(version) < super::manifest::version_core(windows_packs::CODEX_VERSION)
    })
}
pub fn verify_pack_signature(raw: &str, sig: &str) -> bool {
    let der = KEY
        .lines()
        .filter(|l| !l.starts_with('-'))
        .collect::<String>();
    let Ok(der) = base64::engine::general_purpose::STANDARD.decode(der) else {
        return false;
    };
    if der.len() != 44 {
        return false;
    }
    let Ok(sig) = base64::engine::general_purpose::STANDARD.decode(sig.trim()) else {
        return false;
    };
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, &der[12..])
        .verify(raw.replace("\r\n", "\n").as_bytes(), &sig)
        .is_ok()
}
pub fn canonical_descriptor(v: &Value) -> Result<String, String> {
    let mut fields = Vec::new();
    for key in [
        "format",
        "packId",
        "engine",
        "engineVersion",
        "packRevision",
        "os",
        "arch",
        "accelerators",
        "artifactFormats",
        "operations",
        "protocolVersions",
        "entrypoint",
    ] {
        fields.push(format!(
            "{}:{}",
            serde_json::to_string(key).unwrap(),
            v.get(key).ok_or("descriptor_invalid")?
        ));
    }
    let rows = v["payload"].as_array().ok_or("descriptor_invalid")?;
    let mut payload = vec![];
    for row in rows {
        let mut r = vec![];
        for key in ["file", "sizeBytes", "sha256"] {
            r.push(format!(
                "{}:{}",
                serde_json::to_string(key).unwrap(),
                row.get(key).ok_or("descriptor_invalid")?
            ));
        }
        payload.push(format!("{{{}}}", r.join(",")));
    }
    fields.push(format!("\"payload\":[{}]", payload.join(",")));
    Ok(format!("{{{}}}", fields.join(",")))
}
pub fn descriptor_hash(v: &Value) -> Result<String, String> {
    Ok(format!(
        "{:x}",
        Sha256::digest(canonical_descriptor(v)?.as_bytes())
    ))
}
pub fn verify_payload(v: &Value, root: &Path) -> Result<(), String> {
    lease_payload(v, root).map(|_| ())
}
/// Kernel-held file identities span the canary and pointer publication on Windows.
pub fn lease_payload(v: &Value, root: &Path) -> Result<Vec<std::fs::File>, String> {
    use std::io::Read;
    if !root.is_absolute() {
        return Err("payload_invalid".into());
    }
    let mut leases = Vec::new();
    for row in v["payload"].as_array().ok_or("descriptor_invalid")? {
        let file = row["file"].as_str().ok_or("descriptor_invalid")?;
        if file.contains(['\\', ':'])
            || file
                .split('/')
                .any(|p| p.is_empty() || p == "." || p == "..")
        {
            return Err("payload_invalid".into());
        }
        let path = root.join(file);
        match storage::read_bytes(&path, 0) {
            Err(code) if code == "profile_file_too_large" => {}
            Ok(Some(_)) => {}
            _ => return Err("payload_invalid".into()),
        };
        #[cfg(not(test))]
        let opened = codevalanche_engine_control::artifact_lease::open_immutable_read(&path);
        #[cfg(test)]
        let opened = super::update_stand::open_for_lease(&path);
        let mut handle = opened.map_err(|_| "payload_invalid")?;
        let size = row["sizeBytes"].as_u64().ok_or("payload_invalid")?;
        if handle.metadata().map_err(|_| "payload_invalid")?.len() != size {
            return Err("payload_invalid".into());
        }
        let expected = row["sha256"].as_str().unwrap_or_default();
        // The file is held open against replacement now; an identical file
        // this app already hashed to the same sum is not read again.
        let identity = crate::executable::fingerprint(&path);
        if identity.as_deref().is_some_and(|identity| verified::holds(&path, identity, expected)) {
            leases.push(handle);
            continue;
        }
        let mut hasher = Sha256::new();
        let mut chunk = [0u8; 65536];
        loop {
            let n = handle.read(&mut chunk).map_err(|_| "payload_invalid")?;
            if n == 0 {
                break;
            }
            hasher.update(&chunk[..n]);
        }
        if row["sha256"] != format!("{:x}", hasher.finalize()) {
            return Err("payload_invalid".into());
        }
        if let Some(identity) = identity {
            verified::remember(&path, identity, expected);
        }
        leases.push(handle);
    }
    Ok(leases)
}
/// Drum zi 28 Nov 2026: every Codex permission read, Codex run and model
/// list checked the Codex pack again, and the pack is 549 MB: on the owner's
/// PC the permission menu took a median 6.5 s, three checks per read. A
/// payload file keeps its verdict for as long as it is the same file (volume,
/// file index, size, creation and last-write time) and for at most
/// [`verified::FRESH`]; any other file, or a later one, is hashed again.
mod verified {
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};
    pub(super) const FRESH: Duration = Duration::from_secs(10 * 60);
    fn memo() -> std::sync::MutexGuard<'static, HashMap<PathBuf, (String, String, Instant)>> {
        static MEMO: OnceLock<Mutex<HashMap<PathBuf, (String, String, Instant)>>> = OnceLock::new();
        MEMO.get_or_init(Mutex::default).lock().unwrap_or_else(|e| e.into_inner())
    }
    pub(super) fn holds(path: &Path, identity: &str, sha256: &str) -> bool {
        !sha256.is_empty()
            && memo().get(path).is_some_and(|(seen, sum, at)| seen == identity && sum == sha256 && at.elapsed() < FRESH)
    }
    pub(super) fn remember(path: &Path, identity: String, sha256: &str) {
        let mut memo = memo();
        if memo.len() >= 512 {
            memo.clear();
        }
        memo.insert(path.to_path_buf(), (identity, sha256.to_owned(), Instant::now()));
    }
}
pub fn resolve_active(ctx: &Context, id: &str) -> Result<(Value, PathBuf), String> {
    if ![windows_packs::CODEX, windows_packs::LLAMA].contains(&id) {
        return Err("runtime_pack_not_approved".into());
    }
    let pointer = storage::read_json(
        &ctx.user_data
            .join("runtime-packs")
            .join(format!("active-{id}.json")),
    )?
    .ok_or("runtime_pack_missing")?;
    validate_pointer(ctx, id, &pointer)
}
pub(crate) fn validate_pointer(ctx: &Context, id:&str, pointer: &Value) -> Result<(Value,PathBuf),String> {
    if ![
        "codevalanche-runtime-pack-activation/v1",
        "creator-runtime-pack-activation/v1",
    ]
    .contains(&pointer["format"].as_str().unwrap_or(""))
        || pointer["packId"] != id
    {
        return Err("runtime_pack_verification_failed".into());
    }
    let root = PathBuf::from(
        pointer["payloadRoot"]
            .as_str()
            .ok_or("runtime_pack_verification_failed")?,
    );
    let revision = pointer["packRevision"]
        .as_u64()
        .filter(|n| *n > 0 && *n <= 9007199254740991)
        .ok_or("runtime_pack_verification_failed")?;
    let owned = ctx
        .user_data
        .join("runtime-packs/payloads")
        .join(format!("{id}-r{revision}"));
    if root != owned {
        return Err("runtime_pack_verification_failed".into());
    }
    let mut expected = descriptor(id)?;
    let mut thumbprint =
        "4345fbc3f2e203b3a7f7ec543e3fbe865524991f959ea34aeb3c07bddf2f3ada".to_owned();
    #[cfg(feature = "local-ai")]
    if pointer["descriptor"] != expected && id == windows_packs::LLAMA {
        expected = crate::local_ai::runtime_packs::channel::anchored(&root)?;
    }
    if pointer["descriptor"] != expected && id == windows_packs::CODEX {
        let pack = super::manifest::anchored_pack(ctx, &root)?;
        expected = super::manifest::codex_descriptor(&pack)?;
        thumbprint = pack["publisher"]["thumbprintSha256"]
            .as_str()
            .ok_or("runtime_pack_verification_failed")?
            .into();
    }
    if pointer["descriptor"] != expected
        || pointer["packRevision"] != expected["packRevision"]
        || pointer["descriptorSha256"] != descriptor_hash(&expected)?
    {
        return Err("runtime_pack_verification_failed".into());
    }
    let identities = expected["payload"]
        .as_array()
        .ok_or("payload_invalid")?
        .iter()
        .map(|row| {
            let path = root.join(row["file"].as_str().ok_or("payload_invalid")?);
            crate::executable::fingerprint(&path).ok_or("payload_invalid")
        })
        .collect::<Result<Vec<_>, _>>()?;
    let key = serde_json::to_string(&serde_json::json!([
        root,
        pointer["descriptorSha256"],
        thumbprint,
        identities
    ]))
    .map_err(|_| "runtime_pack_verification_failed")?;
    static VERIFIED: std::sync::Mutex<std::collections::BTreeSet<String>> =
        std::sync::Mutex::new(std::collections::BTreeSet::new());
    if !VERIFIED
        .lock()
        .map_err(|_| "runtime_pack_verification_failed")?
        .contains(&key)
    {
        let _leases = lease_payload(&expected, &root)?;
        if id == windows_packs::CODEX {
            verify_codex_publisher(
                ctx,
                &root.join(expected["entrypoint"].as_str().ok_or("payload_invalid")?),
                &thumbprint,
            )?;
        }
        let mut cache = VERIFIED
            .lock()
            .map_err(|_| "runtime_pack_verification_failed")?;
        if cache.len() >= 64 {
            cache.clear()
        }
        cache.insert(key);
    }
    Ok((expected, root))
}
pub fn verify_npm_signature(version: &str, sha512: &str, signature: &str) -> bool {
    let key="MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEY6Ya7W++7aUPzvMTrezH6Ycx3c+HOKYCcNGybJZSCJq/fd7Qa8uuAKtdIkUQtQiEKERhAmE5lMMJhP8OkDOa2g==";
    #[cfg(test)]
    let stand = super::update_stand::held();
    #[cfg(test)]
    let key = stand.as_ref().map_or(key, |stand| stand.npm_key.as_str());
    let Ok(key) = base64::engine::general_purpose::STANDARD.decode(key) else {
        return false;
    };
    let Ok(sig) = base64::engine::general_purpose::STANDARD.decode(signature) else {
        return false;
    };
    let message = format!("@openai/codex@{version}:sha512-{sha512}");
    key.len() == 91
        && ring::signature::UnparsedPublicKey::new(
            &ring::signature::ECDSA_P256_SHA256_ASN1,
            &key[26..],
        )
        .verify(message.as_bytes(), &sig)
        .is_ok()
}
pub fn verify_codex_publisher(ctx: &Context, path: &Path, thumbprint: &str) -> Result<(), String> {
    #[cfg(test)]
    if let Some(stand) = super::update_stand::held() {
        let program = std::fs::read(path).map_err(|_| "publisher_invalid")?;
        let known = stand.signed_programs.contains(&format!("{:x}", Sha256::digest(program)));
        return known.then_some(()).ok_or_else(|| "publisher_invalid".into());
    }
    if !cfg!(windows) {
        return Err("publisher_invalid".into());
    }
    let os = ctx
        .env("SystemRoot")
        .or_else(|| ctx.env("SYSTEMROOT"))
        .unwrap_or("C:\\Windows");
    let script="$ErrorActionPreference='Stop';$signature=Get-AuthenticodeSignature -LiteralPath $env:CODEVALANCHE_PROCESS_SUPERVISOR_SIGNATURE_TARGET;$subject=if($null -ne $signature.SignerCertificate){$signature.SignerCertificate.Subject}else{$null};$thumbprint=if($null -ne $signature.SignerCertificate){$signature.SignerCertificate.Thumbprint}else{$null};[pscustomobject]@{status=[string]$signature.Status;subject=$subject;thumbprint=$thumbprint}|ConvertTo-Json -Compress";
    let mut command = std::process::Command::new(
        Path::new(os).join("System32/WindowsPowerShell/v1.0/powershell.exe"),
    );
    command
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env_clear()
        .env("SystemRoot", os)
        .env("WINDIR", os)
        .env("CODEVALANCHE_PROCESS_SUPERVISOR_SIGNATURE_TARGET", path);
    let output = codevalanche_platform::bounded_probe::run(
        &mut command,
        std::time::Duration::from_secs(30),
        65536,
        &std::sync::atomic::AtomicBool::new(false),
    )
    .map_err(|_| "publisher_invalid")?;
    let v: Value =
        crate::json_compat::from_slice(&output.stdout).map_err(|_| "publisher_invalid")?;
    let subject = v["subject"].as_str().ok_or("publisher_invalid")?.trim();
    let cert = v["thumbprint"]
        .as_str()
        .ok_or("publisher_invalid")?
        .trim()
        .to_ascii_uppercase();
    if !output.success
        || v["status"] != "Valid"
        || format!("{:x}", Sha256::digest(subject.as_bytes()))
            != "308ceaf94b7784108ba3dc76bd87a6614ce5d4ab73b3d0857f1ce828598dbcb3"
        || format!("{:x}", Sha256::digest(cert.as_bytes())) != thumbprint
    {
        return Err("publisher_invalid".into());
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/local-models/fn2-packs.rs"
    ));
}

#[cfg(test)]
mod verified_payload_tests {
    use super::*;
    use serde_json::json;

    fn pack(dir: &Path, bytes: &[u8]) -> Value {
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        std::fs::write(dir.join("bin/tool.exe"), bytes).unwrap();
        json!({"payload":[{"file":"bin/tool.exe","sizeBytes":bytes.len(),"sha256":format!("{:x}", Sha256::digest(bytes))}]})
    }

    #[test]
    fn a_payload_file_already_verified_is_not_hashed_again_until_it_changes() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("pack");
        let descriptor = pack(&root, b"first build of the tool");
        let path = root.join("bin/tool.exe");
        #[cfg(target_os = "linux")]
        let lease_fixture = {
            use super::super::update_stand;
            use codevalanche_engine_control::artifact_lease::open_immutable_read;

            // Verify the native refusal before exercising the cache with a plain handle.
            assert!(update_stand::held().is_none());
            assert!(matches!(
                open_immutable_read(&path),
                Err(err) if err.kind() == std::io::ErrorKind::Unsupported
            ));
            assert!(matches!(
                lease_payload(&descriptor, &root),
                Err(code) if code == "payload_invalid"
            ));
            update_stand::scoped_empty_stand()
        };
        assert!(crate::executable::fingerprint(&path).is_some(), "a plain file has an identity");
        lease_payload(&descriptor, &root).expect("verified once");
        let identity = crate::executable::fingerprint(&path).unwrap();
        let sum = descriptor["payload"][0]["sha256"].as_str().unwrap();
        assert!(verified::holds(&path, &identity, sum), "the verdict is kept for this exact file");
        assert!(!verified::holds(&path, &identity, "0000"), "another expected sum is not this verdict");
        lease_payload(&descriptor, &root).expect("still verified");

        // The same size, other bytes, written later: a different file, hashed and refused.
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(&path, b"other build of the tool!").unwrap();
        let changed = json!({"payload":[{"file":"bin/tool.exe","sizeBytes":24,"sha256":sum}]});
        assert_eq!(lease_payload(&changed, &root).unwrap_err(), "payload_invalid");
        #[cfg(target_os = "linux")]
        {
            drop(lease_fixture);
            assert!(super::super::update_stand::held().is_none());
            assert!(matches!(
                super::super::update_stand::open_for_lease(&path),
                Err(err) if err.kind() == std::io::ErrorKind::Unsupported
            ));
        }
    }

    /// A measurement, not a check (without the variable it returns at once): run by hand with
    /// `CODEVALANCHE_MEASURE_PACK_POINTER=<profile>\runtime-packs\active-codex-cli-win32-x64.json`
    /// and `--nocapture`. It only reads the pack.
    #[test]
    fn measure_a_real_pack_lease_before_and_after_its_verdict_is_kept() {
        let Some(pointer) = std::env::var_os("CODEVALANCHE_MEASURE_PACK_POINTER") else { return };
        let pointer: Value = serde_json::from_slice(&std::fs::read(pointer).unwrap()).unwrap();
        let root = PathBuf::from(pointer["payloadRoot"].as_str().unwrap());
        for round in ["first (hashes the whole pack)", "second (verdict kept)", "third (verdict kept)"] {
            let started = std::time::Instant::now();
            let leases = lease_payload(&pointer["descriptor"], &root).expect("the real pack verifies");
            println!("lease {round}: {} files, {} ms", leases.len(), started.elapsed().as_millis());
        }
    }
}
