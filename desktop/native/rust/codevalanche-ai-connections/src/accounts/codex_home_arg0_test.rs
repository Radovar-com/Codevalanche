//! Unix: Codex's own alias links under `tmp/arg0` or, since 0.179.0, `tmp/arg0-<system>` do not make its home unusable.
use super::*;

#[test]
fn codex_alias_links_under_tmp_arg0_are_not_a_foreign_link_but_links_elsewhere_still_are() {
    alias_links_are_scratch("arg0");
    alias_links_are_scratch(&format!("arg0-{}", std::env::consts::OS));
}

fn alias_links_are_scratch(folder: &str) {
    let base = std::env::temp_dir().join(format!("cv-{folder}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    let root = base.join("app");
    let home = root.join("providers").join("codex-subscription");
    let aliases = home.join("tmp").join(folder).join("codex-arg0AbC123");
    fs::create_dir_all(&aliases).unwrap();
    let codex = base.join("codex");
    fs::write(&codex, b"fixture").unwrap();
    for name in ["apply_patch", "applypatch", "codex-linux-sandbox"] {
        std::os::unix::fs::symlink(&codex, aliases.join(name)).unwrap();
    }
    fs::write(aliases.join(".lock"), b"").unwrap();
    assert_eq!(validate_run_home(&root, &home), Ok(()));
    assert!(super::super::process::validate_codex_auxiliary_home(&root, &home).is_ok());
    // A link anywhere else in the home is still refused.
    std::os::unix::fs::symlink(&codex, home.join("tmp").join("stray")).unwrap();
    assert_eq!(validate_run_home(&root, &home), Err(WRITE_HOME_UNAVAILABLE));
    assert!(super::super::process::validate_codex_auxiliary_home(&root, &home).is_err());
    fs::remove_file(home.join("tmp").join("stray")).unwrap();
    // The folder itself must be a real directory, not a link.
    fs::remove_dir_all(home.join("tmp").join(folder)).unwrap();
    std::os::unix::fs::symlink(&base, home.join("tmp").join(folder)).unwrap();
    assert_eq!(validate_run_home(&root, &home), Err(WRITE_HOME_UNAVAILABLE));
    assert!(super::super::process::validate_codex_auxiliary_home(&root, &home).is_err());
    let _ = fs::remove_dir_all(&base);
}
