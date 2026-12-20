//! Native lease of the exact source-pinned runtime payload closure. This is
//! integrity/lifetime binding, never measured backend memory qualification.
use crate::artifact_lease::open_immutable_read;
use codevalanche_sha256::{to_hex, Sha256};
use serde_json::Value;
use std::{
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::Arc,
};

// RUNTIME_PACK_ACTIVATION_FORMAT: owned by lib/ai/runtimePackPointers.ts.
include!("runtime_pack_lease_wire_constants.generated.rs");

/// Which pack and engine build a lease is holding, read from the descriptor.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RuntimePackSourceIdentity {
    pub pack_id: String,
    pub pack_revision: u32,
    pub engine_version: String,
    pub descriptor_sha256: String,
}

pub struct LeasedRuntimePack {
    _files: Vec<File>,
    identity: RuntimePackSourceIdentity,
    executable: PathBuf,
    activation: PathBuf,
}
fn hash(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    to_hex(&h.finalize())
}
fn text<'a>(v: &'a Value, k: &str) -> Result<&'a str, String> {
    v.get(k)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("runtime_descriptor_field:{k}"))
}
fn ordered(v: &Value, keys: &[&str]) -> Result<String, String> {
    let mut fields = vec![];
    for key in keys {
        let value = v
            .get(*key)
            .ok_or_else(|| format!("runtime_descriptor_field:{key}"))?;
        fields.push(format!("{}:{}", serde_json::to_string(key).unwrap(), value));
    }
    Ok(format!("{{{}}}", fields.join(",")))
}
/// Match the existing TS descriptor reader's explicit property order, including
/// payload row normalization, before comparing its pinned canonical digest.
fn canonical_descriptor(v: &Value) -> Result<String, String> {
    let mut fields = vec![];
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
            v.get(key)
                .ok_or_else(|| format!("runtime_descriptor_field:{key}"))?
        ));
    }
    let rows = v
        .get("payload")
        .and_then(Value::as_array)
        .ok_or("runtime_payload_missing")?;
    let payload = rows
        .iter()
        .map(|r| ordered(r, &["file", "sizeBytes", "sha256"]))
        .collect::<Result<Vec<_>, _>>()?;
    fields.push(format!("\"payload\":[{}]", payload.join(",")));
    Ok(format!("{{{}}}", fields.join(",")))
}
/// The activation field a TEST runtime pack uses to attest a substitute payload
/// closure (`{"entrypoint", "payload":[{file,sizeBytes,sha256}]}`) for the
/// shipped descriptor. Only a `test-runtime-pack` build reads it; every other
/// build refuses an activation that carries it.
const TEST_PAYLOAD_FIELD: &str = "testPayload";

