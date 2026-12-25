#![cfg(feature = "accounts")]

use codevalanche_local_ai::executable::NativeExecutable;
use std::fs;

#[test]
fn the_lease_outlives_command_preparation_without_starting_a_process() -> std::io::Result<()> {
    let dir = tempfile::tempdir()?;
    let image = dir.path().join("fixture.exe");
    fs::write(&image, b"fixture")?;
    let held = NativeExecutable::leased(image.clone())?;
    let command = held.base_command();
    assert_eq!(command.get_program(), image.as_os_str());
    assert_eq!(command.get_args().count(), 0);
    assert_eq!(command.get_envs().count(), 0);
    #[cfg(windows)]
    assert!(fs::OpenOptions::new().write(true).open(&image).is_err());
    drop(held);
    fs::OpenOptions::new().write(true).open(&image)?;
    Ok(())
}

#[test]
fn discovery_rejects_an_unqualified_script_even_when_it_exists() -> std::io::Result<()> {
    let dir = tempfile::tempdir()?;
    for name in ["fixture.ps1", "fixture.BAT", "fixture.js", "fixture.cmd"] {
        let path = dir.path().join(name);
        fs::write(&path, b"fixture")?;
        assert!(NativeExecutable::from_discovery(path).is_none());
    }
    Ok(())
}

#[test]
fn command_in_keeps_the_selected_program_environment_and_working_directory() -> std::io::Result<()> {
    use codevalanche_local_ai::executable::command_in;
    use std::ffi::OsStr;

    let dir = tempfile::tempdir()?;
    let image = dir.path().join("fixture.exe");
    fs::write(&image, b"fixture")?;
    let held = NativeExecutable::leased(image.clone())?;
    let other = dir.path().join("other.exe");
    for (selected, lease) in [(&image, Some(&held)), (&other, Some(&held)), (&other, None)] {
        let command = command_in(
            selected,
            lease,
            &["version", "two words"],
            [("P4_FIXTURE".to_owned(), "selected".to_owned())].into(),
            dir.path(),
        );
        assert_eq!(command.get_program(), selected.as_os_str());
        assert_eq!(command.get_current_dir(), Some(dir.path()));
        assert!(command.get_args().eq([OsStr::new("version"), OsStr::new("two words")]));
        assert!(command.get_envs().eq([(OsStr::new("P4_FIXTURE"), Some(OsStr::new("selected")))]));
    }
    Ok(())
}
