//! Defect #80, proven on a synthetic profile shaped like the live one.
//!
//! The live profile showed `CodexSandboxUsers:(I)(OI)(CI)(RX)` on every
//! directory the sweep did not name: Claude's local-engine sessions, the
//! session-recovery draft, the WebView2 profiles, the logs, the account-profile
//! copies, and every workspace's `.creator` metadata. This test builds that
//! shape with Everyone as the stand-in principal and runs the one entry point
//! the shell calls, `hardenProfileDirectories`.
//!
//! It is also the listing of what is left on purpose: the working tree of a
//! Codevalanche-made project keeps every entry it had (the Codex sandbox reads
//! and writes there), the per-run copies Codex is told to read keep read
//! access, and a folder the person adopted is never touched at all.

use super::*;

/// Everyone: the stand-in for `CodexSandboxUsers` (see `profile_acl::tests`).
pub(super) const FOREIGN_SID: &str = "S-1-1-0";

pub(super) fn names_foreign(descriptor: &Descriptor) -> bool {
    descriptor
        .aces()
        .iter()
        .any(|ace| ace.sid.eq_ignore_ascii_case("WD") || ace.sid.eq_ignore_ascii_case(FOREIGN_SID))
}

/// The access mask an SDDL rights field spells, for the rights these tests
/// meet: a hex mask or the file aliases.
fn rights_mask(rights: &str) -> u32 {
    if let Some(hex) = rights.strip_prefix("0x").or_else(|| rights.strip_prefix("0X")) {
        return u32::from_str_radix(hex, 16).expect("hex rights");
    }
    let mut mask = 0;
    for alias in rights.as_bytes().chunks(2) {
        mask |= match alias {
            b"FA" => 0x001F_01FF,
            b"FR" => 0x0012_0089,
            b"FW" => 0x0012_0116,
            b"FX" => 0x0012_00A0,
            b"GA" => 0x1000_0000,
            b"GR" => 0x8000_0000,
            b"GW" => 0x4000_0000,
            b"GX" => 0x2000_0000,
            b"SD" => 0x0001_0000,
            b"RC" => 0x0002_0000,
            b"WD" => 0x0004_0000,
            b"WO" => 0x0008_0000,
            other => panic!("unexpected rights alias {}", String::from_utf8_lossy(other)),
        };
    }
    mask
}

/// Any bit that changes the object: data, attributes, deletion, the DACL, the
/// owner, or a generic right that maps onto one of those.
const WRITE_BITS: u32 =
    0x0000_0156 | 0x0001_0000 | 0x0004_0000 | 0x0008_0000 | 0x4000_0000 | 0x1000_0000;

pub(super) fn foreign_can_write(descriptor: &Descriptor) -> bool {
    descriptor.aces().iter().any(|ace| {
        ace.kind.eq_ignore_ascii_case("A")
            && (ace.sid.eq_ignore_ascii_case("WD") || ace.sid.eq_ignore_ascii_case(FOREIGN_SID))
            && rights_mask(&ace.rights) & WRITE_BITS != 0
    })
}

pub(super) fn grant(path: &Path, entry: &str) {
    assert!(
        icacls(&[path.as_os_str(), OsStr::new("/grant"), OsStr::new(entry)]),
        "could not grant {entry} on {}",
        path.display()
    );
}

/// A temporary root with an inheritable foreign read entry, removed on drop.
pub(super) struct Root(pub(super) PathBuf);

impl Root {
    pub(super) fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "codevalanche-acl-coverage-{label}-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        fs::create_dir_all(&path).expect("root");
        grant(&path, &format!("*{FOREIGN_SID}:(OI)(CI)(RX)"));
        Self(path)
    }

    pub(super) fn file(&self, relative: &str) -> PathBuf {
        let path = self.0.join(relative);
        fs::create_dir_all(path.parent().expect("parent")).expect("parent directory");
        fs::write(&path, b"synthetic").expect("file");
        path
    }

    pub(super) fn directory(&self, relative: &str) -> PathBuf {
        let path = self.0.join(relative);
        fs::create_dir_all(&path).expect("directory");
        path
    }
}

