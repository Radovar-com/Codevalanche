//! Security audit 7 Nov 2026: Windows gives `.env`, `.git`, `.ssh` … an 8.3
//! alias (`ENV~1`, `GIT~1`, `SSH~1`) that opens the very same entry. The
//! protected-path rules compare spellings only, so `GIT~1/config` or `ENV~1`
//! slipped past "`.git/` and `.env*` are protected from agent access".
use codevalanche_projects::files::tree::readable;

#[test]
fn an_8_3_alias_is_never_a_readable_workspace_path() {
    for alias in ["ENV~1", "GIT~1/config", "GIT~1/hooks/pre-commit", "src/SSH~1/id_rsa", "CREDEN~1.JSO", "AB12~10.TXT", "git~1\\HEAD"] {
        assert!(readable(alias).is_err(), "{alias} passed as a plain project path");
    }
    for plain in ["src/main.rs", "notes~draft.md", "backup.txt~", "~$report.docx", "v1~beta/readme.md", "verylongname~1.txt"] {
        assert!(readable(plain).is_ok(), "{plain} was refused");
    }
}

/// The alias is real on this machine's volume: it opens the protected file.
#[cfg(windows)]
#[test]
fn the_alias_really_opens_the_protected_file_on_windows() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join(".env"), "SECRET=1").unwrap();
    match std::fs::read_to_string(root.path().join("ENV~1")) {
        Ok(text) => assert_eq!(text, "SECRET=1"),
        Err(_) => eprintln!("8.3 names are disabled on this volume; the lexical rule still holds"),
    }
}
