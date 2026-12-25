//! The complete read-only shell detector. The caller supplies only the original
//! detector's environment inputs; no process environment is inherited here.
use codevalanche_process_supervisor::WINDOWS_COMMAND_PROMPT_FILE_NAME;
use crate::studio_app_ui_state::js_json::{self, JsValue as J};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

type Units = Vec<u16>;
type Environment = [(String, Units)];

pub fn read(platform: &str, cwd: &Path, environment: &Environment) -> Value {
    let mut shells = Vec::new();
    let order: &[(&str, &str)] = match platform {
        "win32" => &[
            ("powershell", "PowerShell"),
            ("cmd", "Command Prompt"),
            ("git-bash", "Git Bash"),
        ],
        "darwin" => &[("zsh", "Zsh"), ("bash", "Bash")],
        // The login shell first: "Auto" opens the first one listed.
        "linux" if exact_env(environment, "SHELL").ends_with(&[47, 122, 115, 104]) => {
            &[("zsh", "Zsh"), ("bash", "Bash")]
        }
        "linux" => &[("bash", "Bash"), ("zsh", "Zsh")],
        _ => &[],
    };
    for &(shell, label) in order {
        let executable = if matches!(platform, "darwin" | "linux") {
            posix_candidates(shell, environment)
                .into_iter()
                .find(|candidate| exists(cwd, candidate))
        } else {
            windows_shell(shell, environment, cwd)
        };
        if let Some(executable) = executable {
            shells.push(object(vec![
                ("shell", string(shell)),
                ("label", string(label)),
                ("executablePath", J::String(executable)),
            ]));
        }
    }
    let body = object(vec![
        ("ok", J::Bool(true)),
        ("platform", string(platform)),
        ("shells", J::Array(shells)),
    ]);
    json!({"status": 200, "noStore": true, "bodyJson": js_json::stringify(&body, false)})
}