impl LeasedRuntimePack {
    pub fn open(activation: &Path, executable: &Path) -> Result<Arc<Self>, String> {
        Self::open_checked(activation, executable, cfg!(feature = "test-runtime-pack"))
    }
    fn open_checked(
        activation: &Path,
        executable: &Path,
        allow_test_payload: bool,
    ) -> Result<Arc<Self>, String> {
        let mut pointer =
            open_immutable_read(activation).map_err(|e| format!("runtime_pointer_lease:{e}"))?;
        if pointer.metadata().map_err(|e| e.to_string())?.len() > 1024 * 1024 {
            return Err("runtime_pointer_too_large".into());
        }
        let mut bytes = vec![];
        pointer.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        let value: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        if text(&value, "format")? != RUNTIME_PACK_ACTIVATION_FORMAT {
            return Err("runtime_activation_format".into());
        }
        // A product build never accepts a substituted payload, whatever else the
        // activation says; the test seam replaces ONLY the payload closure, and
        // the descriptor and its pinned digest stay production.
        let test_payload = value.get(TEST_PAYLOAD_FIELD);
        if test_payload.is_some() && !allow_test_payload {
            return Err("runtime_test_payload_refused".into());
        }
        let descriptor = value
            .get("descriptor")
            .ok_or("runtime_descriptor_missing")?;
        let attested = test_payload.unwrap_or(descriptor);
        let digest = hash(canonical_descriptor(descriptor)?.as_bytes());
        if text(&value, "descriptorSha256")? != digest {
            return Err("runtime_descriptor_digest_mismatch".into());
        }
        let identity = RuntimePackSourceIdentity {
            pack_id: text(descriptor, "packId")?.into(),
            pack_revision: u32::try_from(
                descriptor["packRevision"]
                    .as_u64()
                    .ok_or("runtime_revision_invalid")?,
            )
            .map_err(|_| "runtime_revision_invalid")?,
            engine_version: text(descriptor, "engineVersion")?.into(),
            descriptor_sha256: digest,
        };
        if text(&value, "packId")? != identity.pack_id
            || value["packRevision"].as_u64() != Some(u64::from(identity.pack_revision))
        {
            return Err("runtime_activation_identity_mismatch".into());
        }
        let expected = activation
            .parent()
            .ok_or("runtime_activation_parent_missing")?
            .join("payloads")
            .join(format!("{}-r{}", identity.pack_id, identity.pack_revision));
        let root = PathBuf::from(text(&value, "payloadRoot")?);
        if !root.is_absolute()
            || root.canonicalize().map_err(|e| e.to_string())?
                != expected.canonicalize().map_err(|e| e.to_string())?
        {
            return Err("runtime_payload_root_mismatch".into());
        }
        #[cfg(windows)]
        let directory = {
            use std::os::windows::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .read(true)
                .share_mode(1)
                .custom_flags(0x02000000)
                .open(&root)
                .map_err(|e| format!("runtime_directory_lease:{e}"))?
        };
        #[cfg(not(windows))]
        let directory = File::open(&root).map_err(|e| e.to_string())?;
        let mut files = vec![pointer, directory];
        let rows = attested["payload"]
            .as_array()
            .ok_or("runtime_payload_missing")?;
        let declared = rows
            .iter()
            .map(|row| text(row, "file").map(str::to_owned))
            .collect::<Result<std::collections::BTreeSet<_>, _>>()?;
        let actual = std::fs::read_dir(&root)
            .map_err(|e| e.to_string())?
            .map(|entry| {
                let entry = entry.map_err(|e| e.to_string())?;
                let kind = entry.file_type().map_err(|e| e.to_string())?;
                if !kind.is_file() || kind.is_symlink() {
                    return Err("runtime_payload_non_regular_entry".into());
                }
                entry
                    .file_name()
                    .into_string()
                    .map_err(|_| "runtime_payload_name_encoding".into())
            })
            .collect::<Result<std::collections::BTreeSet<_>, String>>()?;
        if actual != declared {
            return Err("runtime_payload_closure_mismatch".into());
        }
        for row in rows {
            let name = text(row, "file")?;
            if name.is_empty() || name.contains(['/', '\\', ':']) || name == "." || name == ".." {
                return Err("runtime_payload_path_invalid".into());
            }
            let mut file = open_immutable_read(&root.join(name))
                .map_err(|e| format!("runtime_payload_lease:{name}:{e}"))?;
            if !file.metadata().map_err(|e| e.to_string())?.is_file()
                || file.metadata().map_err(|e| e.to_string())?.len()
                    != row["sizeBytes"]
                        .as_u64()
                        .ok_or("runtime_payload_size_invalid")?
            {
                return Err(format!("runtime_payload_size_mismatch:{name}"));
            }
            let mut digest = Sha256::new();
            let mut block = [0u8; 65536];
            loop {
                let n = file.read(&mut block).map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                digest.update(&block[..n]);
            }
            if to_hex(&digest.finalize()) != text(row, "sha256")? {
                return Err(format!("runtime_payload_digest_mismatch:{name}"));
            }
            files.push(file);
        }
        let entry = root
            .join(text(attested, "entrypoint")?)
            .canonicalize()
            .map_err(|e| e.to_string())?;
        if executable.canonicalize().map_err(|e| e.to_string())? != entry {
            return Err("runtime_executable_mismatch".into());
        }
        Ok(Arc::new(Self {
            _files: files,
            identity,
            executable: entry,
            activation: activation.canonicalize().map_err(|e| e.to_string())?,
        }))
    }
    pub fn identity(&self) -> &RuntimePackSourceIdentity {
        &self.identity
    }
    pub fn executable(&self) -> &Path {
        &self.executable
    }
    pub fn activation_path(&self) -> &Path {
        &self.activation
    }
}

/// Builds a TEST runtime pack (feature `test-runtime-pack` only): the SHIPPED
/// descriptor, so the planner, the source profile pin and the independent
/// verifier see the production runtime identity, plus a `testPayload` that
/// attests the fake entrypoint actually written into the payload directory.
/// The closure, size, digest and entrypoint checks then run on that payload
/// exactly as they run on the real one.
#[cfg(feature = "test-runtime-pack")]
pub mod test_pack {
    use super::*;
    pub const PACK_ID: &str = "llama-cpp-vulkan-x64";

