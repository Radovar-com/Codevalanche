//! What the session answer says about other identities on the computer.
use super::{
    routes::{SessionRead, SESSION},
    store::{account_tenant_id, iso_ms},
    AccountAuthority,
};
use crate::proxy::{
    cookies::{self, SessionAuthority as JarAuthority, SessionCookieJar},
    http_ingress::{
        extensions::{ExtensionHandler, ExtensionRequest},
        session::{self, Admission, SessionConfig},
    },
};
use http::{HeaderMap, Method, Uri};
use serde_json::{json, Value};
use std::{collections::HashMap, path::PathBuf, sync::Arc};

struct Computer {
    root: tempfile::TempDir,
    storage: PathBuf,
}

impl Computer {
    /// `storage` is the workspace storage root, not created yet.
    fn new(storage: &str) -> Self {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("user-data")).unwrap();
        codevalanche_fs_journal::atomic::write_scratch_file(&root.path().join("kernel-host"), b"").unwrap();
        let storage = root.path().join(storage);
        Self { root, storage }
    }
    fn folder(&self, path: &str) {
        std::fs::create_dir_all(self.storage.join(path)).unwrap();
    }
    fn file(&self, path: &str) {
        codevalanche_fs_journal::atomic::write_scratch_file(&self.storage.join(path), b"").unwrap();
    }
    fn workspace(&self, path: &str, manifest: Value) {
        self.folder(&format!("{path}/.creator"));
        codevalanche_projects::fs::write_json(&self.storage.join(path).join(".creator/workspace.json"), &manifest).unwrap();
    }
    fn project(&self, path: &str) {
        self.workspace(path, json!({"name": "Project"}));
    }
    /// The `GET auth/session` answer for an identity: Guest, or an account.
    fn session(&self, account: Option<&str>) -> Value {
        let path = |name: &str| self.root.path().join(name).display().to_string();
        let environment = HashMap::from([
            ("CODEVALANCHE_IDENTITY_ADAPTER", "desktop-cookie".to_owned()),
            ("NODE_ENV", "production".into()),
            ("CODEVALANCHE_SESSION_SECRET", "sole-identity-session-secret-0123456789".into()),
            ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH", path("kernel-host")),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", path("user-data")),
            ("CODEVALANCHE_WORKSPACE_ROOT", self.storage.display().to_string()),
            ("CODEVALANCHE_ACCOUNTS_MODE", "oidc".into()),
        ]);
        let refs: HashMap<&str, &str> = environment.iter().map(|(k, v)| (*k, v.as_str())).collect();
        let authority = Arc::new(AccountAuthority::from_values(&refs, Arc::new(|| false)).unwrap());
        let (tenant, user, source) = match account {
            Some(subject) => (account_tenant_id(subject), subject, "codevalanche-account-offline"),
            None => ("local-dev".to_owned(), "local-user", "local-dev"),
        };
        let now = cookies::now_ms();
        let claims = json!({
            "tenantId": tenant, "userId": user, "email": null, "displayName": null, "avatarUrl": null,
            "groups": [], "provider": "codevalanche-desktop", "source": source, "sourceVersion": null,
            "expiresAt": iso_ms(now as i64 + 3_600_000).unwrap(),
        });
        let token = authority.store.sign(&claims, now as i64).unwrap();
        let Admission::Admit(admitted) = session::admit(&SessionConfig::from_values(&refs), &token, cookies::now_ms()) else {
            panic!("the ingress refused the session")
        };
        let jar = Arc::new(SessionCookieJar::new(JarAuthority::Accounts));
        jar.adopt(token, None);
        let uri: Uri = SESSION.parse().unwrap();
        let headers = HeaderMap::new();
        let request = ExtensionRequest {
            method: &Method::GET,
            uri: &uri,
            headers: &headers,
            action: "auth.session.read",
            session: &admitted,
            body: b"",
        };
        let answer = SessionRead(authority, jar).serve(&request).unwrap();
        serde_json::from_slice::<Value>(&answer.body).unwrap()["session"].clone()
    }
    fn sole(&self, account: Option<&str>) -> Option<bool> {
        self.session(account).get("soleLocalIdentity").map(|value| value.as_bool().expect("yes or no"))
    }
}

