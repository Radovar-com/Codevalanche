use serde_json::{json, Value};
use std::{collections::BTreeMap, path::Path, sync::Arc};
include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));
mod oracle {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/adapters/fn2-json-boundaries-oracle-data.rs"
    ));
}
fn data() -> Value {
    crate::json_compat::from_str(oracle::JSON_BOUNDARIES_ORACLE).unwrap()
}
struct Fixture;
impl crate::SecretCustody for Fixture {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        panic!("synthetic boundary has no stored credential")
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        panic!("synthetic boundary has no stored credential")
    }
}
impl crate::HttpTransport for Fixture {
    fn execute(&self, _: crate::HttpRequest) -> Result<crate::HttpResponse, crate::TransportError> {
        Ok(crate::HttpResponse {
            status: 200,
            headers: BTreeMap::new(),
            body: data()["upstream"].as_str().unwrap().as_bytes().to_vec(),
        })
    }
}
fn context() -> (tempfile::TempDir, crate::Context) {
    let tmp = app_folder(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../test-results/fn2/tmp"),
    );
    let root = tempfile::tempdir_in(tmp).unwrap();
    let ctx = crate::Context::new(
        root.path().to_path_buf(),
        BTreeMap::new(),
        1_800_000_000_000,
        Arc::new(Fixture),
        Arc::new(Fixture),
    )
    .unwrap();
    (root, ctx)
}
#[cfg(feature = "accounts")]
#[test]
fn fn2_boundary_configuration_real_private_key_does_not_break_credential_provenance() {
    let (_root, mut ctx) = context();
    let data = data();
    ctx.env = data["environment"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned()))
        .collect();
    let actual = crate::accounts::environment::harness_environment(&ctx);
    assert_eq!(
        serde_json::to_value(actual).unwrap(),
        data["nativeEnvironment"]
    );
}
#[cfg(feature = "gemini")]
#[test]
fn fn2_boundary_real_upstream_tool_argument_private_key_remains_an_object() {
    let (_root, mut ctx) = context();
    ctx.env
        .insert("GEMINI_API_KEY".into(), "synthetic-gemini-key".into());
    let response = crate::gemini::GeminiClient::new(&ctx)
        .unwrap()
        .generate_content(
            &json!({"model":"gemini-2.5-flash","contents":"fixture"}),
            &crate::Cancellation::new(),
        )
        .unwrap();
    let args = &response["candidates"][0]["content"]["parts"][0]["functionCall"]["args"];
    assert!(
        args.is_object(),
        "an ordinary upstream tool argument object became a Number"
    );
    assert_eq!(
        args["$serde_json::private::Number"],
        data()["functionArgs"]["$serde_json::private::Number"]
    );
}
