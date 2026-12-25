//! An account that signs in on a computer where Guest already worked.
use super::{
    admission,
    store::{account_tenant_id, iso_ms, GrantPayload},
    AccountAuthority,
};
use crate::proxy::{
    cookies,
    http_ingress::session::{self, Admission, AdmittedSession, SessionConfig},
};
use serde_json::{json, Value};
use std::{collections::HashMap, path::PathBuf, sync::Arc};

struct Computer {
    root: tempfile::TempDir,
}

impl Computer {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("user-data")).unwrap();
        codevalanche_fs_journal::atomic::write_scratch_file(&root.path().join("kernel-host"), b"").unwrap();
        Self { root }
    }
    fn environment(&self) -> HashMap<String, String> {
        let path = |name: &str| self.root.path().join(name).display().to_string();
        [
            ("CODEVALANCHE_IDENTITY_ADAPTER", "desktop-cookie".into()),
            ("NODE_ENV", "production".into()),
            ("CODEVALANCHE_SESSION_SECRET", "local-profile-session-secret-0123456789".into()),
            ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH", path("kernel-host")),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", path("user-data")),
            ("CODEVALANCHE_WORKSPACE_ROOT", path("workspaces")),
            ("CODEVALANCHE_ACCOUNTS_MODE", "oidc".into()),
        ]
        .into_iter()
        .map(|(key, value): (&str, String)| (key.to_owned(), value))
        .collect()
    }
    fn workspace(&self, partition: &str, id: &str, manifest: Value, conversations: Value) -> PathBuf {
        let private = self.root.path().join("workspaces").join(partition).join(id).join(".creator");
        std::fs::create_dir_all(&private).unwrap();
        codevalanche_projects::fs::write_json(&private.join("workspace.json"), &manifest).unwrap();
        codevalanche_projects::fs::write_json(&private.join("conversations.json"), &json!({"conversations": conversations})).unwrap();
        private
    }
    fn project(&self, partition: &str, id: &str) -> PathBuf {
        self.workspace(partition, id, json!({"id": id, "tenantId": partition}), json!([]))
    }
    fn partition(&self, name: &str) -> PathBuf {
        self.root.path().join("workspaces").join(name)
    }
    /// What removing a project from the list leaves (`registry_deletion::marker`).
    fn remove(&self, partition: &str, id: &str) {
        let marker = self.partition(partition).join(id).join("registry-removed.json");
        codevalanche_projects::fs::write_json(&marker, &json!({"workspaceId": id, "tenantId": partition})).unwrap();
    }
    fn opens(&self, subject: &str) -> String {
        self.sign_in(subject).0.tenant_id
    }
    /// Signs `subject` in as one launch does, and reads the session back as
    /// every route does.
    fn sign_in(&self, subject: &str) -> (AdmittedSession, Value) {
        let environment = self.environment();
        let refs: HashMap<&str, &str> = environment.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        let authority = AccountAuthority::from_values(&refs, Arc::new(|| false)).unwrap();
        let now = cookies::now_ms();
        let grant = authority.store.create_grant(
            GrantPayload {
                user_id: subject.into(),
                tenant_id: account_tenant_id(subject),
                display_name: json!("Ada"),
                email: Some("ada@example.test".into()),
                avatar_url: None,
                roles: vec!["owner".into()],
                issuer: "https://accounts.example.test".into(),
                source: "codevalanche-account-offline",
                source_version: None,
                idp_session_id: None,
                offline_grace_until: iso_ms(now as i64 + 3_600_000),
            },
            now,
        );
        let issued = admission::redeem_grant(&authority, &grant, now as i64).ok().expect("a session");
        let token = cookies::parse_set_cookie_session(&issued.set_cookie).unwrap().value;
        let claims = authority.store.verify(&token, now as i64).unwrap().claims;
        let Admission::Admit(admitted) = session::admit(&SessionConfig::from_values(&refs), &token, now) else {
            panic!("the ingress refused the session")
        };
        (admitted, super::routes::session_projection(&claims, "req_1")["session"].clone())
    }
}

