// COR-W (5 Dec 2026, 1.1.78.5): a local model whose download has not finished
// is not offered as installed, and a run on it says it is still downloading.
fn cor_w_split_receipt(store: &Path, second_part_len: usize) -> (String, Vec<u8>) {
    use sha2::{Digest, Sha256};
    let dir = store.join("hf-fixture-split-q4_k_m");
    std::fs::create_dir_all(&dir).unwrap();
    let first = fn2_discovery_gguf();
    std::fs::write(dir.join("Split-00001-of-00002.gguf"), &first).unwrap();
    std::fs::write(dir.join("Split-00002-of-00002.gguf"), vec![7u8; second_part_len]).unwrap();
    let tag = "fixture.split-gguf:q4_k_m".to_owned();
    crate::storage::write_json_atomic(
        &dir.join("model.json"),
        &json!({"tag":tag,"modelId":format!("creator-local:{tag}"),"label":"Split Q4_K_M","repo":"fixture/split","file":"Split-00001-of-00002.gguf","quant":"Q4_K_M","sizeBytes":first.len(),"downloadedAt":"2026-12-05T19:58:51.606Z","sha256":format!("{:x}",Sha256::digest(&first)),
            "splitParts":[{"file":"Split-00002-of-00002.gguf","sizeBytes":64,"sha256":"a".repeat(64)}],"totalSizeBytes":first.len()+64,"source":"discovery"}),
    )
    .unwrap();
    (tag, first)
}

/// The composer's model list (`installed_models`) checked only the first part
/// of a split GGUF set, so a set with a later part cut short was offered.
#[test]
fn cor_w_a_split_set_with_a_part_cut_short_is_not_offered_as_installed() {
    let (_d, c) = fixture();
    let store = model_store(&c).unwrap();
    let (tag, _) = cor_w_split_receipt(&store, 10);
    assert!(
        installed_models(&c).iter().all(|m| m.tag != tag),
        "a set whose second part has 10 of 64 bytes is not installed"
    );
    let (tag, _) = cor_w_split_receipt(&store, 64);
    assert!(installed_models(&c).iter().any(|m| m.tag == tag), "the complete set is installed");
}

/// Maintainer's case: a Hugging Face download registered and staged at 1%. The
/// run's Start refuses with the model's name and progress instead of asking
/// the engine to load a file that is not there yet.
#[test]
fn cor_w_a_model_still_downloading_names_its_progress_at_start() {
    let (_d, c) = fixture();
    let store = model_store(&c).unwrap();
    let id = "hf-ggml-org-qwen4-35b-a3b-gguf-q4_k_m";
    let tag = "ggml-org.qwen4-35b-a3b-gguf:q4_k_m";
    crate::storage::write_json_atomic(
        &c.user_data.join(browse_installs::FILE),
        &json!({"format":browse_installs::FORMAT,"installs":[{"architecture":"qwen4exp","displayName":"Qwen4-35B-A3B Q4_K_M","file":"Qwen4-35B-A3B-Q4_K_M-00001-of-00003.gguf","id":id,"localFile":"Qwen4-35B-A3B-Q4_K_M-00001-of-00003.gguf","modelId":format!("creator-local:{tag}"),"quant":"Q4_K_M","registeredAt":"2026-12-05T19:07:20.596Z","repoId":"ggml-org/Qwen4-35B-A3B-GGUF","revision":"d".repeat(40),"sha256":"3".repeat(64),"sizeBytes":1000,"tag":tag,"url":"https://huggingface.co/ggml-org/Qwen4-35B-A3B-GGUF/resolve/d/Qwen4-35B-A3B-Q4_K_M-00001-of-00003.gguf"}]}),
    )
    .unwrap();
    let staging = store.join(".staging").join(id);
    std::fs::create_dir_all(&staging).unwrap();
    std::fs::write(staging.join(format!("{}.part", "3".repeat(64))), vec![0u8; 15]).unwrap();

    let model = lifecycle_model(&c, &format!("creator-local:{tag}")).expect("the registered model resolves");
    assert_eq!(
        model.download_incomplete,
        Some((
            "local_model_download_incomplete".to_owned(),
            "Qwen4-35B-A3B Q4_K_M is still downloading (1%). Wait for the download to finish under Local Models, or choose another model.".to_owned()
        ))
    );
    assert!(installed_models(&c).iter().all(|m| m.tag != tag), "the composer does not list it");

    // Once published (receipt and file at its size) the same model starts.
    let dir = store.join(id);
    std::fs::create_dir_all(&dir).unwrap();
    let bytes = fn2_discovery_gguf();
    std::fs::write(dir.join("Qwen4-35B-A3B-Q4_K_M-00001-of-00003.gguf"), &bytes).unwrap();
    use sha2::{Digest, Sha256};
    crate::storage::write_json_atomic(
        &dir.join("model.json"),
        &json!({"tag":tag,"modelId":format!("creator-local:{tag}"),"label":"Qwen4-35B-A3B Q4_K_M","repo":"ggml-org/Qwen4-35B-A3B-GGUF","file":"Qwen4-35B-A3B-Q4_K_M-00001-of-00003.gguf","quant":"Q4_K_M","sizeBytes":bytes.len(),"downloadedAt":"2026-12-05T19:58:51.606Z","sha256":format!("{:x}",Sha256::digest(&bytes)),"source":"discovery"}),
    )
    .unwrap();
    std::fs::remove_dir_all(&staging).unwrap();
    assert_eq!(lifecycle_model(&c, &format!("creator-local:{tag}")).unwrap().download_incomplete, None);
}
