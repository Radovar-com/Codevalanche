use super::*;
use serde_json::Value;

const MUTEX: &str = r"Local\Codevalanche.Installer.36588.150639031";

struct Fixture {
    _root: tempfile::TempDir,
    exe: PathBuf,
    journal: PathBuf,
    db: PathBuf,
    copy: PreMigrationBackup,
}

impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let install = root.path().join("installer");
        let aside = install.join(ASIDE_DIR);
        fs::create_dir_all(&aside).unwrap();
        let exe = install.join("Codevalanche.exe");
        fs::write(&exe, b"synthetic build B").unwrap();
        fs::write(aside.join("Codevalanche.exe"), b"synthetic build A").unwrap();
        fs::write(aside.join(EXECUTOR_FILE), b"synthetic recovery executor").unwrap();
        let journal = install.join(JOURNAL_FILE);
        fs::write(
            &journal,
            journal_text(MUTEX, "Codevalanche.exe", "committed"),
        )
        .unwrap();
        let store = root.path().join("profile").join("codevalanche-store");
        fs::create_dir_all(&store).unwrap();
        let db = store.join("fixture.sqlite");
        fs::write(&db, b"synthetic canonical database").unwrap();
        let copy_path = store.join("fixture.sqlite.pre-migration-v5-20261129.sqlite");
        fs::write(&copy_path, b"synthetic checked copy").unwrap();
        let copy = PreMigrationBackup {
            path: copy_path,
            schema_version: 5,
            point: 5,
        };
        Self {
            _root: root,
            exe,
            journal,
            db,
            copy,
        }
    }
}

fn journal_text(mutex: &str, moved: &str, terminal: &str) -> String {
    format!("from=1.1.77+11\r\nto=1.1.77+12\r\nmutex={mutex}\r\narmed\r\nmoving={moved}\r\nmoved={moved}\r\nwriting\r\n{terminal}\r\n")
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

#[test]
fn persisted_receipt_binds_the_installer_attempt_to_the_exact_files() {
    let fixture = Fixture::new();
    {
        let attempt = committed_attempt(&fixture.exe, "1.1.77.12").unwrap();
        persist(&attempt, &fixture.db, &fixture.copy).unwrap();
    }
    // Re-read entirely from disk after dropping the running process's facts.
    let receipt: Value =
        serde_json::from_slice(&fs::read(receipt_path(&fixture.copy.path)).unwrap()).unwrap();
    assert_eq!(receipt["attempt"], MUTEX);
    assert_eq!(receipt["fromVersion"], "1.1.77+11");
    assert_eq!(receipt["toVersion"], "1.1.77+12");
    assert_eq!(receipt["previousExeSha256"], digest(b"synthetic build A"));
    assert_eq!(receipt["currentExeSha256"], digest(b"synthetic build B"));
    assert_eq!(receipt["copySha256"], digest(b"synthetic checked copy"));
    assert_eq!(
        receipt["database"],
        fixture.db.canonicalize().unwrap().to_str().unwrap()
    );
    assert_eq!(
        receipt["copy"],
        fixture.copy.path.file_name().unwrap().to_str().unwrap()
    );
    assert_eq!(receipt["schemaVersion"], 5);
    assert_eq!(receipt["migrationPoint"], 5);
    assert_eq!(
        fs::read(&fixture.db).unwrap(),
        b"synthetic canonical database"
    );
}

#[test]
fn wrong_version_or_unproved_payload_cannot_author_a_receipt() {
    let fixture = Fixture::new();
    for version in ["1.1.77", "1.1.77+11", "1.1.77+13"] {
        assert!(committed_attempt(&fixture.exe, version).is_none());
    }
    for (moved, terminal) in [
        (r"..\Codevalanche.exe", "committed"),
        ("Creator Desktop.exe", "committed"),
        ("Codevalanche.exe", "rolled-back"),
    ] {
        fs::write(&fixture.journal, journal_text(MUTEX, moved, terminal)).unwrap();
        assert!(committed_attempt(&fixture.exe, "1.1.77+12").is_none());
    }
    assert!(!receipt_path(&fixture.copy.path).exists());
}

#[test]
fn a_changed_attempt_cannot_leave_provenance_for_the_new_attempt() {
    let fixture = Fixture::new();
    let attempt = committed_attempt(&fixture.exe, "1.1.77+12").unwrap();
    let next = journal_text(
        r"Local\Codevalanche.Installer.36600.150639100",
        "Codevalanche.exe",
        "committed",
    );
    fs::write(&fixture.journal, next).unwrap();
    assert!(persist(&attempt, &fixture.db, &fixture.copy).is_err());
    assert!(!receipt_path(&fixture.copy.path).exists());
}