    /// Writes `<root>/runtime-packs/active-<pack>.json` and its payload
    /// directory holding `entrypoint` with `bytes`. Returns the activation
    /// pointer and the entrypoint path (the llama-server executable to name).
    pub fn write(root: &Path, entrypoint: &str, bytes: &[u8]) -> Result<(PathBuf, PathBuf), String> {
        let shipped: Value =
            serde_json::from_str(include_str!("../tests/fixtures/pinned-runtime-activation.json"))
                .map_err(|e| e.to_string())?;
        let descriptor = shipped["descriptor"].clone();
        let revision = descriptor["packRevision"].as_u64().ok_or("runtime_revision_invalid")?;
        let base = root.join("runtime-packs");
        let payload = base.join("payloads").join(format!("{PACK_ID}-r{revision}"));
        std::fs::create_dir_all(&payload).map_err(|e| e.to_string())?;
        let exe = payload.join(entrypoint);
        codevalanche_fs_journal::atomic::write_scratch_file(&exe, bytes).map_err(|e| e.to_string())?;
        let mut pointer = serde_json::json!({
            "format": RUNTIME_PACK_ACTIVATION_FORMAT,
            "packId": PACK_ID,
            "packRevision": revision,
            "descriptorSha256": hash(canonical_descriptor(&descriptor)?.as_bytes()),
            "payloadRoot": payload,
            "activatedAt": "2026-10-14T00:00:00.000Z",
            "descriptor": descriptor,
        });
        pointer[TEST_PAYLOAD_FIELD] = serde_json::json!({
            "entrypoint": entrypoint,
            "payload": [{"file": entrypoint, "sizeBytes": bytes.len(), "sha256": hash(bytes)}],
        });
        let activation = base.join(format!("active-{PACK_ID}.json"));
        codevalanche_fs_journal::atomic::replace_file(&activation, pointer.to_string().as_bytes()).map_err(|e| e.to_string())?;
        Ok((activation, exe))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(windows))]
    #[test]
    fn non_windows_admission_refuses_without_an_immutable_read_lease() {
        let (root, pointer, exe) = fixture();
        let error = open_immutable_read(&pointer).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::Unsupported);
        assert_eq!(error.to_string(), "immutable Windows read lease unavailable");
        let refusal = LeasedRuntimePack::open_checked(&pointer, &exe, false)
            .err()
            .expect("runtime admission must not replace a Windows immutable lease with a plain read");
        assert_eq!(refusal, "runtime_pointer_lease:immutable Windows read lease unavailable");
        std::fs::remove_dir_all(root).unwrap();
    }

    fn fixture() -> (PathBuf, PathBuf, PathBuf) {
        static NEXT:std::sync::atomic::AtomicUsize=std::sync::atomic::AtomicUsize::new(0);
        let root=std::env::temp_dir().join(format!("u13-pack-{}-{}-{}",std::process::id(),std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos(),NEXT.fetch_add(1,std::sync::atomic::Ordering::Relaxed)));
        let payload=root.join("payloads/synthetic-r1");
        std::fs::create_dir_all(&payload).unwrap();
        let exe=payload.join("synthetic.exe");
        std::fs::write(&exe,b"not executable").unwrap();
        let mut value:Value=serde_json::from_str(include_str!("../tests/fixtures/pinned-runtime-activation.json")).unwrap();
        value["format"]=serde_json::json!("codevalanche-runtime-pack-activation/v1");
        value["packId"]=serde_json::json!("synthetic");
        value["packRevision"]=serde_json::json!(1);
        value["payloadRoot"]=serde_json::json!(payload);
        value["descriptor"]["packId"]=serde_json::json!("synthetic");
        value["descriptor"]["packRevision"]=serde_json::json!(1);
        value["descriptor"]["entrypoint"]=serde_json::json!("synthetic.exe");
        value["descriptor"]["payload"]=serde_json::json!([{"file":"synthetic.exe","sizeBytes":14,"sha256":hash(b"not executable")}]);
        value["descriptorSha256"]=serde_json::json!(hash(canonical_descriptor(&value["descriptor"]).unwrap().as_bytes()));
        let pointer=root.join("active.json");
        std::fs::write(&pointer,value.to_string()).unwrap();
        (root,pointer,exe)
    }
    // Admission below requires the Windows immutable-read lease authority.
    #[cfg(windows)]
    #[test]
    fn payload_leases_survive_owner_clone_and_detect_same_size_tamper() {
        let (root,pointer,exe)=fixture();
        // The test seam substitutes source recognition only. Payload hashing,
        // closure verification and OS handle lifetime use the production code.
        let lease=LeasedRuntimePack::open_checked(&pointer,&exe, false).unwrap();
        let retained=lease.clone(); drop(lease);
        #[cfg(windows)] {
            assert!(std::fs::OpenOptions::new().write(true).open(&exe).is_err());
            assert!(std::fs::remove_file(&pointer).is_err());
        }
        assert_eq!(retained.executable(),exe.canonicalize().unwrap());
        drop(retained);
        std::fs::write(&exe,b"tampered bytes").unwrap();
        assert!(LeasedRuntimePack::open_checked(&pointer,&exe, false).err().unwrap().starts_with("runtime_payload_digest_mismatch"));
        std::fs::write(&exe,b"not executable").unwrap();
        std::fs::write(exe.parent().unwrap().join("extra.dll"),b"extra").unwrap();
        assert_eq!(LeasedRuntimePack::open_checked(&pointer,&exe, false).err().unwrap(),"runtime_payload_closure_mismatch");
        std::fs::remove_dir_all(root).unwrap();
    }
    // Admission below requires the Windows immutable-read lease authority.
    #[cfg(windows)]
    #[test]
    fn descriptor_and_executable_substitution_are_refused() {
        let (root,pointer,exe)=fixture();
        assert_eq!(LeasedRuntimePack::open_checked(&pointer,&pointer, false).err().unwrap(),"runtime_executable_mismatch");
        let mut value:Value=serde_json::from_slice(&std::fs::read(&pointer).unwrap()).unwrap();
        value["descriptor"]["engineVersion"]=serde_json::json!("tampered");
        std::fs::write(&pointer,value.to_string()).unwrap();
        assert_eq!(LeasedRuntimePack::open_checked(&pointer,&exe, false).err().unwrap(),"runtime_descriptor_digest_mismatch");
        std::fs::remove_dir_all(root).unwrap();
    }
    /// The shipped descriptor with a substituted payload attestation: what the
    /// test runtime pack writes (see `test_pack`), built here without the
    /// feature so the PRODUCTION refusal is proven in every build.
    #[cfg(windows)]
    fn shipped_with_test_payload() -> (PathBuf, PathBuf, PathBuf) {
        static NEXT:std::sync::atomic::AtomicUsize=std::sync::atomic::AtomicUsize::new(0);
        let root=std::env::temp_dir().join(format!("r2-test-pack-{}-{}",std::process::id(),NEXT.fetch_add(1,std::sync::atomic::Ordering::Relaxed)));
        let payload=root.join("payloads/llama-cpp-vulkan-x64-r1");
        std::fs::create_dir_all(&payload).unwrap();
        let exe=payload.join("llama-server.exe");
        std::fs::write(&exe,b"fake llama").unwrap();
        let mut value:Value=serde_json::from_str(include_str!("../tests/fixtures/pinned-runtime-activation.json")).unwrap();
        value["format"]=serde_json::json!(RUNTIME_PACK_ACTIVATION_FORMAT);
        value["packId"]=serde_json::json!("llama-cpp-vulkan-x64");
        value["packRevision"]=serde_json::json!(1);
        value["payloadRoot"]=serde_json::json!(payload);
        value["descriptorSha256"]=serde_json::json!(hash(canonical_descriptor(&value["descriptor"]).unwrap().as_bytes()));
        value[TEST_PAYLOAD_FIELD]=serde_json::json!({"entrypoint":"llama-server.exe","payload":[{"file":"llama-server.exe","sizeBytes":10,"sha256":hash(b"fake llama")}]});
        let pointer=root.join("active.json");
        std::fs::write(&pointer,value.to_string()).unwrap();
        (root,pointer,exe)
    }
    // Admission below requires the Windows immutable-read lease authority.
    #[cfg(windows)]
    #[test]
    fn a_product_build_refuses_any_activation_carrying_a_test_payload() {
        let (root,pointer,exe)=shipped_with_test_payload();
        assert_eq!(LeasedRuntimePack::open_checked(&pointer,&exe,false).err().unwrap(),"runtime_test_payload_refused");
        // With the seam, the identity is the production one and the substituted
        // payload is still verified byte for byte.
        let lease=LeasedRuntimePack::open_checked(&pointer,&exe,true).unwrap();
        assert_eq!(lease.identity().descriptor_sha256,"e63e9d8ee19e35e2420e55a689de76b87e49d0a8b2e8bc8c278b3d4024ef2248");
        drop(lease);
        std::fs::write(&exe,b"tampered!!").unwrap();
        assert!(LeasedRuntimePack::open_checked(&pointer,&exe,true).err().unwrap().starts_with("runtime_payload_digest_mismatch"));
        assert_eq!(LeasedRuntimePack::open(&pointer,&exe).is_ok(), false);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn canonical_descriptor_uses_existing_reader_order() {
        let raw: Value = serde_json::from_str(include_str!(
            "../tests/fixtures/pinned-runtime-activation.json"
        ))
        .unwrap();
        assert_eq!(
            hash(canonical_descriptor(&raw["descriptor"]).unwrap().as_bytes()),
            "e63e9d8ee19e35e2420e55a689de76b87e49d0a8b2e8bc8c278b3d4024ef2248"
        );
    }
}
