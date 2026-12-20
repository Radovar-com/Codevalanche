// The native host takes a newer signed harness manifest from the robot's rolling
// release (18 Nov 2026: Codex 0.170.0 was published but the app kept 0.162.1,
// because only the retired Node sidecar ever downloaded the pair).
use crate::{Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use ring::signature::{Ed25519KeyPair, KeyPair};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

struct Releases(Mutex<Vec<String>>);
impl HttpTransport for Releases {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        self.0.lock().unwrap().push(request.url.clone());
        assert_eq!(request.purpose, "artifact_download");
        if request.url.contains("/releases/download/") {
            return Ok(HttpResponse {
                status: 302,
                headers: BTreeMap::from([(
                    "Location".into(),
                    "https://objects.example.test/asset".into(),
                )]),
                body: Vec::new(),
            });
        }
        Ok(HttpResponse {
            status: 200,
            headers: BTreeMap::new(),
            body: b"signed bytes".to_vec(),
        })
    }
}
struct NoSecrets;
impl SecretCustody for NoSecrets {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        unreachable!()
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        unreachable!()
    }
}
// 2026-11-18T08:00:00Z
const NOW: i64 = 1_794_988_800_000;
fn context(transport: Arc<dyn HttpTransport>) -> (tempfile::TempDir, Context) {
    let dir = tempfile::tempdir().unwrap();
    let ctx = Context::new(
        dir.path().into(),
        BTreeMap::new(),
        NOW,
        transport,
        Arc::new(NoSecrets),
    )
    .unwrap();
    (dir, ctx)
}
fn key() -> (Ed25519KeyPair, String) {
    let pkcs8 = Ed25519KeyPair::generate_pkcs8(&ring::rand::SystemRandom::new()).unwrap();
    let pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
    let mut spki = vec![
        0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
    ];
    spki.extend_from_slice(pair.public_key().as_ref());
    let pem = format!(
        "-----BEGIN PUBLIC KEY-----\n{}\n-----END PUBLIC KEY-----\n",
        B64.encode(spki)
    );
    (pair, pem)
}
fn signed(pair: &Ed25519KeyPair, revision: u64, generated: &str) -> (Vec<u8>, Vec<u8>) {
    let bytes = format!(
        "{{\n  \"schema\": \"codevalanche.harness-manifest@1\",\n  \"revision\": {revision},\n  \"generatedAt\": \"{generated}\",\n  \"expiresAt\": \"2027-01-17T07:16:09.531Z\",\n  \"channel\": \"recommended\",\n  \"npmPins\": {{\n    \"schema\": \"codevalanche.cli-update.qualified-pins@1\",\n    \"generated\": \"2026-11-18\",\n    \"packages\": []\n  }}\n}}\n"
    );
    let signature = pair.sign(format!("codevalanche.harness-manifest@1\n{bytes}").as_bytes());
    (
        bytes.into_bytes(),
        format!("{}\n", B64.encode(signature.as_ref())).into_bytes(),
    )
}
fn held_revision(ctx: &Context) -> u64 {
    let (bytes, _, high) = super::held_pair(ctx).unwrap().unwrap();
    assert!(
        high,
        "the high-water record is what the pack install reads first"
    );
    serde_json::from_str::<serde_json::Value>(&bytes).unwrap()["revision"]
        .as_u64()
        .unwrap()
}

#[test]
fn a_newer_signed_manifest_is_stored_and_never_rolled_back() {
    let (pair, pem) = key();
    let keys = vec![pem];
    let (_dir, ctx) = context(Arc::new(Releases(Mutex::new(Vec::new()))));
    assert!(matches!(super::held_pair(&ctx), Ok(None)));

    let (rev2, sig2) = signed(&pair, 2, "2026-10-10T19:01:31.827Z");
    assert_eq!(super::accept_with_keys(&ctx, &keys, &rev2, &sig2), Ok(true));
    assert_eq!(held_revision(&ctx), 2);

    let (rev3, sig3) = signed(&pair, 3, "2026-11-18T07:16:09.531Z");
    assert_eq!(super::accept_with_keys(&ctx, &keys, &rev3, &sig3), Ok(true));
    assert_eq!(held_revision(&ctx), 3);
    // The legacy aliases carry the same pair, as Node's store kept them.
    let root = ctx.user_data.join("harness-manifest");
    assert_eq!(std::fs::read(root.join("accepted.json")).unwrap(), rev3);
    assert_eq!(std::fs::read(root.join("accepted.sig")).unwrap(), sig3);

    // The same pair again changes nothing.
    assert_eq!(
        super::accept_with_keys(&ctx, &keys, &rev3, &sig3),
        Ok(false)
    );
    // An older revision and other bytes under the held revision are refused.
    assert_eq!(
        super::accept_with_keys(&ctx, &keys, &rev2, &sig2),
        Err("harness_manifest_revision_rollback".into())
    );
    let (other3, other_sig3) = signed(&pair, 3, "2026-11-18T07:16:10.000Z");
    assert_eq!(
        super::accept_with_keys(&ctx, &keys, &other3, &other_sig3),
        Err("harness_manifest_revision_conflict".into())
    );
    // A pair signed by a key the app does not trust is refused and stores nothing.
    let (stranger, _) = key();
    let (rev4, sig4) = signed(&stranger, 4, "2026-11-18T07:30:00.000Z");
    assert_eq!(
        super::accept_with_keys(&ctx, &keys, &rev4, &sig4),
        Err("harness_manifest_signature_invalid".into())
    );
    assert_eq!(held_revision(&ctx), 3);
}

