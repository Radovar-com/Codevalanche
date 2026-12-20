//! Synthetic files only: the real source resolver and observer retain their guards.
use super::*;
use crate::{HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use std::collections::BTreeMap;

struct Offline;
impl HttpTransport for Offline {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        panic!("no network in metadata tests")
    }
}
impl SecretCustody for Offline {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        panic!("no credential storage")
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        panic!("no credential reads")
    }
}

struct Fixture {
    _root: tempfile::TempDir,
    ctx: Context,
    target: Target,
    home: PathBuf,
    metadata: PathBuf,
}
fn fixture(named: bool) -> Fixture {
    let parent = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../.fn2-tools/auth-metadata-tests");
    fs::create_dir_all(&parent).unwrap();
    let root = tempfile::tempdir_in(fsx::realpath(&parent).unwrap()).unwrap();
    let profile = root.path().join("profile");
    let user = root.path().join("user");
    let home = if named {
        root.path().join("named-claude")
    } else {
        user.join(".claude")
    };
    for directory in [&profile, &user, &home] {
        fs::create_dir_all(directory).unwrap();
    }
    let mut env = BTreeMap::from([
        ("HOME".into(), user.to_string_lossy().into_owned()),
        ("USERPROFILE".into(), user.to_string_lossy().into_owned()),
        (
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
            profile.to_string_lossy().into_owned(),
        ),
    ]);
    if named {
        env.insert(
            "CLAUDE_CONFIG_DIR".into(),
            home.to_string_lossy().into_owned(),
        );
    }
    let id = identity::ensure_slot(&Env::new(profile.to_str()), "claude-primary").unwrap();
    let target = Target::Slot {
        slot: "claude-primary",
        connection_id: id,
    };
    let metadata = if named {
        home.join(".claude.json")
    } else {
        user.join(".claude.json")
    };
    // Opaque synthetic presence only: no login, key or token is supplied or parsed.
    fs::write(
        home.join(".credentials.json"),
        b"synthetic credential presence",
    )
    .unwrap();
    let ctx = Context::new(
        fsx::realpath(&profile).unwrap(),
        env,
        1_700_000_000_000,
        Arc::new(Offline),
        Arc::new(Offline),
    )
    .unwrap();
    Fixture {
        _root: root,
        ctx,
        target,
        home,
        metadata,
    }
}
fn metadata(subject: &str, bytes: usize) -> String {
    let prefix = format!("{{\"oauthAccount\":{{\"emailAddress\":\"{subject}\"}},\"padding\":\"");
    let suffix = "\"}";
    format!(
        "{prefix}{}{suffix}",
        "x".repeat(bytes - prefix.len() - suffix.len())
    )
}
fn observer() -> Observer {
    Observer::new(Catalog::new(60_000, 3_000, Arc::new(|| 1_700_000_000_000)))
}
fn verify(f: &Fixture, observer: &Observer) -> bool {
    observer.observe(&f.ctx, &f.target, 0, Arc::new(|_| true))
}

fn accepts_large_metadata(named: bool) {
    let f = fixture(named);
    // The source store already admits plain metadata up to 1 MiB. A normal
    // project/history payload must not erase its small noncredential subject.
    fs::write(&f.metadata, metadata("synthetic-subject", 607 * 1024)).unwrap();
    let decoy = if named {
        PathBuf::from(f.ctx.env("HOME").unwrap()).join(".claude.json")
    } else {
        f.home.join(".claude.json")
    };
    fs::write(decoy, metadata("other-synthetic-subject", 256)).unwrap();
    let source = resolve_source(&f.ctx, &f.target).expect("bounded plain metadata resolves");
    assert!(source.home == f.home);
    assert!(
        source.source.subject.as_deref() == Some("synthetic-subject"),
        "subject must come from the declared metadata provenance"
    );
    let observer = observer();
    assert!(
        verify(&f, &observer),
        "official success with an unchanged complete source must verify"
    );
    assert!(observer
        .evidence(&f.ctx, &f.target)
        .is_some_and(|e| e.state == "verified"));
}

#[test]
fn ambient_claude_subject_within_the_admitted_metadata_bound_verifies() {
    accepts_large_metadata(false)
}
#[test]
fn named_claude_subject_within_the_admitted_metadata_bound_verifies() {
    accepts_large_metadata(true)
}

