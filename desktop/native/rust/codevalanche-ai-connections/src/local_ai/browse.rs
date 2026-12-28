use super::*;
use sha2::{Digest, Sha256};
#[path = "browse_projection.rs"]
mod projection;
pub use projection::{normalize_detail, normalize_search};
pub fn tag(repo: &str, quant: &str) -> String {
    let mut base = sanitize(&repo.replace('/', "."));
    if base.len() > 55 {
        base = format!(
            "{}-{}",
            &base[..46],
            &format!("{:x}", Sha256::digest(repo.as_bytes()))[..8]
        );
    }
    let mut variant = sanitize(quant);
    if variant.len() > 24 {
        variant = format!(
            "{}-{}",
            &variant[..15],
            &format!("{:x}", Sha256::digest(quant.as_bytes()))[..8]
        );
    }
    format!("{base}:{variant}")
}
fn sanitize(s: &str) -> String {
    let mut result = String::new();
    let mut hyphen = false;
    for b in s.to_ascii_lowercase().bytes() {
        if b.is_ascii_alphanumeric() || b"._-".contains(&b) {
            result.push(char::from(b));
            hyphen = false;
        } else if !hyphen {
            result.push('-');
            hyphen = true;
        }
    }
    let s = result.trim_matches(['-', '.', '_']);
    if s.is_empty() {
        "model".into()
    } else {
        s.into()
    }
}
/// Bug 11: a split GGUF part name `<prefix>-0000i-of-0000N.gguf` as
/// `(prefix, i, N)`, the numbering llama.cpp's gguf-split writes and loads
/// from the first part.
fn split_part(file: &str) -> Option<(&str, u32, u32)> {
    codevalanche_engine_control::catalog::split_gguf_part(file)
        .filter(|&(_, _, count)| count <= 64)
}
/// A repository file path the download door accepts: a plain `.gguf` name,
/// at the root or inside ONE folder (the folder-per-quant layout); answers
/// `(folder, name)`.
fn repo_file(path: &str) -> Option<(Option<&str>, &str)> {
    let plain = |s: &str| {
        !s.is_empty()
            && s.len() <= 255
            && !s.starts_with('.')
            && !s.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
            && !s.chars().any(char::is_control)
    };
    let (folder, name) = match path.split_once('/') {
        Some((folder, name)) => (Some(folder), name),
        None => (None, path),
    };
    (folder.is_none_or(plain) && plain(name) && name.to_ascii_lowercase().ends_with(".gguf"))
        .then_some((folder, name))
}
fn repo_valid(repo: &str) -> bool {
    projection::repo_valid(repo)
}
fn valid_quant(label: &str) -> bool {
    !label.is_empty() && label.len() <= 32
        && label.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

// Keep established coordinates first. Resolve collisions in path order, not
// Hub listing order or size order. Both tag() and the storage id fold case.
fn assign_variants(
    detail: &mut Value,
    previous: impl Fn(&Value) -> Option<String>,
) {
    let Some(repo) = detail["repoId"].as_str().map(str::to_owned) else { return };
    let Some(rows) = detail["quants"].as_array_mut() else { return };
    let mut order = rows.iter_mut().map(|q| {
        let saved = previous(q).filter(|label| valid_quant(label));
        (saved, q)
    }).collect::<Vec<_>>();
    order.sort_by(|(a, x), (b, y)| {
        b.is_some().cmp(&a.is_some()).then_with(|| x["file"].as_str().cmp(&y["file"].as_str()))
    });
    let mut tags = std::collections::BTreeSet::new();
    let mut names = std::collections::BTreeSet::new();
    for (saved, row) in order {
        let (Some(file), Some(original)) = (row["file"].as_str(), row["quant"].as_str()) else {
            continue;
        };
        let base = file.rsplit_once('/').map_or(file, |(_, name)| name);
        let Some((stem, _)) = base.rsplit_once('.') else {
            continue;
        };
        let stem = split_part(base).map_or(stem, |(prefix, _, _)| prefix);
        let preferred = saved.or_else(|| projection::marker(stem))
            .unwrap_or_else(|| original.to_owned());
        let mut label = preferred.clone();
        let mut attempt = 0u32;
        loop {
            let tag = tag(&repo, &label);
            let name = sanitize(&label);
            if valid_quant(&label) && !tags.contains(&tag) && !names.contains(&name) {
                tags.insert(tag);
                names.insert(name);
                break;
            }
            // Use the full path, including the folder. Identical bytes can
            // still be published as distinct options.
            let prefix = sanitize(&preferred);
            let digest = format!("{:x}", Sha256::digest(format!("{file}:{attempt}").as_bytes()));
            label = format!("{}-{}", &prefix[..prefix.len().min(11)], &digest[..12]);
            attempt += 1;
        }
        row["quant"] = json!(label);
    }
}

#[cfg(test)]
pub fn artifact_spec(v: &Value, now: i64) -> Result<Value, LocalError> {
    resolve_spec(None, v, now)
}

pub(super) fn resolve_spec(ctx: Option<&Context>, v: &Value, now: i64) -> Result<Value, LocalError> {
    let invalid = |code: &str| {
        LocalError::new(
            400,
            code,
            "The discovered artifact coordinates are invalid.",
        )
    };
    let text = |key: &str| crate::trim_ecma(v[key].as_str().unwrap_or(""));
    let repo = v["repoId"].as_str().unwrap_or("");
    if !repo_valid(repo) || repo.len() > 160 {
        return Err(invalid("browse_repo_invalid"));
    }
    let repo_path = text("file");
    let Some((folder, file)) = repo_file(repo_path).filter(|_| repo_path.len() <= 255) else {
        return Err(invalid("browse_file_invalid"));
    };
    if super::engine_architectures::companion(file) {
        return Err(invalid("browse_file_invalid"));
    }
    let quant = text("quant");
    if !valid_quant(quant) {
        return Err(invalid("browse_quant_invalid"));
    }
    let sha = text("sha256").to_ascii_lowercase();
    if sha.len() != 64
        || !sha
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(invalid("browse_sha256_invalid"));
    }
    let size = v["sizeBytes"]
        .as_u64()
        .filter(|n| *n > 0 && *n <= 1024u64.pow(4))
        .ok_or_else(|| invalid("browse_size_invalid"))?;
    // Bug 11: a split set is one option; `parts` names EVERY part in order,
    // the first being `file` itself. A lone shard, or a set with a gap, a
    // stranger or a different folder, is refused: llama.cpp needs them all.
    let parts = match split_part(file) {
        None if v["parts"].is_null() || v["parts"].as_array().is_some_and(Vec::is_empty) => vec![],
        None => return Err(invalid("browse_parts_invalid")),
        Some((prefix, 1, count)) => {
            let listed = v["parts"].as_array().ok_or_else(|| invalid("browse_parts_invalid"))?;
            if listed.len() != count as usize {
                return Err(invalid("browse_parts_invalid"));
            }
            let mut parts = vec![];
            for (at, part) in listed.iter().enumerate() {
                let path = part["file"].as_str().unwrap_or("");
                let (part_folder, name) = repo_file(path).ok_or_else(|| invalid("browse_parts_invalid"))?;
                let part_sha = part["sha256"].as_str().unwrap_or("").to_ascii_lowercase();
                let part_size = part["sizeBytes"].as_u64().filter(|n| *n > 0);
                let Some(part_size) = part_size.filter(|_| {
                    part_folder == folder
                        && split_part(name) == Some((prefix, at as u32 + 1, count))
                        && part_sha.len() == 64
                        && part_sha.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                }) else {
                    return Err(invalid("browse_parts_invalid"));
                };
                parts.push((path, name, part_sha, part_size));
            }
            if parts[0].2 != sha {
                return Err(invalid("browse_parts_invalid"));
            }
            parts
        }
        Some(_) => return Err(invalid("browse_file_invalid")),
    };
    let total = parts.iter().map(|part| part.3).sum::<u64>();
    if !parts.is_empty() && total != size {
        return Err(invalid("browse_size_invalid"));
    }
    let revision = v["revision"].as_str().unwrap_or("");
    if revision.len() != 40
        || !revision
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(invalid("browse_revision_invalid"));
    }
    let label = text("displayName");
    if label.is_empty() || label.len() > 200 {
        return Err(invalid("browse_display_name_invalid"));
    }
    let architecture = v["architecture"]
        .as_str()
        .map(crate::trim_ecma)
        .filter(|s| !s.is_empty());
    if architecture.is_some_and(|a| {
        !ctx.map_or_else(|| super::engine_architectures::engine_runs(a), |c| super::runtime_packs::channel::supports(c,a))
    }) {
        return Err(invalid("browse_architecture_unsupported"));
    }
    let tag = tag(repo, quant);
    let (publisher, name) = repo.split_once('/').ok_or_else(|| invalid("browse_repo_invalid"))?;
    let mut id = format!(
        "hf-{}-{}-{}",
        sanitize(publisher),
        sanitize(name),
        sanitize(quant)
    );
    if id.len() > 120 {
        id = format!(
            "{}-{}",
            &id[..100],
            &format!(
                "{:x}",
                Sha256::digest(format!("{repo}::{quant}").as_bytes())
            )[..8]
        )
    }
    let resolve = |folder: Option<&str>, file: &str| {
        let mut url = url::Url::parse("https://huggingface.co").map_err(|_| invalid("browse_file_invalid"))?;
        url.path_segments_mut()
            .map_err(|()| invalid("browse_file_invalid"))?
            .extend([publisher, name, "resolve", revision])
            .extend(folder)
            .push(file);
        Ok::<_, LocalError>(url.to_string())
    };
    let url = resolve(folder, file)?;
    // The stored spec keeps the request's own shape (`artifact_spec` re-reads it
    // on resume); the transfer reads `localFile`/`firstSizeBytes` and `extraParts`.
    let first_size = parts.first().map_or(size, |part| part.3);
    let mut further = parts
        .iter()
        .skip(1)
        .map(|(_, part_name, part_sha, part_size)| {
            Ok(json!({"file":part_name,"url":resolve(folder, part_name)?,"sha256":part_sha,"sizeBytes":part_size}))
        })
        .collect::<Result<Vec<_>, LocalError>>()?;
    // The vision adapter (`mmproj-*.gguf`, published at the repo root) is
    // downloaded beside the weights like a further part, so the engine can be
    // started with `--mmproj` and the model can read images.
    if !v["mmproj"].is_null() {
        let adapter = &v["mmproj"];
        let adapter_sha = adapter["sha256"].as_str().unwrap_or("").to_ascii_lowercase();
        let adapter_size = adapter["sizeBytes"].as_u64().filter(|n| *n > 0 && *n <= 1024u64.pow(4));
        let Some(((None, adapter_name), adapter_size)) = repo_file(adapter["file"].as_str().unwrap_or(""))
            .filter(|(_, name)| codevalanche_engine_control::catalog::is_vision_adapter_file(name))
            .zip(adapter_size)
            .filter(|_| adapter_sha.len() == 64 && adapter_sha.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
        else {
            return Err(invalid("browse_mmproj_invalid"));
        };
        further.push(json!({"file":adapter_name,"url":resolve(None, adapter_name)?,"sha256":adapter_sha,"sizeBytes":adapter_size}));
    }
    let caps = ["vision", "tools", "reasoning", "embedding"]
        .iter()
        .filter(|c| {
            v["capabilities"]
                .as_array()
                .is_some_and(|a| a.iter().any(|v| v == **c))
        })
        .copied()
        .collect::<Vec<_>>();
    Ok(
        json!({"modelId":format!("creator-local:{tag}"),"tag":tag,"id":id,"repoId":repo,"file":repo_path,"quant":quant,"sha256":sha,"sizeBytes":size,"parts":parts.iter().map(|(path, _, part_sha, part_size)| json!({"file":path,"sha256":part_sha,"sizeBytes":part_size})).collect::<Vec<_>>(),"localFile":file,"firstSizeBytes":first_size,"extraParts":further,"revision":revision,"displayName":label,"url":url,"architecture":architecture,"contextLength":v["contextLength"].as_u64().filter(|n|*n>0),"licenseId":v["licenseId"].as_str().map(crate::trim_ecma).filter(|s|!s.is_empty()),"emitsReasoningChannel":v["emitsReasoningChannel"]==true || caps.contains(&"reasoning"),"capabilities":caps,"registeredAt":crate::qualification::timestamp(now)}),
    )
}