#[test]
fn an_account_signed_in_after_guest_opens_guests_projects() {
    let computer = Computer::new();
    computer.project("local-dev", "cws_1");
    // The account signed in on an earlier version and found nothing: only the
    // Tasks home the app makes by itself, a removed project and a deleted chat.
    let account = account_tenant_id("ada");
    computer.workspace(&account, "cws_home", json!({"reservedRole": "tasks_home"}), json!([{"id": "c", "deletedAt": "2026-12-01T00:00:00.000Z"}]));
    computer.project(&account, "cws_removed");
    computer.remove(&account, "cws_removed");

    let (session, public) = computer.sign_in("ada");
    assert_eq!((session.tenant_id.as_str(), session.user_id.as_str()), ("local-dev", "local-user"));
    // The account itself is still who the account service knows.
    assert_eq!(session.account_subject(), "ada");
    assert_eq!((&public["accountUserId"], &public["accountTenantId"]), (&json!("ada"), &json!(account)));
    assert_eq!((&public["email"], &public["identitySource"]), (&json!("ada@example.test"), &json!("codevalanche-account-offline")));

    // It keeps them on the next launch, and a second account on the same
    // computer does not get them.
    assert_eq!(computer.sign_in("ada").0.tenant_id, "local-dev");
    let (other, public) = computer.sign_in("grace");
    assert_eq!((other.tenant_id, other.user_id.as_str()), (account_tenant_id("grace"), "grace"));
    assert!(public.get("accountUserId").is_none());
}

#[test]
fn an_account_with_work_of_its_own_or_an_empty_computer_keeps_its_partition() {
    let account = account_tenant_id("ada");
    let own_partition = |computer: &Computer| computer.sign_in("ada").0.tenant_id == account;

    let computer = Computer::new();
    assert!(own_partition(&computer), "nothing on the computer yet");
    computer.project("local-dev", "cws_1");
    computer.project(&account, "cws_2");
    assert!(own_partition(&computer), "both have projects");

    let computer = Computer::new();
    computer.project("local-dev", "cws_1");
    let chat = computer.workspace(&account, "cws_home", json!({"reservedRole": "tasks_home"}), json!([{"id": "c"}]));
    assert!(own_partition(&computer), "a chat in Tasks is work");
    std::fs::write(chat.join("conversations.json"), b"{").unwrap();
    assert!(own_partition(&computer), "an unreadable list may be work");
}

#[test]
fn projects_from_before_partitions_count_as_guests() {
    let computer = Computer::new();
    computer.project("", "cws_old");
    assert_eq!(computer.sign_in("ada").0.tenant_id, "local-dev");
    assert_eq!(computer.sign_in("grace").0.tenant_id, account_tenant_id("grace"));
}

#[test]
fn projects_registered_the_older_ways_are_the_accounts_own_work() {
    let account = account_tenant_id("ada");
    // The manifest is in the project's own code folder.
    let computer = Computer::new();
    computer.project("local-dev", "cws_1");
    let private = computer.partition(&account).join("cws_2/.creator");
    std::fs::create_dir_all(&private).unwrap();
    codevalanche_projects::fs::write_json(&private.join("workspace-root.json"), &json!({"rootDir": computer.root.path()})).unwrap();
    assert_eq!(computer.opens("ada"), account);
    // The partition inside itself.
    let computer = Computer::new();
    computer.project("local-dev", "cws_1");
    computer.project(&format!("{account}/{account}"), "cws_2");
    assert_eq!(computer.opens("ada"), account);
}

#[test]
fn a_guest_who_removed_every_project_has_nothing_to_hand_over() {
    let computer = Computer::new();
    computer.project("local-dev", "cws_1");
    computer.remove("local-dev", "cws_1");
    assert_eq!(computer.opens("ada"), account_tenant_id("ada"));
}

/// The session is renewed while the app runs: what the account makes or
/// removes meanwhile must not put other projects on the screen.
#[test]
fn an_account_that_removes_its_last_project_stays_where_it_was() {
    let computer = Computer::new();
    let account = account_tenant_id("ada");
    computer.project("local-dev", "cws_1");
    computer.project(&account, "cws_2");
    assert_eq!(computer.opens("ada"), account);
    std::fs::remove_dir_all(computer.partition(&account).join("cws_2")).unwrap();
    assert_eq!(computer.opens("ada"), account);
}