#[test]
fn the_release_asset_download_follows_the_github_redirect() {
    let transport = Arc::new(Releases(Mutex::new(Vec::new())));
    let (_dir, ctx) = context(transport.clone());
    let body = crate::release_asset::fetch(
        &ctx,
        super::URL,
        1_000_000,
        std::time::Instant::now(),
        "harness_manifest_download_failed",
    )
    .unwrap();
    assert_eq!(body, b"signed bytes");
    assert_eq!(
        *transport.0.lock().unwrap(),
        vec![
            super::URL.to_string(),
            "https://objects.example.test/asset".to_string()
        ]
    );
    assert_eq!(
        crate::release_asset::fetch(
            &ctx,
            "http://insecure.example.test/x",
            10,
            std::time::Instant::now(),
            "harness_manifest_download_failed",
        ),
        Err("harness_manifest_download_failed".into())
    );
}

#[test]
fn the_qualified_codex_is_newer_only_by_its_numeric_version() {
    let newer = |want: &str, have: &str| super::version_core(want) > super::version_core(have);
    assert!(newer("0.170.0", "0.162.1"));
    assert!(newer("0.170.0", "0.99.9"));
    assert!(!newer("0.162.1", "0.162.1"));
    assert!(!newer("0.162.1", "0.170.0"));
    assert!(!newer("0.170.0", "0.170.0-alpha.4"));
}

#[test]
fn without_a_held_manifest_the_codex_row_says_missing_and_offers_nothing() {
    let (_dir, mut ctx) = context(Arc::new(Releases(Mutex::new(Vec::new()))));
    ctx.env.insert(
        "CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH".into(),
        ctx.user_data
            .join("resources")
            .to_string_lossy()
            .into_owned(),
    );
    let (recommendation, target, newer) = super::codex_recommendation(&ctx, Some("0.162.1"));
    assert_eq!(target, None);
    assert!(!newer);
    assert_eq!(recommendation["source"], "manifest");
    assert_eq!(recommendation["canActivate"], false);
    assert_eq!(recommendation["status"], "missing");
    assert_eq!(recommendation["errorCode"], serde_json::Value::Null);
}

// 18 Nov 2026, 1.1.70.4: the app took rev 3 but the Codex row said
// `harness_manifest_version_invalid`, because test builds report their version
// with SemVer build metadata (`1.1.70-stable-<sha>+4`). Real signed pair, real keys.
#[test]
fn a_test_build_version_with_build_metadata_still_offers_the_qualified_codex() {
    let (_dir, mut ctx) = context(Arc::new(Releases(Mutex::new(Vec::new()))));
    let root = ctx.user_data.join("harness-manifest");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(
        root.join("accepted.json"),
        include_bytes!("harness-manifest-rev3.json"),
    )
    .unwrap();
    std::fs::write(
        root.join("accepted.sig"),
        include_bytes!("harness-manifest-rev3.sig"),
    )
    .unwrap();
    // The installer's resources folder carries the trusted-keys file at this path.
    ctx.env.insert(
        "CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH".into(),
        concat!(env!("CARGO_MANIFEST_DIR"), "/../../..").into(),
    );
    for app in ["1.1.70-stable-3dabe378e2d9+4", "1.1.70-stable-3dabe378e2d9", "1.1.71"] {
        ctx.env
            .insert("CODEVALANCHE_DESKTOP_CURRENT_VERSION".into(), app.into());
        let (recommendation, target, newer) = super::codex_recommendation(&ctx, Some("0.162.1"));
        assert_eq!(recommendation["errorCode"], serde_json::Value::Null, "{app}");
        assert_eq!(recommendation["status"], "accepted", "{app}");
        assert_eq!(recommendation["canActivate"], true, "{app}");
        assert_eq!(target.as_deref(), Some("0.170.0"), "{app}");
        assert!(newer, "{app}");
    }
    assert_eq!(
        crate::models::catalog::app_release_version("1.1.70-stable-3dabe378e2d9+4"),
        "1.1.70-stable-3dabe378e2d9"
    );
}

// Only pre-signed public fixtures. The corpus signer and the release signer
// let us model an older reader that cannot verify a newer stored revision.
fn floor_case(name: &str) -> (String, Vec<u8>, Vec<u8>) {
    static CORPUS: std::sync::OnceLock<serde_json::Value> = std::sync::OnceLock::new();
    let corpus = CORPUS.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../fixtures/harness-manifest-signed-corpus.json"
        ))
        .unwrap()
    });
    let row = corpus["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == name)
        .unwrap();
    (
        corpus["publicKeyPem"].as_str().unwrap().to_owned(),
        B64.decode(row["bytesBase64"].as_str().unwrap()).unwrap(),
        row["signature"].as_str().unwrap().as_bytes().to_vec(),
    )
}