/// The name of a saved model. One saved without it is named by its repository
/// and variant, so that it stays in the list and can be removed.
pub(super) fn saved_label(spec: &Value) -> String {
    let text = |key: &str| spec[key].as_str().map(crate::trim_ecma).filter(|s| !s.is_empty());
    if let Some(name) = text("displayName") {
        return name.to_owned();
    }
    let repo = text("repoId").map(|repo| repo.rsplit('/').next().unwrap_or(repo));
    let named = [repo, text("quant")].into_iter().flatten().collect::<Vec<_>>().join(" ");
    if repo.is_some() { named } else { text("tag").or_else(|| text("modelId")).unwrap_or_default().to_owned() }
}

#[cfg(test)]
mod reasoning_channel_tests {
    use super::*;

    #[test]
    fn browse_artifact_spec_derives_emits_reasoning_channel_from_reasoning_capability() {
        let spec = artifact_spec(
            &json!({
                "repoId": "ggml-org/Qwen4-35B-A3B-GGUF",
                "file": "Qwen4-35B-A3B-Q4_K_M.gguf",
                "quant": "Q4_K_M",
                "sha256": "a".repeat(64),
                "sizeBytes": 1024,
                "revision": "0123456789abcdef0123456789abcdef01234567",
                "displayName": "Qwen4-35B-A3B Q4_K_M",
                "architecture": "qwen4exp",
                "capabilities": ["tools", "reasoning"]
            }),
            0,
        )
        .expect("valid spec");
        assert_eq!(spec["emitsReasoningChannel"], json!(true));
    }