#[test]
fn metadata_limit_is_inclusive_and_oversized_replacement_cannot_reuse_a_receipt() {
    let f = fixture(false);
    fs::write(&f.metadata, metadata("synthetic-subject", 1024 * 1024)).unwrap();
    let observer = observer();
    assert!(
        verify(&f, &observer),
        "metadata at the existing 1 MiB bound is accepted"
    );
    fs::write(&f.metadata, metadata("synthetic-subject", 1024 * 1024 + 1)).unwrap();
    assert!(resolve_source(&f.ctx, &f.target).is_none());
    assert!(!verify(&f, &observer));
    assert!(
        observer.evidence(&f.ctx, &f.target).is_none(),
        "oversized replacement cannot inherit verified status"
    );
}

#[test]
fn malformed_or_missing_subject_never_becomes_authenticated() {
    for body in ["{", "{}", r#"{"oauthAccount":{"emailAddress":""}}"#] {
        let f = fixture(false);
        fs::write(&f.metadata, body).unwrap();
        let observer = observer();
        assert!(!verify(&f, &observer));
        assert!(observer
            .evidence(&f.ctx, &f.target)
            .is_none_or(|e| e.state != "verified"));
    }
}

#[test]
fn subject_or_credential_changes_during_official_check_cannot_verify_old_binding() {
    for change_subject in [false, true] {
        let f = fixture(false);
        fs::write(&f.metadata, metadata("synthetic-subject", 256)).unwrap();
        let observer = observer();
        assert!(verify(&f, &observer));
        let file = if change_subject {
            f.metadata.clone()
        } else {
            f.home.join(".credentials.json")
        };
        let replacement = if change_subject {
            metadata("replacement-subject", 256)
        } else {
            "replaced synthetic credential presence".into()
        };
        assert!(!observer.observe(
            &f.ctx,
            &f.target,
            0,
            Arc::new(move |_| {
                fs::write(&file, &replacement).unwrap();
                true
            })
        ));
        assert!(
            observer.evidence(&f.ctx, &f.target).is_none(),
            "changed source cannot inherit the old receipt"
        );
    }
}

#[test]
fn another_connection_cannot_borrow_verified_subject_metadata() {
    let f = fixture(false);
    fs::write(&f.metadata, metadata("synthetic-subject", 256)).unwrap();
    let observer = observer();
    assert!(verify(&f, &observer));
    let other = Target::Slot {
        slot: "claude-primary",
        connection_id: "cvconn_00000002-0000-4000-8000-000000000002".into(),
    };
    assert!(!observer.observe(&f.ctx, &other, 0, Arc::new(|_| true)));
    assert!(observer.evidence(&f.ctx, &other).is_none());
}

#[test]
fn metadata_with_a_second_hard_link_cannot_reuse_verified_status() {
    let f = fixture(false);
    fs::write(&f.metadata, metadata("synthetic-subject", 256)).unwrap();
    let observer = observer();
    assert!(verify(&f, &observer));
    fs::hard_link(&f.metadata, f.home.join("metadata-link")).unwrap();
    assert!(resolve_source(&f.ctx, &f.target).is_none());
    assert!(observer.evidence(&f.ctx, &f.target).is_none());
}

#[test]
fn a_renewed_login_file_keeps_the_sign_in_and_another_account_or_a_removed_login_does_not() {
    let f = fixture(false);
    fs::write(&f.metadata, metadata("synthetic-subject", 256)).unwrap();
    let observer = observer();
    assert!(verify(&f, &observer));
    // The CLI renews its token: same account, the login file rewritten with a new identity.
    std::thread::sleep(std::time::Duration::from_millis(20));
    fs::write(f.home.join(".credentials.json"), "renewed synthetic credential presence").unwrap();
    assert!(
        observer.evidence(&f.ctx, &f.target).is_some_and(|e| e.state == "verified"),
        "a renewal is the same sign-in: Your AIs must not flip to not connected"
    );
    // Another account signed in on the same connection is a new sign-in.
    fs::write(&f.metadata, metadata("other-subject", 256)).unwrap();
    assert!(observer.evidence(&f.ctx, &f.target).is_none());
    // A removed login is no sign-in.
    fs::write(&f.metadata, metadata("synthetic-subject", 256)).unwrap();
    assert!(observer.evidence(&f.ctx, &f.target).is_some_and(|e| e.state == "verified"));
    fs::remove_file(f.home.join(".credentials.json")).unwrap();
    assert!(observer.evidence(&f.ctx, &f.target).is_none_or(|e| e.state != "verified"));
}
