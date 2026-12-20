//! Linux: Codex's own `tmp/arg0` alias links do not make its home unusable.
use super::*;

#[test]
fn codex_alias_links_under_tmp_arg0_are_not_a_foreign_link_but_links_elsewhere_still_are() {
    let base = std::env::temp_dir().join(format!("cv-arg0-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    let root = base.join("app");
    let home = root.join("providers").join("codex-subscription");
    let aliases = home.join("tmp").join("arg0").join("codex-arg0AbC123");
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
    // `tmp/arg0` itself must be a real directory, not a link.
    fs::remove_dir_all(home.join("tmp").join("arg0")).unwrap();
    std::os::unix::fs::symlink(&base, home.join("tmp").join("arg0")).unwrap();
    assert_eq!(validate_run_home(&root, &home), Err(WRITE_HOME_UNAVAILABLE));
    assert!(super::super::process::validate_codex_auxiliary_home(&root, &home).is_err());
    let _ = fs::remove_dir_all(&base);
}