    /// 10 Dec 2026: a vision model is downloaded WITH its `mmproj` adapter
    /// (from the repo root, digest-pinned), as one more file of the install.
    #[test]
    fn browse_artifact_spec_downloads_the_vision_adapter_beside_the_weights() {
        let request = |mmproj: Value| json!({
            "repoId": "unsloth/Qwen4-35B-A3B-GGUF",
            "file": "UD-IQ1_M/Qwen4-35B-A3B-UD-IQ1_M.gguf",
            "quant": "UD-IQ1_M",
            "sha256": "a".repeat(64),
            "sizeBytes": 1024,
            "revision": "0123456789abcdef0123456789abcdef01234567",
            "displayName": "Qwen4-35B-A3B UD-IQ1_M",
            "capabilities": ["vision"],
            "mmproj": mmproj,
        });
        let spec = artifact_spec(&request(json!({"file":"mmproj-F16.gguf","sha256":"b".repeat(64),"sizeBytes":900})), 0)
            .expect("valid spec");
        assert_eq!(spec["extraParts"], json!([{
            "file": "mmproj-F16.gguf",
            "url": "https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/resolve/0123456789abcdef0123456789abcdef01234567/mmproj-F16.gguf",
            "sha256": "b".repeat(64),
            "sizeBytes": 900,
        }]));
        let entry = codevalanche_engine_control::catalog::CatalogEntry {
            extra_parts: super::super::browse_parts::extra_parts(&spec).expect("parts"),
            ..codevalanche_engine_control::catalog::catalog_from_text(None).unwrap().remove(0)
        };
        assert_eq!(entry.vision_adapter().map(|part| part.file.as_str()), Some("mmproj-F16.gguf"));
        // No adapter, no extra file; a stranger, a sub-folder or no digest is refused.
        assert_eq!(artifact_spec(&request(Value::Null), 0).unwrap()["extraParts"], json!([]));
        for bad in [
            json!({"file":"Qwen4-35B-A3B-UD-IQ1_M.gguf","sha256":"b".repeat(64),"sizeBytes":900}),
            json!({"file":"UD-IQ1_M/mmproj-F16.gguf","sha256":"b".repeat(64),"sizeBytes":900}),
            json!({"file":"mmproj-F16.gguf","sha256":null,"sizeBytes":900}),
        ] {
            assert!(artifact_spec(&request(bad), 0).is_err());
        }
    }
}
#[path = "browse_reads.rs"]
mod reads;
pub fn handle(
    ctx: &Context,
    req: &Request,
    cancel: crate::Cancellation,
    loaded_model_vram: impl Fn() -> u64,
) -> Response {
    reads::handle(ctx, req, cancel, loaded_model_vram)
}