impl Drop for Root {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// The directories defect #80 found readable, each with one file inside.
const SENSITIVE_FILES: &[&str] = &[
    "claude-local-sessions/083015bf/projects/session.jsonl",
    "claude-local-sessions/083015bf/shell-snapshots/snapshot.sh",
    "session-recovery/session/current.json",
    "webview2/main-studio/EBWebView/Default/Local Storage/leveldb/000003.log",
    "logs/main.log",
    "agent-events/events.audit.key",
    "mobile-live-agent-events/events.audit.key",
    "context-os/conversation-turn-ledgers-v1/ledger.json",
    "diagnostics/codevalanche-diagnostics-20260906-155208-1dea5ca44dcc34af/bundle.json",
    "audit-chain/acct-1/chain.jsonl",
];

const MANAGED: &str = ".creator-workspaces/acct-1/cws_managed";
const ADOPTED: &str = ".creator-workspaces/acct-1/cws_adopted";

/// Workspace metadata: conversations, drafts, queues, snapshots, uploads.
const METADATA_FILES: &[&str] = &[
    ".creator-workspaces/acct-1/cws_managed/.creator/conversations.json",
    ".creator-workspaces/acct-1/cws_managed/.creator/conversation-messages.json",
    ".creator-workspaces/acct-1/cws_managed/.creator/studio-ui-state.json",
    ".creator-workspaces/acct-1/cws_managed/.creator/prompt-queues/queue.json",
    ".creator-workspaces/acct-1/cws_managed/.creator/snapshots/s1/main.ts",
    ".creator-workspaces/acct-1/cws_managed/.creator/chat-attachments/index.json",
    ".creator-workspaces/acct-1/cws_managed/.creator/chat-attachments/cab_1/upload.pdf",
    ".creator-workspaces/acct-1/cws_adopted/.creator/conversations.json",
    ".creator-workspaces/acct-1/cws_adopted/.creator/workspace-root.json",
];

/// The working tree of a Codevalanche-made project: the Codex sandbox's own.
const WORKING_TREE_FILES: &[&str] = &[
    ".creator-workspaces/acct-1/cws_managed/README.md",
    ".creator-workspaces/acct-1/cws_managed/src/main.ts",
    ".creator-workspaces/acct-1/cws_managed/.codex-run/external-agent/run.json",
];

/// The per-run copy Codex names to the model by path and reads with its own
/// (sandboxed) shell (`codevalancheDesktopNativeAttachments.ts`).
const NATIVE_COPY: &str =
    ".creator-workspaces/acct-1/cws_managed/.creator/chat-attachments/native/run-1/doc.txt";

#[test]
fn the_sweep_makes_the_metadata_private_and_leaves_the_sandbox_its_own_tree() {
    let profile = Root::new("profile");
    let elsewhere = Root::new("adopted-folder");
    let owner_folder = elsewhere.file("project/README.md");
    let owner_folder_before = read_descriptor(owner_folder.parent().expect("project"))
        .expect("adopted folder before");
    for file in SENSITIVE_FILES.iter().chain(METADATA_FILES).chain(WORKING_TREE_FILES) {
        profile.file(file);
    }
    profile.directory("claude-account-profiles");
    profile.file(NATIVE_COPY);
    profile.file(".creator-workspaces/profile-migrations/guest-to-acct-1.json");
    // What Codex adds on a workspace-write run: Modify on the working-tree root.
    grant(&profile.0.join(MANAGED), &format!("*{FOREIGN_SID}:(OI)(CI)(M)"));
    let root_before = read_descriptor(&profile.0).expect("profile root before");

    let response = harden_response(&profile.0);
    assert!(response.ok);
    assert_eq!(response.data["allPrivate"], serde_json::json!(true), "{:?}", response.data);

    let sid = current_user_sid().expect("sid");
    let mut private_directories: Vec<String> = SENSITIVE_FILES
        .iter()
        .map(|file| file.split('/').next().expect("top").to_owned())
        .collect();
    private_directories.push("claude-account-profiles".to_owned());
    private_directories.push(format!("{MANAGED}/.creator"));
    private_directories.push(format!("{ADOPTED}/.creator"));
    for directory in &private_directories {
        let descriptor = read_descriptor(&profile.0.join(directory)).expect("descriptor");
        assert!(is_owner_only(&descriptor, &sid), "{directory} is still shared: {descriptor:?}");
    }
    for file in SENSITIVE_FILES.iter().chain(METADATA_FILES) {
        let descriptor = read_descriptor(&profile.0.join(file)).expect("descriptor");
        assert!(!names_foreign(&descriptor), "{file} is still readable: {descriptor:?}");
    }

    // Deliberately left: the working tree keeps read AND write for the sandbox.
    for file in WORKING_TREE_FILES.iter().copied().chain([MANAGED]) {
        let descriptor = read_descriptor(&profile.0.join(file)).expect("descriptor");
        assert!(
            names_foreign(&descriptor) && foreign_can_write(&descriptor),
            "{file} lost the access the Codex sandbox works with: {descriptor:?}",
        );
    }
    // Deliberately left readable: the copies Codex reads, now and after the
    // sweep, in a managed project and in an adopted project's sidecar alike.
    let later_copy = profile.file(
        ".creator-workspaces/acct-1/cws_managed/.creator/chat-attachments/native/run-2/next.txt",
    );
    let adopted_copy = profile.file(
        ".creator-workspaces/acct-1/cws_adopted/.creator/chat-attachments/native/run-3/doc.txt",
    );
    for copy in [profile.0.join(NATIVE_COPY), later_copy, adopted_copy] {
        let descriptor = read_descriptor(&copy).expect("descriptor");
        assert!(names_foreign(&descriptor), "{} is no longer readable by the sandbox", copy.display());
        assert!(!foreign_can_write(&descriptor), "{} became writable: {descriptor:?}", copy.display());
    }
    // Never touched: the profile root, the store above the projects, and the
    // folder an adopted project points at.
    assert_eq!(read_descriptor(&profile.0).expect("profile root after"), root_before);
    for store in [".creator-workspaces", ".creator-workspaces/acct-1", ".creator-workspaces/profile-migrations"] {
        let descriptor = read_descriptor(&profile.0.join(store)).expect("store");
        assert!(names_foreign(&descriptor), "{store} was changed: {descriptor:?}");
        assert!(!descriptor.protected(), "{store} was changed: {descriptor:?}");
    }
    assert_eq!(
        read_descriptor(owner_folder.parent().expect("project")).expect("adopted folder after"),
        owner_folder_before,
        "the person's own folder was changed",
    );
}

// Windows writes some account SIDs of this machine's own domain as SDDL
// aliases: the built-in Administrator (RID 500) comes back as `LA`. A process
// running as that account (a CI runner, a fresh VM) used to read its own
// owner-only grant as somebody else's and fail every verification.

#[test]
fn the_built_in_administrator_alias_reads_as_its_sid() {
    let administrator = win32::literal_sid("LA").expect("the built-in Administrator has a SID on every Windows host");
    assert!(administrator.starts_with("S-1-5-21-") && administrator.ends_with("-500"), "{administrator}");
    let read = Descriptor { dacl: win32::expand_domain_aliases("D:PAI(A;OICI;FA;;;LA)") };
    assert_eq!(read.dacl(), format!("D:PAI(A;OICI;FA;;;{administrator})"));
    assert!(is_owner_only(&read, &administrator));
    assert!(!read.names_other_than(&administrator));
}

#[test]
fn universal_aliases_and_literal_sids_are_left_as_written() {
    let written = "D:P(A;OICI;FA;;;S-1-5-21-1-2-3-1001)(A;OICI;0x1200a9;;;AU)(A;OICI;0x1200a9;;;BU)(A;;FA;;;WD)";
    assert_eq!(win32::expand_domain_aliases(written), written);
}
