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
fn discovery_refuses_a_program_reached_through_a_link() -> std::io::Result<()> {
    let dir = tempfile::tempdir()?;
    let home = fs::canonicalize(dir.path())?;
    let folder = home.join("real");
    fs::create_dir(&folder)?;
    let image = folder.join("fixture.exe");
    fs::write(&image, b"fixture")?;
    assert!(NativeExecutable::from_discovery(image.clone()).is_some());
    let (file_link, folder_link) = (home.join("link.exe"), home.join("linked"));
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&image, &file_link)?;
        std::os::unix::fs::symlink(&folder, &folder_link)?;
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_file(&image, &file_link)?;
        std::os::windows::fs::symlink_dir(&folder, &folder_link)?;
    }
    for path in [file_link, folder_link.join("fixture.exe")] {
        assert!(path.is_file(), "the link was not staged");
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

#[cfg(windows)]
#[test]
fn a_run_of_the_npm_only_claude_keeps_instructions_of_several_lines() -> std::io::Result<()> {
    let dir = tempfile::tempdir()?;
    let npm = dir.path().canonicalize()?;
    let npm = std::path::PathBuf::from(npm.to_string_lossy().trim_start_matches(r"\\?\"));
    let package = npm.join(r"node_modules\@anthropic-ai\claude-code");
    fs::create_dir_all(&package)?;
    fs::write(
        package.join("package.json"),
        r#"{"name":"@anthropic-ai/claude-code","version":"1.0.0","bin":{"claude":"cli.js"}}"#,
    )?;
    fs::write(package.join("cli.js"), "console.log(process.argv.at(-1))")?;
    let shim = npm.join("claude.cmd");
    fs::write(&shim, "@\"%~dp0\\node.exe\" \"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js\" %*\r\n")?;
    let env = std::env::vars().map(|(key, value)| (key.to_uppercase(), value)).collect();
    let held = NativeExecutable::from_discovery(shim).expect("the npm shim is a Claude");
    let instructions = "first line\nsecond \"line\"";
    let output = held.run_command(&env).arg(instructions).output()?;
    assert_eq!(String::from_utf8_lossy(&output.stdout).trim_end(), instructions);
    Ok(())
}