fn string(value: &str) -> J {
    J::String(value.encode_utf16().collect())
}
fn object(entries: Vec<(&str, J)>) -> J {
    J::Object(
        entries
            .into_iter()
            .map(|(key, value)| (key.encode_utf16().collect(), value))
            .collect(),
    )
}
fn whitespace(value: u16) -> bool {
    matches!(value, 0x9..=0xd | 0x20 | 0xa0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
}
fn trim(value: &[u16]) -> &[u16] {
    let start = value
        .iter()
        .position(|unit| !whitespace(*unit))
        .unwrap_or(value.len());
    let end = value
        .iter()
        .rposition(|unit| !whitespace(*unit))
        .map_or(start, |index| index + 1);
    &value[start..end]
}
#[cfg(test)]
fn js_trim(value: &str) -> String {
    String::from_utf16_lossy(trim(&value.encode_utf16().collect::<Vec<_>>()))
}
fn env<'a>(environment: &'a Environment, name: &str) -> &'a [u16] {
    environment
        .iter()
        .find(|(key, value)| key.eq_ignore_ascii_case(name) && !trim(value).is_empty())
        .map_or(&[], |(_, value)| value)
}
fn exact_env<'a>(environment: &'a Environment, name: &str) -> &'a [u16] {
    environment
        .iter()
        .find(|(key, _)| key == name)
        .map_or(&[], |(_, value)| value)
}
fn path_env(environment: &Environment, name: &str) -> Units {
    let mut value = trim(env(environment, name));
    while value.first() == Some(&34) {
        value = &value[1..];
    }
    while value.last() == Some(&34) {
        value = &value[..value.len() - 1];
    }
    value.to_vec()
}
fn one_quote(value: &[u16]) -> &[u16] {
    let mut value = trim(value);
    if value.first() == Some(&34) {
        value = &value[1..];
    }
    if value.last() == Some(&34) {
        value = &value[..value.len() - 1];
    }
    value
}
fn add(base: &[u16], rest: &[&str], windows: bool) -> Units {
    let encoded: Vec<Units> = rest
        .iter()
        .map(|value| value.encode_utf16().collect())
        .collect();
    let mut pieces = vec![base];
    pieces.extend(encoded.iter().map(Vec::as_slice));
    join_units(&pieces, windows)
}
fn system_root(environment: &Environment) -> Units {
    let root = path_env(environment, "SYSTEMROOT");
    if root.is_empty() {
        path_env(environment, "WINDIR")
    } else {
        root
    }
}
fn windows_shell(shell: &str, environment: &Environment, cwd: &Path) -> Option<Units> {
    let root = system_root(environment);
    let programs = path_env(environment, "PROGRAMFILES");
    let programs32 = path_env(environment, "PROGRAMFILES(X86)");
    let local = path_env(environment, "LOCALAPPDATA");
    let candidate = |base: &[u16], rest: &[&str]| {
        if base.is_empty() {
            vec![]
        } else {
            add(base, rest, cfg!(windows))
        }
    };
    let candidates = match shell {
        "powershell" => vec![
            candidate(
                &root,
                &["System32", "WindowsPowerShell", "v1.0", "powershell.exe"],
            ),
            candidate(&programs, &["PowerShell", "7", "pwsh.exe"]),
        ],
        "cmd" => vec![
            path_env(environment, "COMSPEC"),
            candidate(&root, &["System32", WINDOWS_COMMAND_PROMPT_FILE_NAME]),
        ],
        _ => vec![
            candidate(&programs, &["Git", "bin", "bash.exe"]),
            candidate(&programs32, &["Git", "bin", "bash.exe"]),
            candidate(&local, &["Programs", "Git", "bin", "bash.exe"]),
        ],
    };
    let system32 = if root.is_empty() {
        None
    } else {
        Some(lowercase(&add(&root, &["System32"], true)))
    };
    let eligible = |candidate: &[u16]| {
        if candidate.is_empty() {
            return false;
        }
        if shell == "git-bash" {
            let boundary = candidate.iter().rposition(|unit| separator(*unit, true));
            if let Some(boundary) = boundary {
                let filename = lowercase(&candidate[boundary + 1..]);
                let directory = lowercase(&candidate[..boundary]);
                if filename == "bash.exe" && system32.as_deref() == Some(directory.as_str()) {
                    return false;
                }
            }
        }
        exists(cwd, candidate)
    };
    if let Some(found) = candidates.into_iter().find(|candidate| eligible(candidate)) {
        return Some(found);
    }
    let commands: &[&str] = match shell {
        "powershell" => &["powershell", "pwsh"],
        "cmd" => &["cmd"],
        _ => &["bash"],
    };
    let path = env(environment, "PATH");
    if path.is_empty() {
        return None;
    }
    let ext = env(environment, "PATHEXT");
    let default_ext: Units = ".COM;.EXE;.BAT;.CMD".encode_utf16().collect();
    let extensions: Vec<&[u16]> = if ext.is_empty() { &default_ext } else { ext }
        .split(|unit| *unit == 59)
        .map(trim)
        .filter(|entry| !entry.is_empty())
        .collect();
    for command in commands {
        for directory in path.split(|unit| *unit == if cfg!(windows) { 59 } else { 58 }) {
            let directory = one_quote(directory);
            if directory.is_empty() {
                continue;
            }
            for extension in &extensions {
                let mut name: Units = command.encode_utf16().collect();
                name.extend_from_slice(extension);
                let candidate = join_units(&[directory, &name], cfg!(windows));
                if eligible(&candidate) {
                    return Some(candidate);
                }
            }
        }
    }
    None
}
fn lowercase(value: &[u16]) -> String {
    String::from_utf16_lossy(value).to_lowercase()
}
fn posix_candidates(shell: &str, environment: &Environment) -> Vec<Units> {
    let declared = trim(exact_env(environment, "SHELL"));
    let mut candidates = vec![];
    let shell_units: Units = shell.encode_utf16().collect();
    if declared.first() == Some(&47)
        && declared.rsplit(|unit| *unit == 47).next() == Some(shell_units.as_slice())
    {
        candidates.push(declared.to_vec());
    }
    candidates.push(add(&[47, 98, 105, 110], &[shell], false));
    candidates.push(add(
        &"/usr/bin".encode_utf16().collect::<Units>(),
        &[shell],
        false,
    ));
    for directory in exact_env(environment, "PATH").split(|unit| *unit == 58) {
        let directory = one_quote(directory);
        if directory.first() == Some(&47) {
            candidates.push(add(directory, &[shell], false));
        }
    }
    candidates
}
fn exists(cwd: &Path, candidate: &[u16]) -> bool {
    if candidate.contains(&0) {
        return false;
    }
    // Node, the authority, hands fs the UTF-8 form of the JS string, so an isolated
    // surrogate reaches the filesystem as U+FFFD on every platform, Windows too.
    // Probe that same name; the reply still carries the caller's original units.
    let path = PathBuf::from(String::from_utf16_lossy(candidate));
    let path = if path.is_absolute() {
        path
    } else {
        cwd.join(path)
    };
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}
fn separator(unit: u16, windows: bool) -> bool {
    unit == 47 || windows && unit == 92
}
fn reserved(segment: &[u16]) -> bool {
    let Some(colon) = segment.iter().position(|unit| *unit == 58) else {
        return false;
    };
    matches!(
        String::from_utf16_lossy(&segment[..colon])
            .to_uppercase()
            .as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
            | "COM¹"
            | "COM²"
            | "COM³"
            | "LPT¹"
            | "LPT²"
            | "LPT³"
    )
}
#[cfg(test)]
fn join(pieces: &[&str], windows: bool) -> String {
    let values: Vec<Units> = pieces
        .iter()
        .map(|piece| piece.encode_utf16().collect())
        .collect();
    String::from_utf16_lossy(&join_units(
        &values.iter().map(Vec::as_slice).collect::<Vec<_>>(),
        windows,
    ))
}
fn join_units(pieces: &[&[u16]], windows: bool) -> Units {
    let sep = if windows { 92 } else { 47 };
    let mut path = vec![];
    for piece in pieces.iter().filter(|piece| !piece.is_empty()) {
        if !path.is_empty() {
            path.push(sep);
        }
        path.extend_from_slice(piece);
    }
    if path.is_empty() {
        return vec![46];
    }
    if windows {
        let first = pieces.iter().find(|piece| !piece.is_empty()).unwrap();
        let allow_unc = first.len() > 2
            && separator(first[0], true)
            && separator(first[1], true)
            && !separator(first[2], true);
        if !allow_unc {
            let leading = path
                .iter()
                .take_while(|unit| separator(**unit, true))
                .count();
            if leading > 1 {
                path.drain(1..leading);
            }
        }
        // Node join preserves device-name segments before normalization.
        if path.split(|unit| *unit == 92).any(reserved) {
            for unit in &mut path {
                if *unit == 47 {
                    *unit = 92;
                }
            }
            return path;
        }
    }
    let is_sep = |unit: &u16| separator(*unit, windows);
    let mut device = vec![];
    let mut absolute = false;
    let mut start = 0;
    let mut unc = false;
    if windows && path.len() >= 2 && matches!(path[0], 65..=90 | 97..=122) && path[1] == 58 {
        device.extend_from_slice(&path[..2]);
        start = 2;
        if path.get(2).is_some_and(is_sep) {
            absolute = true;
            start = 3;
        }
    } else if is_sep(&path[0]) {
        absolute = true;
        start = 1;
        if windows
            && path.get(1).is_some_and(is_sep)
            && path.get(2).is_some_and(|unit| !is_sep(unit))
        {
            let server_end = path[2..].iter().position(is_sep).map(|offset| offset + 2);
            if let Some(server_end) = server_end {
                let share_start = (server_end..path.len()).find(|index| !is_sep(&path[*index]));
                if let Some(share_start) = share_start {
                    let share_end = path[share_start..]
                        .iter()
                        .position(is_sep)
                        .map_or(path.len(), |offset| offset + share_start);
                    device.extend_from_slice(&[92, 92]);
                    device.extend_from_slice(&path[2..server_end]);
                    if &path[2..server_end] == [46] || &path[2..server_end] == [63] {
                        start = 4;
                    } else {
                        device.push(92);
                        device.extend_from_slice(&path[share_start..share_end]);
                        start = share_end;
                        unc = true;
                    }
                }
            }
        }
    }
    let mut segments: Vec<&[u16]> = vec![];
    for segment in path[start..].split(is_sep) {
        if segment.is_empty() || segment == [46] {
            continue;
        }
        if segment == [46, 46] {
            if segments.last().is_some_and(|last| *last != [46, 46]) {
                segments.pop();
            } else if !absolute {
                segments.push(segment);
            }
        } else {
            segments.push(segment);
        }
    }
    let trailing = path.last().is_some_and(is_sep);
    let no_device = device.is_empty();
    let mut result = device;
    if absolute {
        result.push(sep);
    }
    for (index, segment) in segments.iter().enumerate() {
        if index > 0 {
            result.push(sep);
        }
        result.extend_from_slice(segment);
    }
    if segments.is_empty() && !absolute {
        result.push(46);
    }
    if trailing && !result.ends_with(&[sep]) {
        result.push(sep);
    }
    if unc && !result.ends_with(&[sep]) && segments.is_empty() {
        result.push(sep);
    }
    if windows && !absolute && no_device && path.contains(&58) {
        let becomes_drive =
            result.len() >= 2 && matches!(result[0], 65..=90 | 97..=122) && result[1] == 58;
        let colon_separator = path.iter().enumerate().any(|(index, unit)| {
            *unit == 58 && (index + 1 == path.len() || separator(path[index + 1], true))
        });
        if becomes_drive || colon_separator {
            result.splice(0..0, [46, 92]);
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_path_corpus_matches_node() {
        let cases: Value = serde_json::from_str(include_str!(
            "../../../../../tests/fixtures/astra130/terminal-shell-windows-paths.json"
        ))
        .unwrap();
        for case in cases.as_array().unwrap() {
            let pieces: Vec<&str> = case["pieces"]
                .as_array()
                .unwrap()
                .iter()
                .map(|piece| piece.as_str().unwrap())
                .collect();
            assert_eq!(
                join(&pieces, true),
                case["expected"].as_str().unwrap(),
                "{pieces:?}"
            );
        }
    }

    #[test]
    fn unsupported_platform_never_invents_a_shell() {
        let response = read("freebsd", std::path::Path::new("/"), &[]);
        assert_eq!(response["status"], 200);
        assert_eq!(response["noStore"], true);
        assert_eq!(
            response["bodyJson"],
            "{\"ok\":true,\"platform\":\"freebsd\",\"shells\":[]}"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_lists_its_installed_shells_with_the_login_shell_first() {
        use std::os::unix::fs::PermissionsExt;
        let folder = std::env::temp_dir().join(format!("terminal-shells-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        for name in ["bash", "zsh"] {
            let file = folder.join(name);
            std::fs::write(&file, "").unwrap();
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let path = folder.to_str().unwrap();
        let listed = |shell: &str| {
            let environment = [("PATH", path.to_owned()), ("SHELL", format!("{path}/{shell}"))]
                .map(|(name, value)| (name.to_owned(), value.encode_utf16().collect()));
            let body = read("linux", Path::new("/"), &environment)["bodyJson"].as_str().unwrap().to_owned();
            serde_json::from_str::<Value>(&body).unwrap()["shells"].clone()
        };
        let zsh = listed("zsh");
        assert_eq!((&zsh[0]["shell"], &zsh[1]["shell"]), (&json!("zsh"), &json!("bash")));
        assert_eq!(zsh[0]["executablePath"], format!("{path}/zsh"));
        assert_eq!(listed("bash")[0]["shell"], "bash");
        assert_eq!(listed("fish")[0]["shell"], "bash");
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn node_posix_join_normalizes_before_filesystem_access() {
        assert_eq!(join(&["missing/../bin", "cmd.exe"], false), "bin/cmd.exe");
        assert_eq!(
            join(&["//fixture/", "System32", "cmd.exe"], false),
            "/fixture/System32/cmd.exe"
        );
    }

    #[test]
    fn node_windows_join_keeps_drive_and_unc_roots() {
        assert_eq!(
            join(&["C:", "System32", "cmd.exe"], true),
            "C:\\System32\\cmd.exe"
        );
        assert_eq!(
            join(&["\\\\server\\share", "a", "..", "cmd.exe"], true),
            "\\\\server\\share\\cmd.exe"
        );
        assert_eq!(
            join(&["C:relative", "..", "bin", "cmd.exe"], true),
            "C:bin\\cmd.exe"
        );
    }

    #[test]
    fn javascript_trim_includes_bom_but_not_next_line() {
        assert_eq!(js_trim(" \u{feff}\tpath\u{feff} "), "path");
        assert_eq!(js_trim("\u{85}path\u{85}"), "\u{85}path\u{85}");
    }
}