#[cfg(test)]
mod discovery_regressions {
    use super::*;
    #[test]
    fn muse_is_a_single_choice_with_vision_and_without_the_draft() {
        let payload=json!({"id":"lmstudio-community/Muse-Glimmer-1.5-30B-GGUF","sha":"b".repeat(40),
            "gguf":{"architecture":"muse-glimmer"},
            "siblings":[
                {"rfilename":"dflash-Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf","size":1883987712u64,"lfs":{"sha256":"d".repeat(64)}},
                {"rfilename":"Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf","size":15686273760u64,"lfs":{"sha256":"a".repeat(64)}},
                {"rfilename":"mmproj-Muse-Glimmer-1.5-30B-INT4.gguf","size":1664294272u64,"lfs":{"sha256":"c".repeat(64)}}]});
        let detail=normalize_detail(&payload,&json!({}));
        assert_eq!(detail["quants"].as_array().unwrap().len(),1);
        assert_eq!(detail["quants"][0]["downloadBytes"],17350568032u64);
        assert_eq!(detail["architectureRunnable"],true);
        let mut unknown=payload;
        unknown["gguf"]["architecture"]=json!("future-model");
        let d=normalize_detail(&unknown,&json!({}));
        assert_eq!(d["architectureRunnable"],false);
        assert_eq!(d["quants"][0]["recommended"],false);
        assert!(d["quants"][0]["estimatedTokPerSec"].is_null());
        for name in ["mtp-test.gguf","dflash-X.gguf","x-DFlash-2.gguf","mmproj-X.gguf","x-LiLiCorr.gguf"] {
            assert!(crate::local_ai::engine_architectures::companion(name));
        }
    }
}
