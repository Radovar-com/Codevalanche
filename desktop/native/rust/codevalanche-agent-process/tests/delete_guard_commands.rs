//! The delete guard, judged on whole lists of commands. Nothing is run.
//! `refused.txt` deletes outside the project, or a target nobody can know;
//! `runs.txt` is ordinary work: cleanups of the project, and commands that
//! only mention a delete. The `_windows` lists hold what has Windows's own
//! form, or what the guard only follows there (a folder the command makes).
use codevalanche_agent_process::delete_scope::{refuses_delete_outside, ProjectFolders};
use std::path::Path;

/// The commands of `list` the guard decides otherwise than `refused`.
fn decided_otherwise(list: &str, refused: bool) -> Vec<String> {
    let root = tempfile::tempdir().unwrap();
    let top = root.path().canonicalize().unwrap();
    // Without Windows's verbatim prefix, as the app hands it over.
    let top = top.to_str().unwrap().trim_start_matches(r"\\?\").to_owned();
    let (project, other) = (Path::new(&top).join("proj"), Path::new(&top).join("other"));
    for folder in ["dist", "build", "sub", "src", "tests", "packages/web/dist", "packages/api/dist"] {
        std::fs::create_dir_all(project.join(folder)).unwrap();
    }
    std::fs::create_dir_all(other.join("dist")).unwrap();
    for file in ["a.txt", "b.txt", "x.log", "sub/old.txt", "src/a.ts", "../x.txt", "../other/file.txt"] {
        std::fs::write(project.join(file), "x").unwrap();
    }
    // A drive the project is not on.
    let drive = if top.to_ascii_uppercase().starts_with("D:") { "E:" } else { "D:" };
    let commands = list.replace("\r\n", "\n").replace("@D@", drive).replace("@P@", project.to_str().unwrap()).replace("@O@", other.to_str().unwrap());
    commands.trim_end().split("\n%%\n").filter(|command| {
        // A folder added to the project changes nothing for the others.
        let added = ProjectFolders::new(&project, [Path::new(&top).join("added")]);
        [refuses_delete_outside(command, &project, &project), added.refuses_delete(command, &project)] != [refused; 2]
    }).map(str::to_owned).collect()
}

#[test]
fn ordinary_work_and_cleanups_of_the_project_run() {
    assert_eq!(decided_otherwise(include_str!("delete_guard/runs.txt"), false), Vec::<String>::new());
}

#[test]
fn a_delete_that_leaves_the_project_or_is_not_known_is_refused() {
    assert_eq!(decided_otherwise(include_str!("delete_guard/refused.txt"), true), Vec::<String>::new());
}

/// `rm *.log` is judged by each file it matches: one that leads outside the
/// project, or a folder that does, stops the whole command.
#[test]
fn a_pattern_is_judged_by_each_file_it_matches() {
    let root = tempfile::tempdir().unwrap();
    let top = root.path().canonicalize().unwrap();
    let top = Path::new(top.to_str().unwrap().trim_start_matches(r"\\?\"));
    let project = top.join("proj");
    for folder in ["proj/packages/web/dist", "proj/dist", "other/dist"] {
        std::fs::create_dir_all(top.join(folder)).unwrap();
    }
    std::fs::write(project.join("a.log"), "x").unwrap();
    let commands = ["rm -f *.log", "rm -rf packages/*/dist", "rm -rf dist/*", "rm -rf packages/*"];
    for command in commands {
        assert!(!refuses_delete_outside(command, &project, &project), "{command}");
    }
    let link = |at: &str| {
        let (from, to) = (project.join(at), top.join("other"));
        #[cfg(unix)]
        std::os::unix::fs::symlink(to, from).unwrap();
        #[cfg(windows)]
        assert!(std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(from.to_str().unwrap().replace('/', "\\")).arg(to).output().unwrap().status.success());
    };
    for (at, command) in ["z.log", "packages/api", "dist/z", "packages/api2"].into_iter().zip(commands) {
        link(at);
        assert!(refuses_delete_outside(command, &project, &project), "{at}: {command}");
    }
    for command in ["rm packages/api/*.txt", "cd packages/api && rm *.txt", "cd packages && rm -rf a*/dist"] {
        assert!(refuses_delete_outside(command, &project, &project), "{command}");
    }
    assert!(!refuses_delete_outside("rm -rf a*.log packages/w*/dist", &project, &project), "the link is not matched");
}

/// A folder the person added has the limits of the project: what is in it may
/// be deleted, the folder itself and its neighbours may not.
#[test]
fn a_folder_added_to_the_project_has_the_same_limits() {
    let root = tempfile::tempdir().unwrap();
    let top = root.path().canonicalize().unwrap();
    let top = Path::new(top.to_str().unwrap().trim_start_matches(r"\\?\"));
    let (project, added) = (top.join("proj"), top.join("shared lib"));
    for folder in ["proj/dist", "proj/sub", "shared lib/dist", "shared lib/packages/web/dist", "other/dist"] {
        std::fs::create_dir_all(top.join(folder)).unwrap();
    }
    std::fs::write(added.join("a.log"), "x").unwrap();
    let with = ProjectFolders::new(&project, [added.clone()]);
    let whole = added.to_str().unwrap();
    for command in [
        "rm -r '../shared lib/dist'".to_owned(),
        format!("rm -rf \"{whole}/dist\""),
        "cd '../shared lib' && rm -r dist".into(),
        "cd '../shared lib' && for d in packages/*/; do rm -rf \"$d/dist\"; done".into(),
        "cd '../shared lib' && find . -name '*.log' -delete".into(),
        "cd '../shared lib' && rm *.log && cd ../proj && rm -r dist".into(),
        "if true; then rm -r '../shared lib/dist' dist; fi".into(),
    ] {
        assert!(refuses_delete_outside(&command, &project, &project), "not added: {command}");
        assert!(!with.refuses_delete(&command, &project), "added: {command}");
    }
    assert!(!with.refuses_delete("rm -r dist", &added), "started in the added folder");
    for command in [
        "rm -r '../shared lib'", "cd '../shared lib' && rm -rf .", "cd '../shared lib' && rm -rf *", "cd '../shared lib' && rm -r ../other",
        "rm -r '../shared lib/../other'", "rm -r ../other/dist", "rm -r ../shared", "cd '../shared lib'; if true; then rm -r ../proj; fi", "rm -r .", "rm -r ..",
    ] {
        assert!(with.refuses_delete(command, &project), "{command}");
    }
    // The folder that has the project in it: its other folders may be cleaned,
    // the project and the folders above it never go.
    let above = ProjectFolders::new(&project, [top.to_path_buf()]);
    assert!(!above.refuses_delete("rm -r ../other/dist", &project) && !above.refuses_delete("rm -r dist", &project));
    for command in ["rm -r ../proj", "rm -r ..", "rm -r ../*", "cd .. && rm -rf proj", "cd .. && find . -delete"] {
        assert!(above.refuses_delete(command, &project), "{command}");
    }
    // One inside the project takes nothing away from it.
    let inside = ProjectFolders::new(&project, [project.join("sub")]);
    assert!(!inside.refuses_delete("rm -r sub", &project) && !inside.refuses_delete("find . -name '*.log' -delete", &project));
    // One that is not known adds nothing.
    assert!(ProjectFolders::new(&project, ["../other".into()]).refuses_delete("rm -r ../other/dist", &project));
}

/// Outside Windows PowerShell has no `rm` of its own and runs the program, and
/// a folder change in `( )` stays.
#[cfg(not(windows))]
#[test]
fn powershell_outside_windows_deletes_where_its_folder_change_led() {
    let root = tempfile::tempdir().unwrap();
    let project = root.path().canonicalize().unwrap().join("proj");
    std::fs::create_dir_all(project.join("dist")).unwrap();
    std::fs::create_dir_all(project.join("../other/dist")).unwrap();
    let folders = ProjectFolders::new(&project, []);
    let command = "(cd ../other && ls) && rm -rf dist";
    assert!(folders.refuses_powershell_delete(command, &project));
    assert!(!refuses_delete_outside(command, &project, &project), "Bash comes back to the project");
    for command in ["rm -rf dist", "(cd dist && ls); rm -rf dist"] {
        assert!(!folders.refuses_powershell_delete(command, &project), "{command}");
    }
    assert!(folders.refuses_powershell_delete("rm -rf ../other", &project));
}

#[cfg(windows)]
#[test]
fn windows_forms_are_decided_the_same_way() {
    assert_eq!(decided_otherwise(include_str!("delete_guard/runs_windows.txt"), false), Vec::<String>::new());
    assert_eq!(decided_otherwise(include_str!("delete_guard/refused_windows.txt"), true), Vec::<String>::new());
}