#[test]
fn two_accounts_never_open_the_same_projects() {
    // Signing in at the same moment.
    for _ in 0..50 {
        let computer = Arc::new(Computer::new());
        computer.project("local-dev", "cws_1");
        let start = Arc::new(std::sync::Barrier::new(2));
        let sign_ins = ["ada", "grace"].map(|who| {
            let (computer, start) = (computer.clone(), start.clone());
            std::thread::spawn(move || {
                start.wait();
                computer.opens(who)
            })
        });
        let local = sign_ins.into_iter().map(|sign_in| sign_in.join().unwrap()).filter(|tenant| tenant == "local-dev");
        assert_eq!(local.count(), 1);
    }
    // The choice could not be written down: nobody is given Guest's projects.
    let computer = Computer::new();
    computer.project("local-dev", "cws_1");
    std::fs::rename(computer.partition("local-dev/cws_1"), computer.partition("cws_1")).unwrap();
    std::fs::remove_dir(computer.partition("local-dev")).unwrap();
    std::fs::write(computer.partition("local-dev"), b"not a folder").unwrap();
    assert_eq!((computer.opens("ada"), computer.opens("grace")), (account_tenant_id("ada"), account_tenant_id("grace")));
}

/// The choice belongs to the storage folder, not to the app's settings.
#[test]
fn another_storage_folder_opens_the_projects_the_account_has_there() {
    let computer = Computer::new();
    let account = account_tenant_id("ada");
    computer.project("local-dev", "cws_1");
    assert_eq!(computer.opens("ada"), "local-dev");
    std::fs::rename(computer.partition(""), computer.root.path().join("first")).unwrap();
    computer.project("local-dev", "cws_8");
    computer.project(&account, "cws_9");
    assert_eq!(computer.opens("ada"), account);
    std::fs::remove_dir_all(computer.partition("")).unwrap();
    std::fs::rename(computer.root.path().join("first"), computer.partition("")).unwrap();
    assert_eq!((computer.opens("ada"), computer.opens("grace")), ("local-dev".into(), account_tenant_id("grace")));
}

/// Going back to 1.1.90 and updating again. That version knows no owner mark:
/// it opens the account's own partition whatever Guest's holds, so what the
/// account makes there is real work and must be on the screen after the update.
#[test]
fn work_an_account_made_on_the_previous_version_is_visible_after_updating_again() {
    let computer = Computer::new();
    let account = account_tenant_id("ada");
    computer.project("local-dev", "cws_guest");
    assert_eq!(computer.opens("ada"), "local-dev", "the first update shows Guest's projects");

    // Back on 1.1.90, where the account's session names its own partition.
    computer.project(&account, "cws_made_after_going_back");

    let opened = computer.opens("ada");
    assert!(
        computer.partition(&opened).join("cws_made_after_going_back").is_dir(),
        "the session opens {opened}, which does not hold the project made on the previous version"
    );
    // Whoever decides which projects ada sees, nobody else sees them.
    assert_eq!(computer.opens("grace"), account_tenant_id("grace"));

    // Nothing moved, and the choice does not swing back with what is there.
    assert!(computer.partition("local-dev/cws_guest/.creator/workspace.json").is_file());
    computer.remove(&account, "cws_made_after_going_back");
    assert_eq!(computer.opens("ada"), account);
}

/// An unreadable folder of its own is not proof of new work in it.
#[test]
fn an_account_keeps_guests_projects_while_its_own_folder_cannot_be_read() {
    let computer = Computer::new();
    computer.project("local-dev", "cws_guest");
    assert_eq!(computer.opens("ada"), "local-dev");
    std::fs::write(computer.partition(&account_tenant_id("ada")), b"not a folder").unwrap();
    assert_eq!(computer.opens("ada"), "local-dev");
}

/// Signed in on 1.1.90 before (the app made the empty Tasks home in the
/// account's folder), then Guest's projects opened. One launch where a file of
/// that empty Tasks home cannot be read must not move the account for good.
#[test]
fn one_unreadable_file_of_the_empty_tasks_home_does_not_change_the_choice() {
    let computer = Computer::new();
    let account = account_tenant_id("ada");
    computer.project("local-dev", "cws_guest");
    let private = computer.partition(&account).join("cws_home/.creator");
    std::fs::create_dir_all(&private).unwrap();
    std::fs::write(private.join("workspace.json"), br#"{"reservedRole":"tasks_home"}"#).unwrap();
    assert_eq!(computer.opens("ada"), "local-dev");
    let busy = private.join("conversations.json");
    std::fs::create_dir(&busy).unwrap(); // read() fails, as when another program holds it
    let during = computer.opens("ada");
    std::fs::remove_dir(&busy).unwrap();
    assert_eq!((during, computer.opens("ada")), ("local-dev".into(), "local-dev".into()));
}
