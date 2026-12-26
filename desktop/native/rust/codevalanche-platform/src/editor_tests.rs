use super::*;

#[test]
fn a_folder_is_one_plain_argument_whatever_its_name_and_never_a_link() {
    let (program, folder) = if cfg!(windows) {
        (r"C:\Editor\Code.exe", r"C:\demo & calc\--wait %PATH% ș")
    } else {
        ("/usr/bin/code", "/demo; $(calc) \"x\"/--wait ș")
    };
    let environment = ["CODEVALANCHE_PRIVATE", "Electron_Run_As_Node", "PATH"].map(OsString::from);
    let command =
        editor_command(Path::new(program), Path::new(folder), environment.into_iter()).unwrap();
    assert_eq!(command.get_program(), OsStr::new(program));
    assert_eq!(command.get_args().collect::<Vec<_>>(), [OsStr::new(folder)]);
    let mut withheld: Vec<_> = command.get_envs().collect();
    withheld.sort();
    assert_eq!(
        withheld,
        [
            (OsStr::new("CODEVALANCHE_PRIVATE"), None),
            (OsStr::new("Electron_Run_As_Node"), None),
        ]
    );
    assert!(editor_command(Path::new(program), Path::new("--wait"), std::iter::empty()).is_err());
}

#[test]
fn only_the_editors_own_registration_names_a_program_to_start() {
    for program in [
        r"C:\Users\ana ș\AppData\Local\Programs\Microsoft VS Code\Code.exe",
        r"D:\cursor\Cursor.exe",
    ] {
        assert_eq!(
            link_program(&format!(r#""{program}" "--open-url" "--" "%1""#)),
            Some(PathBuf::from(program))
        );
        // As VS Code itself registers it.
        assert_eq!(
            link_program(&format!(r#""{program}" --open-url -- "%1""#)),
            Some(PathBuf::from(program))
        );
    }
    for other in [
        "",
        r#""C:\a\Code.exe" "%1""#,
        r#""C:\a\code.cmd" "--open-url" "--" "%1""#,
        r#""Code.exe" "--open-url" "--" "%1""#,
        r#""\\server\share\Code.exe" "--open-url" "--" "%1""#,
        r#"C:\a\Code.exe "--open-url" "--" "%1""#,
        r#""C:\a\Code.exe --open-url"#,
    ] {
        assert_eq!(link_program(other), None, "{other}");
    }
}

#[test]
fn a_registration_left_by_an_uninstalled_editor_is_not_an_editor() {
    let link = |program: &str| format!(r#""{program}" --open-url -- "%1""#);
    assert!(!names_no_missing_program(&link(r"C:\cv-test-gone\Cursor.exe")));
    assert!(names_no_missing_program(r#""C:\cv-test-gone\open.cmd" "%1""#));
    #[cfg(windows)]
    {
        let here = std::env::current_exe().unwrap();
        assert!(names_no_missing_program(&link(here.to_str().unwrap())));
    }
}

#[cfg(target_os = "linux")]
#[test]
fn on_linux_the_editor_on_path_opens_the_folder_itself() {
    use std::{fs, os::unix::fs::PermissionsExt};
    let root = tempfile::tempdir().unwrap();
    let bin = root.path().join("bin");
    let folder = root.path().join("my; touch hacked");
    let seen = root.path().join("seen");
    fs::create_dir_all(&bin).unwrap();
    fs::create_dir_all(&folder).unwrap();
    let code = bin.join("code");
    let script = format!("#!/bin/sh\nprintf '%s|%s' \"$#\" \"$1\" > '{}'\n", seen.display());
    fs::write(&code, script).unwrap();
    fs::set_permissions(&code, fs::Permissions::from_mode(0o755)).unwrap();

    let program = editor_on_path("vscode", bin.to_str()).unwrap();
    assert_eq!(program, code);
    assert_eq!(editor_on_path("cursor", bin.to_str()), None);
    assert_eq!(editor_on_path("code", bin.to_str()), None);
    let mut command = editor_command(&program, &folder, std::iter::empty()).unwrap();
    assert!(command.status().unwrap().success());
    assert_eq!(
        fs::read_to_string(&seen).unwrap(),
        format!("1|{}", folder.display())
    );
}