#[test]
fn guest_alone_is_the_only_identity_until_any_account_has_a_folder() {
    let computer = Computer::new("workspaces");
    computer.project("local-dev/cws_1");
    computer.project("cws_older");
    assert_eq!(computer.sole(None), Some(true));
    // The first account opened Guest's own partition: still one identity.
    let ada = account_tenant_id("ada");
    computer.file(&format!("local-dev/account-owner.{ada}"));
    computer.file(&format!("account-owner.{ada}"));
    assert_eq!(computer.sole(None), Some(true));

    computer.folder(&ada);
    let answer = computer.session(None);
    assert_eq!(answer["soleLocalIdentity"], json!(false), "an empty folder is enough");
    assert!(!answer.to_string().contains(&ada), "the other identity is not named");
}

#[test]
fn an_account_is_the_only_identity_when_guest_has_no_projects_and_no_other_account_a_folder() {
    let ada = account_tenant_id("ada");
    let computer = Computer::new("workspaces");
    computer.project(&format!("{ada}/cws_1"));
    assert_eq!(computer.sole(Some("ada")), Some(true));
    // The Tasks home the app makes by itself is not Guest's work.
    computer.workspace("local-dev/cws_home", json!({"reservedRole": "tasks_home"}));
    assert_eq!(computer.sole(Some("ada")), Some(true));

    computer.folder(&account_tenant_id("grace"));
    assert_eq!(computer.sole(Some("ada")), Some(false));
    assert_eq!(computer.sole(Some("grace")), Some(false));
}

#[test]
fn guests_projects_count_wherever_they_are_registered() {
    for project in ["local-dev/cws_1", "local-dev/local-dev/cws_1", "cws_1"] {
        let computer = Computer::new("workspaces");
        computer.folder(&account_tenant_id("ada"));
        computer.project(project);
        assert_eq!(computer.sole(Some("ada")), Some(false), "{project}");
    }
}

#[test]
fn the_answer_leaves_the_field_out_when_the_storage_does_not_tell() {
    // No storage root yet, then one that cannot be listed.
    let computer = Computer::new("workspaces");
    assert_eq!((computer.sole(None), computer.sole(Some("ada"))), (None, None));
    codevalanche_fs_journal::atomic::write_scratch_file(&computer.storage, b"").unwrap();
    assert_eq!((computer.sole(None), computer.sole(Some("ada"))), (None, None));

    // Guest's folder cannot be listed.
    let computer = Computer::new("workspaces");
    computer.folder("");
    computer.file("local-dev");
    assert_eq!(computer.sole(Some("ada")), None);

    // The root is itself one identity's folder.
    for name in ["local-dev".to_owned(), account_tenant_id("ada")] {
        let computer = Computer::new(&name);
        computer.folder("");
        assert_eq!((computer.sole(None), computer.sole(Some("ada"))), (None, None), "{name}");
    }
}

/// Work in both lists is never out of sight without a word: the account that
/// opens its own list is told that Guest has one too.
#[test]
fn an_account_is_told_that_guest_has_projects_too() {
    let ada = account_tenant_id("ada");
    let computer = Computer::new("workspaces");
    let says = |account: Option<&str>| computer.session(account)["guestProjects"].clone();
    computer.project(&format!("{ada}/cws_1"));
    computer.workspace("local-dev/cws_home", json!({"reservedRole": "tasks_home"}));
    assert_eq!(says(Some("ada")), Value::Null, "Guest did nothing here");

    computer.project("local-dev/cws_2");
    assert_eq!((says(Some("ada")), says(Some("grace"))), (json!("apart"), json!("apart")));
    assert_eq!(says(None), Value::Null, "Guest is looking at them");

    // Ada opened them before; to Grace they are now somebody else's.
    computer.file(&format!("local-dev/account-owner.{ada}"));
    assert_eq!((says(Some("ada")), says(Some("grace"))), (json!("wasOpen"), Value::Null));
    assert!(!computer.session(Some("grace")).to_string().contains(&ada));
}
