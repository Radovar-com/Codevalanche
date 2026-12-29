use super::*;

/// Reversible, except for the value another account sealed.
struct Foreign;
impl SecretCustody for Foreign {
    fn available(&self) -> bool {
        true
    }
    fn encrypt(&self, text: &str) -> Result<Vec<u8>, String> {
        Ok(text.bytes().rev().collect())
    }
    fn decrypt(&self, bytes: &[u8]) -> Result<String, String> {
        if bytes == b"foreign" {
            return Err("decryption_failed".into());
        }
        String::from_utf8(bytes.iter().rev().copied().collect()).map_err(|_| "invalid".into())
    }
}

fn record(id: &str) -> Value {
    let mut record = legacy()["connectors"]["demo"].clone();
    record["connectorId"] = id.into();
    record["entryId"] = format!("fixture-{id}").into();
    record["accessToken"] = format!("access-{id}").into();
    record["refreshToken"] = format!("refresh-{id}").into();
    record
}

/// Two saved sign-ins; the named fields of the first no longer decrypt.
fn one_damaged(root: &Path, fields: &[&str]) -> (Context, Services, Value) {
    let mut c = context(root, vec![]);
    c.custody = Arc::new(Foreign);
    let services = Services::new();
    for id in ["c1", "c2"] {
        services.store_connector(&c, id, record(id)).unwrap();
    }
    let foreign = json!({"encryptedBase64": STANDARD.encode("foreign")});
    let mut document = crate::storage::read_json(&store_path(&c)).unwrap().unwrap();
    for field in fields {
        document["connectors"]["c1"][*field] = foreign.clone();
    }
    crate::storage::write_json_atomic(&store_path(&c), &document).unwrap();
    (c, services, document["connectors"]["c1"].clone())
}

fn on_disk(c: &Context, id: &str) -> Value {
    crate::storage::read_json(&store_path(c)).unwrap().unwrap()["connectors"][id].clone()
}

#[test]
fn one_connector_value_that_cannot_be_decrypted_stops_only_that_connector() {
    let root = tempfile::tempdir().unwrap();
    let (c, services, damaged) = one_damaged(root.path(), &["accessToken", "refreshToken"]);
    assert_eq!(services.access_token(&c, "c2"), Ok("access-c2".into()));
    assert_eq!(services.access_token(&c, "c1"), Err("needs_sign_in".into()));
    let statuses = services.statuses(&c);
    assert_eq!(statuses["storeAvailable"], true);
    assert_eq!(statuses["connectors"][0]["state"], "needs_sign_in");
    assert_eq!(statuses["connectors"][1]["state"], "connected");
    // Another sign-in is saved, and the damaged one stays as it was on disk.
    services.store_connector(&c, "c3", record("c3")).unwrap();
    assert_eq!(on_disk(&c, "c1"), damaged);
    assert_eq!(services.access_token(&c, "c3"), Ok("access-c3".into()));
    // Signing in again replaces it.
    services.store_connector(&c, "c1", record("c1")).unwrap();
    assert_eq!(services.access_token(&c, "c1"), Ok("access-c1".into()));
    assert_eq!(services.access_token(&c, "c2"), Ok("access-c2".into()));
}

#[test]
fn a_connector_with_a_damaged_value_can_be_disconnected() {
    let root = tempfile::tempdir().unwrap();
    let (c, services, _) = one_damaged(root.path(), &["accessToken", "refreshToken"]);
    assert_eq!(services.disconnect(&c, "c1"), Ok("nothing".into()));
    assert!(on_disk(&c, "c1").is_null());
    assert_eq!(services.access_token(&c, "c2"), Ok("access-c2".into()));
}

#[test]
fn a_damaged_client_secret_is_not_sent_as_a_missing_one() {
    // `context` has no replies: a request would fail the test.
    let root = tempfile::tempdir().unwrap();
    let (c, services, _) = one_damaged(root.path(), &["clientSecret"]);
    let mut document = crate::storage::read_json(&store_path(&c)).unwrap().unwrap();
    document["connectors"]["c1"]["tokenEndpointAuthMethod"] = "client_secret_post".into();
    document["connectors"]["c1"]["expiresAt"] = "2020-01-01T00:00:00.000Z".into();
    crate::storage::write_json_atomic(&store_path(&c), &document).unwrap();
    assert_eq!(services.access_token(&c, "c1"), Err("needs_sign_in".into()));
    services.store_connector(&c, "c3", record("c3")).unwrap();
    assert_eq!(on_disk(&c, "c1"), document["connectors"]["c1"]);
}

#[test]
fn a_damaged_connector_store_is_kept_aside_before_the_next_sign_in() {
    let root = tempfile::tempdir().unwrap();
    let c = context(root.path(), vec![]);
    let path = store_path(&c);
    let directory = path.parent().unwrap();
    std::fs::create_dir_all(directory).unwrap();
    // What a power cut can leave: the file is there, its bytes are not.
    std::fs::write(&path, [0; 512]).unwrap();
    assert_eq!(read_store(&c), Err("malformed".into()));
    assert!(path.exists(), "a read moved the store");
    let services = Services::new();
    services.store_connector(&c, "c1", record("c1")).unwrap();
    assert_eq!(services.access_token(&c, "c1"), Ok("access-c1".into()));
    let kept: Vec<_> = std::fs::read_dir(directory)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|p| p.file_name().unwrap().to_string_lossy().starts_with("connector-tokens.json.corrupt-"))
        .collect();
    assert_eq!(kept.len(), 1, "the damaged store was overwritten instead of kept");
    assert_eq!(std::fs::read(&kept[0]).unwrap(), [0; 512]);
}
