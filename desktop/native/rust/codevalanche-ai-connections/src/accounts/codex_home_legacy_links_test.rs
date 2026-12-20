//! A home the Node app shared the sandbox state into (a `.sandbox-secrets`
//! junction to the person's `~/.codex`) must stay usable for runs, and the
//! person's own folder must survive the migration.
use super::*;
use codevalanche_process_supervisor::windows_process::{output_hidden, windows_command_prompt};

fn junction(link: &Path, target: &Path) {
    let mut command = windows_command_prompt().unwrap();
    command.args(["/D", "/C", "mklink", "/J"]).arg(link).arg(target);
    let made = output_hidden(&mut command).unwrap();
    assert!(made.status.success(), "{made:?}");
}

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("cv-legacy-links-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    fs::canonicalize(&dir).map(|p| PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\"))).unwrap()
}

#[test]
fn a_home_with_the_old_shared_sandbox_junction_is_usable_and_the_persons_folder_survives() {
    let base = scratch("ok");
    let person = base.join("person").join(".sandbox-secrets");
    fs::create_dir_all(&person).unwrap();
    fs::write(person.join("sandbox_users.json"), "{}").unwrap();
    let root = base.join("app");
    let home = root.join("providers").join("codex-subscription");
    fs::create_dir_all(home.join(".sandbox")).unwrap();
    fs::write(home.join("auth.json"), "{}").unwrap();
    junction(&home.join(".sandbox-secrets"), &person);

    assert_eq!(validate_run_home(&root, &home), Ok(()));
    assert!(fs::symlink_metadata(home.join(".sandbox-secrets")).is_err(), "the old junction is retired");
    assert!(home.join(".sandbox").is_dir(), "a real folder is left alone");
    assert_eq!(fs::read_to_string(person.join("sandbox_users.json")).unwrap(), "{}", "the person's folder is untouched");
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn any_other_link_inside_a_run_home_is_still_refused() {
    let base = scratch("other");
    let outside = base.join("outside");
    fs::create_dir_all(&outside).unwrap();
    let root = base.join("app");
    let home = root.join("providers").join("codex-subscription");
    fs::create_dir_all(&home).unwrap();
    junction(&home.join("sessions"), &outside);

    assert_eq!(validate_run_home(&root, &home), Err(WRITE_HOME_UNAVAILABLE));
    assert!(fs::symlink_metadata(home.join("sessions")).is_ok(), "an unknown link is never removed");
    let _ = fs::remove_dir(home.join("sessions"));
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn a_junction_in_a_home_outside_the_app_is_never_touched() {
    let base = scratch("foreign");
    let person = base.join("person-secrets");
    fs::create_dir_all(&person).unwrap();
    let root = base.join("app");
    fs::create_dir_all(&root).unwrap();
    let foreign = base.join("elsewhere");
    fs::create_dir_all(&foreign).unwrap();
    junction(&foreign.join(".sandbox-secrets"), &person);

    retire_legacy_sandbox_links(&root, &foreign);
    assert!(fs::symlink_metadata(foreign.join(".sandbox-secrets")).is_ok());
    let _ = fs::remove_dir(foreign.join(".sandbox-secrets"));
    let _ = fs::remove_dir_all(&base);
}
