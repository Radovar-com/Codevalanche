//! Resolve the signed or bundled metadata before touching a payload.
use super::*;

pub(super) struct Source {
    pub(super) descriptor: String,
    pub(super) url: String,
    pub(super) size: usize,
    pub(super) sha256: String,
    pub(super) sha512: String,
    pub(super) payload: String,
    pub(super) archive: String,
}

pub(super) fn pinned_npm_signature(arm64: bool) -> &'static str {
    if arm64 {
        "MEUCIQCg0dtVivv0dpYojCRnTyEVq0j7CozmrZyd5jHsGoshZQIgfxAdx8s2mYx7gRC+66WbDYfLQ2kbTNh0AM5lH5O4HjE="
    } else {
        "MEUCID4uw2xAh/LDtTED85BrISZinR8hXUBzTC4v2KfaxBjKAiEA2GtZokuiQxcvyHu4bUFS7hUzKFxDUU4FExKyVqT1dYM="
    }
}

pub(super) struct VerifiedMetadata {
    pub(super) source: Source,
    pub(super) descriptor: Value,
    pub(super) manifest: Option<(String, String)>,
    pub(super) thumbprint: String,
}

pub(super) fn resources(ctx: &Context) -> &Path {
    Path::new(
        ctx.env("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH")
            .unwrap_or(""),
    )
}

fn required_file(path: &Path, limit: usize, code: &str) -> Result<Vec<u8>, LocalError> {
    storage::read_bytes(path, limit)
        .map_err(|_| pack_error(code))?
        .ok_or_else(|| pack_error(code))
}

fn signed_descriptor(
    s: &mut Source,
    signed: &crate::qualification::manifest::SignedSource,
) -> Result<(String, Value), LocalError> {
    let invalid = || pack_error("descriptor_invalid");
    let pack = &signed.manifest["codexPack"];
    let version = pack["cliVersion"].as_str().ok_or_else(invalid)?;
    s.descriptor = format!("codex-cli-{version}-win32-{ARCH}.codevalanche-runtime-pack.json");
    s.url = format!("https://registry.npmjs.org/@openai/codex/-/codex-{version}-win32-{ARCH}.tgz");
    s.archive = format!("openai-codex-{version}-win32-{ARCH}.tgz");
    s.size = pack["archive"]["sizeBytes"].as_u64().ok_or_else(invalid)? as usize;
    s.sha256 = pack["archive"]["sha256"]
        .as_str()
        .ok_or_else(invalid)?
        .into();
    s.sha512 = pack["archive"]["sha512"]
        .as_str()
        .ok_or_else(invalid)?
        .into();
    Ok((
        pack["descriptor"].as_str().ok_or_else(invalid)?.to_string(),
        signed.descriptor.clone(),
    ))
}

fn bundled_descriptor(
    metadata: &Path,
    id: &str,
    name: &str,
) -> Result<(String, Value), LocalError> {
    let bytes = required_file(&metadata.join(name), 1024 * 1024, "descriptor_invalid")?;
    let raw = String::from_utf8(bytes).map_err(|_| pack_error("descriptor_invalid"))?;
    let descriptor: Value =
        crate::json_compat::from_str(&raw).map_err(|_| pack_error("descriptor_invalid"))?;
    if descriptor != packs::descriptor(id).map_err(|_| pack_error("descriptor_invalid"))? {
        return Err(pack_error("descriptor_invalid"));
    }
    Ok((raw, descriptor))
}

pub(super) fn load(
    ctx: &Context,
    id: &str,
    from: Option<&str>,
) -> Result<VerifiedMetadata, LocalError> {
    if id == LLAMA_PACK && from.is_none() {
        return super::channel::metadata(ctx);
    }
    let mut s = source(id);
    let metadata = resources(ctx).join("runtime-packs");
    let signed = if from == Some("manifest") {
        if id != CODEX_PACK {
            return Err(pack_error("descriptor_invalid"));
        }
        Some(
            crate::qualification::manifest::current_codex_source(ctx)
                .map_err(|_| pack_error("signature_invalid"))?,
        )
    } else {
        None
    };
    let (raw, descriptor) = if let Some(signed) = &signed {
        signed_descriptor(&mut s, signed)?
    } else {
        bundled_descriptor(&metadata, id, &s.descriptor)?
    };
    // A signed list can be older than this app; its Codex is refused before
    // the download, not after it.
    if id == CODEX_PACK && packs::behind_bundled_codex(&descriptor) {
        return Err(pack_error("rollback_refused"));
    }
    let manifest = signed
        .as_ref()
        .map(|s| (s.bytes.clone(), s.signature.clone()));
    let thumbprint = match &signed {
        Some(signed) => signed.manifest["codexPack"]["publisher"]["thumbprintSha256"]
            .as_str()
            .ok_or_else(|| pack_error("publisher_invalid"))?,
        None => "4345fbc3f2e203b3a7f7ec543e3fbe865524991f959ea34aeb3c07bddf2f3ada",
    }
    .to_owned();
    if id == CODEX_PACK {
        let signature = signed
            .as_ref()
            .and_then(|s| s.manifest["codexPack"]["publisher"]["npmSignature"].as_str())
            .unwrap_or_else(|| pinned_npm_signature(ARM64));
        if !packs::verify_npm_signature(
            &format!(
                "{}-win32-{ARCH}",
                descriptor["engineVersion"].as_str().unwrap_or("")
            ),
            &s.sha512,
            signature,
        ) {
            return Err(pack_error("publisher_invalid"));
        }
    }
    if id == LLAMA_PACK {
        let sig = required_file(
            &metadata.join(format!("{}.sig", s.descriptor)),
            4096,
            "signature_invalid",
        )?;
        if !packs::verify_pack_signature(&raw, &String::from_utf8_lossy(&sig)) {
            return Err(pack_error("signature_invalid"));
        }
    }
    Ok(VerifiedMetadata {
        source: s,
        descriptor,
        manifest,
        thumbprint,
    })
}