#[test]
fn manifest_floor_unknown_signer_blocks_replay_until_trust_is_restored() {
    let (_dir, ctx) = context(Arc::new(Releases(Mutex::new(Vec::new()))));
    let (owner, rev2, sig2) = floor_case("valid-lf");
    let old = [owner];
    let mut both = super::keys_from_document(super::KEYS.as_bytes()).unwrap();
    both.extend_from_slice(&old);
    let rev3 = include_bytes!("harness-manifest-rev3.json");
    let sig3 = include_bytes!("harness-manifest-rev3.sig");
    let accept =
        |keys: &[String], bytes: &[u8], sig: &[u8]| super::accept_with_keys(&ctx, keys, bytes, sig);
    assert_eq!(accept(&old, &rev2, &sig2), Ok(true));
    assert_eq!(accept(&both, rev3, sig3), Ok(true));
    let root = ctx.user_data.join("harness-manifest");
    let snapshot = || {
        ["high-water.json", "accepted.json", "accepted.sig"]
            .map(|file| std::fs::read(root.join(file)).unwrap())
    };
    let saved = snapshot();
    assert_eq!(
        accept(&old, &rev2, &sig2),
        Err("harness_manifest_high_water_invalid".into())
    );
    assert_eq!(snapshot(), saved);
    assert_eq!(
        accept(&both, &rev2, &sig2),
        Err("harness_manifest_revision_rollback".into())
    );
    assert_eq!(accept(&both, rev3, sig3), Ok(false));
    assert_eq!(snapshot(), saved);
    let (_, newer, sig) = floor_case("valid-safe-integer-max");
    assert_eq!(accept(&both, &newer, &sig), Ok(true));
}

#[test]
fn manifest_floor_expiry_does_not_erase_revision_or_block_a_newer_pair() {
    let (_dir, mut ctx) = context(Arc::new(Releases(Mutex::new(Vec::new()))));
    let (owner, expired, sig) = floor_case("expired");
    let keys = [owner];
    ctx.now_ms = 1791420000000; // 2026-10-08 00:40 UTC
    assert_eq!(
        super::accept_with_keys(&ctx, &keys, &expired, &sig),
        Ok(true)
    );
    ctx.now_ms = NOW;
    assert_eq!(
        super::accept_with_keys(&ctx, &keys, &expired, &sig),
        Err("harness_manifest_expired".into())
    );
    let (_, other, sig) = floor_case("valid-lf");
    assert_eq!(
        super::accept_with_keys(&ctx, &keys, &other, &sig),
        Err("harness_manifest_revision_conflict".into())
    );
    assert_eq!(held_revision(&ctx), 2);
    let (_, newer, sig) = floor_case("valid-safe-integer-max");
    assert_eq!(super::accept_with_keys(&ctx, &keys, &newer, &sig), Ok(true));
    assert_eq!(held_revision(&ctx), 9_007_199_254_740_991);
}

#[test]
fn manifest_floor_rejects_damaged_or_incomplete_storage_without_replacing_it() {
    let (owner, bytes, sig) = floor_case("valid-lf");
    let keys = [owner];
    let (_, other, _) = floor_case("valid-unicode");
    let corrupt = serde_json::json!({
        "schema":"codevalanche.harness-manifest.high-water@1",
        "bytes":std::str::from_utf8(&other).unwrap(), "signature":std::str::from_utf8(&sig).unwrap()
    })
    .to_string();
    for (high, doc, signature, error) in [
        (
            Some(corrupt.as_bytes()),
            Some(&bytes),
            Some(&sig),
            "harness_manifest_high_water_invalid",
        ),
        (
            Some(&b"{}"[..]),
            None,
            None,
            "harness_manifest_high_water_invalid",
        ),
        (
            None,
            Some(&other),
            Some(&sig),
            "harness_manifest_high_water_invalid",
        ),
        (None, Some(&bytes), None, "harness_manifest_file_invalid"),
        (None, None, Some(&sig), "harness_manifest_file_invalid"),
    ] {
        let (_dir, ctx) = context(Arc::new(Releases(Mutex::new(Vec::new()))));
        let root = ctx.user_data.join("harness-manifest");
        std::fs::create_dir_all(&root).unwrap();
        let files = [
            ("high-water.json", high),
            ("accepted.json", doc.map(Vec::as_slice)),
            ("accepted.sig", signature.map(Vec::as_slice)),
        ];
        for (file, content) in files {
            if let Some(data) = content {
                std::fs::write(root.join(file), data).unwrap();
            }
        }
        assert_eq!(
            super::accept_with_keys(&ctx, &keys, &bytes, &sig),
            Err(error.into())
        );
        for (file, content) in files {
            assert_eq!(std::fs::read(root.join(file)).ok().as_deref(), content);
        }
    }
}
