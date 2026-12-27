use super::*;

/// Everyone. Always resolvable, never this user, and it is granted an
/// INHERITABLE read on the synthetic profile root so the child directories
/// have something to lose — the stand-in for `CodexSandboxUsers` on a host
/// that does not have the Codex sandbox installed.
const FOREIGN_SID: &str = "S-1-1-0";
/// The two spellings `icacls /save` uses for it: the well-known SDDL alias
/// and the literal SID. Which one appears is not ours to choose.
const FOREIGN_SPELLINGS: [&str; 2] = ["WD", FOREIGN_SID];

/// Whether the foreign principal is named in this descriptor at all.
fn names_foreign(descriptor: &Descriptor) -> bool {
    descriptor.aces().iter().any(|ace| {
        FOREIGN_SPELLINGS
            .iter()
            .any(|spelling| ace.sid.eq_ignore_ascii_case(spelling))
    })
}

struct Scratch(PathBuf);

impl Scratch {
    /// A synthetic profile root under the OS temporary directory. Nothing
    /// in these tests reads or writes the real profile.
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "codevalanche-profile-acl-{label}-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        fs::create_dir_all(&path).expect("synthetic profile root");
        // The inheritable foreign entry every child then inherits.
        assert!(
            icacls(&[
                path.as_os_str(),
                OsStr::new("/grant"),
                OsStr::new(&format!("*{FOREIGN_SID}:(OI)(CI)(RX)")),
            ]),
            "could not seed the synthetic profile with an inheritable entry",
        );
        Self(path)
    }

    fn directory(&self, name: &str) -> PathBuf {
        let path = self.0.join(name);
        fs::create_dir_all(&path).expect("synthetic profile directory");
        path
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

const CLEARED_ENVIRONMENT_CHILD_VARIABLE: &str = "CODEVALANCHE_ACL_CLEARED_ENVIRONMENT_CHILD";
const CLEARED_ENVIRONMENT_CHILD_MARKER: &str = "descriptor-read-without-environment";

/// The authority runs with a cleared environment: no `PATH`, no
/// `TMP`/`TEMP`. This re-runs the test binary that way, on one child test,
/// and requires the descriptor read to succeed there. Before the scratch
/// file moved beside the directory, the read went to the Windows directory
/// and failed, which is what the installed shell logged on every boot.
#[test]
fn reads_a_descriptor_with_a_cleared_environment() {
    let scratch = Scratch::new("cleared-environment");
    let directory = scratch.directory("agent-events-v2");
    let status = std::process::Command::new(std::env::current_exe().expect("test binary"))
        .env_clear()
        .env(CLEARED_ENVIRONMENT_CHILD_VARIABLE, &directory)
        .args([
            "--exact",
            "profile_acl::tests::cleared_environment_child",
            "--nocapture",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .expect("child test process");
    assert!(
        status.success(),
        "the descriptor could not be read from a process without an environment"
    );
    assert!(
        directory.join(CLEARED_ENVIRONMENT_CHILD_MARKER).is_file(),
        "the child did not perform the read"
    );
}

/// The child half of the test above. Without the parent's variable it does
/// nothing, so a normal run passes it trivially.
#[test]
fn cleared_environment_child() {
    let Some(directory) = std::env::var_os(CLEARED_ENVIRONMENT_CHILD_VARIABLE) else {
        return;
    };
    assert!(std::env::var_os("PATH").is_none(), "the parent did not clear the environment");
    let directory = PathBuf::from(directory);
    let descriptor = read_descriptor(&directory).expect("descriptor without an environment");
    assert!(descriptor.dacl.starts_with("D:"), "not a DACL: {}", descriptor.dacl);
    assert!(icacls_executable().is_absolute());
    fs::write(directory.join(CLEARED_ENVIRONMENT_CHILD_MARKER), descriptor.dacl)
        .expect("marker");
}

#[test]
fn icacls_is_addressed_in_the_system_directory() {
    let executable = icacls_executable();
    assert!(executable.is_absolute(), "{}", executable.display());
    assert!(executable.is_file(), "{}", executable.display());
    assert!(executable
        .file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case("icacls.exe")));
}

/// Whether this host has the Codex sandbox group at all. When it does, the
/// inherited entry is in the "before" listing and its removal is asserted
/// directly; when it does not, the Everyone stand-in carries the same
/// proof and the test says which case it ran.
fn sandbox_group_in(listing: &str) -> bool {
    listing.contains("CodexSandboxUsers")
}

#[test]
fn a_hardened_directory_names_only_this_user_and_inherits_nothing() {
    let scratch = Scratch::new("hardened");
    let directory = scratch.directory("bridge-tls");
    let sid = current_user_sid().expect("current user sid");

    let before = read_descriptor(&directory).expect("descriptor before");
    let before_listing = icacls_listing(&directory).expect("listing before");
    assert!(
        names_foreign(&before),
        "the synthetic profile did not inherit the foreign entry: {before:?}",
    );
    assert!(
        before.aces().iter().any(Ace::inherited),
        "nothing was inherited before hardening: {before:?}",
    );
    let sandbox_account_present = sandbox_group_in(&before_listing);
    println!(
        "profile-acl test host: CodexSandboxUsers {}",
        if sandbox_account_present {
            "PRESENT in the inherited DACL; its removal is asserted directly"
        } else {
            "ABSENT on this host; the inheritance break and the entry set are \
             proven through the Everyone stand-in instead"
        }
    );

    assert_eq!(
        harden_directory(&scratch.0, "bridge-tls"),
        Ok(Outcome::Hardened),
        "sid {sid}; descriptor after: {:?}; listing after: {:?}",
        read_descriptor(&directory),
        icacls_listing(&directory),
    );

    // (a) The operator's own view: no sandbox entry, nothing inherited.
    let listing = icacls_listing(&directory).expect("listing after");
    assert!(
        !listing.contains("CodexSandboxUsers"),
        "the sandbox account survived hardening: {listing}",
    );
    assert!(
        !listing.contains("(I)"),
        "an inherited entry survived hardening: {listing}",
    );
    if sandbox_account_present {
        assert!(
            sandbox_group_in(&before_listing) && !sandbox_group_in(&listing),
            "the sandbox account was present before and must be gone after",
        );
    }

    // The same claim on the descriptor itself, where nothing is localized.
    let after = read_descriptor(&directory).expect("descriptor after");
    assert!(after.protected(), "the DACL is not protected: {after:?}");
    assert!(
        !after.names_other_than(&sid),
        "another principal is still named: {after:?}",
    );
    assert!(
        !after.aces().iter().any(Ace::inherited),
        "an inherited entry survived: {after:?}",
    );
    assert!(
        is_owner_only(&after, &sid),
        "the entry set is not the owner-only one: {after:?}",
    );
}

/// N124: under a parent whose permissions are not inheritable, Windows gives a
/// new directory entries of its own (SYSTEM, Administrators), not inherited
/// ones. The Vercel link, whose token folder is made this way, answered 409.
#[test]
fn a_directory_born_with_entries_of_its_own_becomes_owner_only() {
    let scratch = Scratch::new("own-entries");
    let sid = current_user_sid().expect("current user sid");
    let parent = scratch.directory("vercel-users");
    win32::write_dacl(&parent, &format!("D:P(A;;FA;;;{sid})")).expect("nothing to inherit");
    let directory = scratch.directory("vercel-users/harness-private");
    let before = read_descriptor(&directory).expect("descriptor before");
    assert!(
        before.names_other_than(&sid) && !before.aces().iter().any(Ace::inherited),
        "the directory was not born with entries of its own: {before:?}",
    );

    assert_eq!(harden_directory(&parent, "harness-private"), Ok(Outcome::Hardened));

    let after = read_descriptor(&directory).expect("descriptor after");
    assert!(is_owner_only(&after, &sid), "still shared: {after:?}");
    assert_eq!(
        parse_saved_descriptor(&saved_descriptor_path(&parent, "harness-private")).expect("saved"),
        before,
        "what was saved is not the descriptor that was replaced",
    );
    assert_eq!(harden_directory(&parent, "harness-private"), Ok(Outcome::AlreadyPrivate));
}

#[test]
fn hardening_propagates_to_what_is_already_inside_the_directory() {
    let scratch = Scratch::new("subtree");
    let directory = scratch.directory("mobile-bridge");
    let inner = directory.join("devices");
    fs::create_dir_all(&inner).expect("inner directory");
    assert!(
        names_foreign(&read_descriptor(&inner).expect("inner before")),
        "the inner directory did not inherit the foreign entry",
    );

    assert_eq!(
        harden_directory(&scratch.0, "mobile-bridge"),
        Ok(Outcome::Hardened)
    );

    let inner_after = read_descriptor(&inner).expect("inner after");
    assert!(
        !names_foreign(&inner_after),
        "content written before the change kept the foreign entry: {inner_after:?}",
    );
}

#[test]
fn re_applying_changes_nothing_and_keeps_the_first_saved_descriptor() {
    let scratch = Scratch::new("idempotent");
    let directory = scratch.directory("codevalanche-engine");
    let original = read_descriptor(&directory).expect("descriptor before");

    assert_eq!(
        harden_directory(&scratch.0, "codevalanche-engine"),
        Ok(Outcome::Hardened)
    );
    let first = read_descriptor(&directory).expect("descriptor after first");
    let saved_path = saved_descriptor_path(&scratch.0, "codevalanche-engine");
    let saved_after_first = fs::read(&saved_path).expect("saved descriptor");

    // (b) Second call: already private, so nothing is written at all.
    assert_eq!(
        harden_directory(&scratch.0, "codevalanche-engine"),
        Ok(Outcome::AlreadyPrivate)
    );
    assert_eq!(
        read_descriptor(&directory).expect("descriptor after second"),
        first,
        "a second apply changed the descriptor",
    );
    assert_eq!(
        fs::read(&saved_path).expect("saved descriptor after second"),
        saved_after_first,
        "the second apply overwrote the saved descriptor",
    );
    assert_eq!(
        parse_saved_descriptor(&saved_path).expect("saved descriptor parses"),
        original,
        "what was saved is not the descriptor that was replaced",
    );
}

/// The save names the folder first, and a path on drive D starts like a descriptor does.
#[test]
fn a_save_made_for_a_folder_on_drive_d_is_read_back_whole() {
    let scratch = Scratch::new("drive-d");
    let saved = scratch.0.join("saved.acl");
    let dacl = "D:AI(A;OICI;0x1200a9;;;BU)(A;OICIID;FA;;;SY)";
    for folder in ["D:\\work\\.creator", "D:/work/.creator", "C:\\work\\.creator"] {
        let text: Vec<u8> = format!("\u{feff}{folder}\r\n{dacl}\r\n").encode_utf16().flat_map(u16::to_le_bytes).collect();
        fs::write(&saved, text).expect("save");
        assert_eq!(parse_saved_descriptor(&saved).expect("read back").dacl(), dacl, "{folder}");
    }
}

#[test]
fn restoring_brings_back_the_descriptor_that_was_replaced() {
    let scratch = Scratch::new("restore");
    let directory = scratch.directory("agent-events-v2");
    let original = read_descriptor(&directory).expect("descriptor before");
    assert!(
        names_foreign(&original),
        "nothing to restore: the foreign entry was not there to begin with",
    );

    assert_eq!(
        harden_directory(&scratch.0, "agent-events-v2"),
        Ok(Outcome::Hardened)
    );
    assert_ne!(
        read_descriptor(&directory).expect("descriptor hardened"),
        original
    );

    // (c) The original entry set, exactly.
    assert_eq!(restore_directory(&scratch.0, "agent-events-v2"), Ok(()));
    assert_eq!(
        read_descriptor(&directory).expect("descriptor restored"),
        original,
        "the restored descriptor is not the one that was replaced",
    );
    assert!(
        !saved_descriptor_path(&scratch.0, "agent-events-v2").exists(),
        "a stale saved descriptor survived the restore",
    );
    assert_eq!(
        restore_directory(&scratch.0, "agent-events-v2"),
        Err(AclError::NotSaved),
        "a second restore must not claim to have undone anything",
    );
}

#[test]
fn an_absent_directory_is_not_created_and_its_parent_is_not_touched() {
    let scratch = Scratch::new("absent");
    let parent_before = read_descriptor(&scratch.0).expect("parent before");

    // (d) Every declared name is absent in this profile.
    for name in PRIVATE_PROFILE_DIRECTORIES {
        assert_eq!(
            harden_directory(&scratch.0, name),
            Ok(Outcome::Absent),
            "{name} was not reported absent",
        );
        assert!(
            !scratch.0.join(name).exists(),
            "{name} was created by a call that should have done nothing",
        );
    }
    assert_eq!(
        read_descriptor(&scratch.0).expect("parent after"),
        parent_before,
        "the profile root's own descriptor changed",
    );
    assert!(
        !state_directory(&scratch.0).exists(),
        "the state directory was created although nothing was saved",
    );
    assert!(
        !scratch.0.join("auth").exists(),
        "auth was created although nothing was saved",
    );
}

#[test]
fn the_profile_root_itself_is_never_hardened() {
    let scratch = Scratch::new("root");
    scratch.directory("bridge-tls");
    scratch.directory("codex-local-homes");
    let root_before = read_descriptor(&scratch.0).expect("root before");

    let report = harden_profile_directories(&scratch.0);
    assert!(
        report
            .iter()
            .any(|(name, outcome)| name == "bridge-tls" && outcome == &Ok(Outcome::Hardened)),
        "the sweep did not harden the directory that exists: {report:?}",
    );

    let root_after = read_descriptor(&scratch.0).expect("root after");
    assert_eq!(
        root_after, root_before,
        "the sweep changed the profile root's own descriptor",
    );
    assert!(
        names_foreign(&root_after),
        "the profile root lost an entry the user's other software relies on",
    );
}

#[test]
fn every_codex_home_family_directory_is_declared_and_nothing_else_is() {
    let scratch = Scratch::new("codex-homes");
    scratch.directory("codex-local-homes");
    scratch.directory("codex-api-key-homes");
    scratch.directory("codex-account-profiles");
    scratch.directory("codex-unrelated");
    scratch.directory("other-homes");
    fs::write(scratch.0.join("codex-threads.json"), b"{}").expect("unrelated file");

    let declared = declared_directories(&scratch.0);
    for expected in [
        "agent-events-v2",
        "bridge-tls",
        "codevalanche-engine",
        "codex-api-key-homes",
        "codex-account-profiles",
        "codex-local-homes",
        "mobile-bridge",
        "pty-transcripts",
    ] {
        assert!(
            declared.iter().any(|name| name == expected),
            "{expected} is not declared: {declared:?}",
        );
    }
    for unexpected in ["codex-unrelated", "other-homes", "codex-threads.json"] {
        assert!(
            !declared.iter().any(|name| name == unexpected),
            "{unexpected} must not be declared: {declared:?}",
        );
    }
    let report = harden_profile_directories(&scratch.0);
    for family in ["codex-local-homes", "codex-api-key-homes", "codex-account-profiles"] {
        assert!(
            report
                .iter()
                .any(|(name, outcome)| name == family && outcome == &Ok(Outcome::Hardened)),
            "{family} was not hardened: {report:?}",
        );
        let listing = icacls_listing(&scratch.0.join(family)).expect("listing");
        assert!(!listing.contains("CodexSandboxUsers"), "{listing}");
        assert!(!listing.contains("(I)"), "{listing}");
    }
}

#[test]
fn a_name_that_leaves_the_profile_is_refused_before_anything_is_read() {
    let scratch = Scratch::new("escape");
    for name in [
        "..",
        "../auth",
        r"..\auth",
        r"C:\Windows",
        "bridge-tls/keys",
        "",
    ] {
        assert_eq!(
            harden_directory(&scratch.0, name),
            Err(AclError::NameInvalid),
            "{name} was not refused",
        );
    }
}

#[test]
fn a_file_or_a_reparse_point_standing_in_for_a_directory_is_refused() {
    let scratch = Scratch::new("not-a-directory");
    fs::write(scratch.0.join("bridge-tls"), b"not a directory").expect("decoy file");
    assert_eq!(
        harden_directory(&scratch.0, "bridge-tls"),
        Err(AclError::NotADirectory),
    );
}

#[test]
fn the_report_names_every_declared_directory_and_its_outcome() {
    let scratch = Scratch::new("report");
    scratch.directory("bridge-tls");
    let response = harden_response(&scratch.0);
    assert!(response.ok);
    assert_eq!(response.data["allPrivate"], serde_json::json!(true));
    let directories = response.data["directories"]
        .as_array()
        .expect("directories array")
        .clone();
    assert_eq!(directories.len(), declared_directories(&scratch.0).len());
    assert!(directories.iter().any(|entry| {
        entry["name"] == serde_json::json!("bridge-tls")
            && entry["outcome"] == serde_json::json!("hardened")
    }));
    assert!(directories.iter().any(|entry| {
        entry["name"] == serde_json::json!("mobile-bridge")
            && entry["outcome"] == serde_json::json!("absent")
    }));
}

#[test]
fn the_owner_only_shape_rejects_every_way_a_directory_stays_shared() {
    let sid = "S-1-5-21-1-2-3-1001";
    let private = Descriptor {
        dacl: format!("D:PAI(A;OICI;FA;;;{sid})"),
    };
    assert!(is_owner_only(&private, sid));

    for shared in [
        // Not protected: the parent can put entries back at any moment.
        format!("D:AI(A;OICI;FA;;;{sid})"),
        // A second principal.
        format!("D:PAI(A;OICI;FA;;;{sid})(A;OICI;0x1200a9;;;S-1-1-0)"),
        // Somebody else's directory.
        "D:PAI(A;OICI;FA;;;S-1-1-0)".to_owned(),
        // Read instead of full control.
        format!("D:PAI(A;OICI;0x1200a9;;;{sid})"),
        // Inherit-only: the entry does not apply to the directory itself.
        format!("D:PAI(A;OICIIO;FA;;;{sid})"),
        // Still inherited, so still tied to the parent's entry set.
        format!("D:PAI(A;OICIID;FA;;;{sid})"),
        // No entry at all is a different object than the one asked for.
        "D:PAI".to_owned(),
    ] {
        assert!(
            !is_owner_only(
                &Descriptor {
                    dacl: shared.clone()
                },
                sid
            ),
            "{shared} was accepted as owner-only",
        );
    }
}
