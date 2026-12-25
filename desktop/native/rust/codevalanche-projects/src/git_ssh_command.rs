//! A plain `ssh` command, read from `core.sshCommand`.
//!
//! Git hands that setting to a shell, and a project's own settings can name
//! it. This reads only a command nobody can mistake for anything else and
//! returns its parts, so the caller builds a new command and never runs the
//! original text. Everything else is `None`; when in doubt, `None`.
//!
//! Accepted: `ssh`, or the full path of an ssh the caller already trusts;
//! then, each at most once, `-i <key>`, `-p <port>` and
//! `-o IdentitiesOnly=yes|no`, each value as its own word.
//!
//! A path with a space needs a quote or a backslash, and both are refused, so
//! no such path is ever accepted, `C:/Program Files/Git/usr/bin/ssh.exe`
//! included. Backslashes are refused because the shell removes them: the path
//! Git would use is not the path that is written.
//!
//! No disk and no environment: a drive letter mapped to a share, or a link
//! into the project, looks like any other path here. The caller checks those.
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct PlainSsh {
    /// The caller's own trusted path, or `None` for the bare name `ssh`. The
    /// caller must find that one itself, never through the project's folder.
    pub program: Option<PathBuf>,
    /// As written: a full path with `/`, or one that starts with `~/`, which
    /// stands for the person's home folder and is the caller's to replace.
    pub key: Option<String>,
    pub port: Option<u16>,
    pub identities_only: Option<bool>,
}

/// `command` in parts, or `None`. `trusted` holds the full paths of the ssh
/// programs of Windows and of the installed Git.
pub(super) fn plain(command: &str, project: &Path, trusted: &[PathBuf]) -> Option<PlainSsh> {
    parse(command, project, trusted, cfg!(windows))
}

fn parse(command: &str, project: &Path, trusted: &[PathBuf], windows: bool) -> Option<PlainSsh> {
    // A list of what is allowed, so a character nobody thought of is refused:
    // quotes, `\`, `$`, backticks, `%`, wildcards, `;|&<>()#`, tabs and lines.
    if !command
        .chars()
        .all(|c| c.is_alphanumeric() || " /:._-~=+@,".contains(c))
    {
        return None;
    }
    let mut words = command.split(' ').filter(|word| !word.is_empty());
    let mut found = PlainSsh {
        program: match words.next()? {
            "ssh" => None,
            path => Some(trusted_program(path, project, trusted, windows)?),
        },
        key: None,
        port: None,
        identities_only: None,
    };
    while let Some(option) = words.next() {
        let value = words.next()?;
        match option {
            "-i" if found.key.is_none() && key_path(value, project, windows) => {
                found.key = Some(value.into())
            }
            "-p" if found.port.is_none() => found.port = Some(port(value)?),
            "-o" if found.identities_only.is_none() => {
                found.identities_only = Some(match value {
                    "IdentitiesOnly=yes" => true,
                    "IdentitiesOnly=no" => false,
                    _ => return None,
                })
            }
            _ => return None,
        }
    }
    Some(found)
}

fn trusted_program(
    path: &str,
    project: &Path,
    trusted: &[PathBuf],
    windows: bool,
) -> Option<PathBuf> {
    if !absolute(path, windows) || inside(path, project, windows) {
        return None;
    }
    let wanted = comparable(path, windows);
    trusted
        .iter()
        .find(|known| comparable(&known.to_string_lossy(), windows) == wanted)
        .cloned()
}

fn key_path(value: &str, project: &Path, windows: bool) -> bool {
    match value.strip_prefix("~/") {
        Some(rest) => names(rest),
        None => absolute(value, windows) && !inside(value, project, windows),
    }
}

/// Whether the written path is the project's folder or under it.
fn inside(path: &str, project: &Path, windows: bool) -> bool {
    let project = comparable(&project.to_string_lossy(), windows);
    comparable(path, windows)
        .strip_prefix(project.trim_end_matches('/'))
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// One spelling for comparing: `/` between names, no `\\?\` in front, and on
/// Windows no letter case.
fn comparable(path: &str, windows: bool) -> String {
    if !windows {
        return path.to_owned();
    }
    let path = path.replace('\\', "/").to_lowercase();
    match path.strip_prefix("//?/") {
        Some(rest) if !rest.starts_with("unc/") => rest.to_owned(),
        _ => path,
    }
}

/// `C:/a/b` on Windows, `/a/b` elsewhere. `/c/a/b` is refused on Windows:
/// Git's ssh and the one of Windows read it differently.
fn absolute(path: &str, windows: bool) -> bool {
    if !windows {
        return path.strip_prefix('/').is_some_and(names);
    }
    let mut letters = path.chars();
    letters.next().is_some_and(|c| c.is_ascii_alphabetic())
        && letters.as_str().strip_prefix(":/").is_some_and(names)
}

/// Every name is written out: none empty (`//host`), `.` or `..`, none ending
/// in the dot Windows drops, no second `:` and no `~` (`~name`, short names).
fn names(rest: &str) -> bool {
    rest.split('/')
        .all(|name| !name.is_empty() && !name.ends_with('.') && !name.contains([':', '~']))
}

fn port(value: &str) -> Option<u16> {
    let plain = value.bytes().all(|b| b.is_ascii_digit()) && !value.starts_with('0');
    value.parse().ok().filter(|_| plain)
}

#[cfg(test)]
mod tests {
    use super::*;

    const WINDOWS_SSH: &str = "C:/Windows/System32/OpenSSH/ssh.exe";

    fn on_windows(command: &str) -> Option<PlainSsh> {
        // As `canonicalize` gives them, and one Git installed without a space.
        let trusted = [
            r"\\?\C:\Windows\System32\OpenSSH\ssh.exe",
            r"C:\Program Files\Git\usr\bin\ssh.exe",
            r"D:\Git\usr\bin\ssh.exe",
            r"C:\work\project\tools\ssh.exe",
            r"\\?\UNC\host\share\ssh.exe",
        ]
        .map(PathBuf::from);
        parse(command, Path::new(r"\\?\C:\work\project"), &trusted, true)
    }

    fn elsewhere(command: &str) -> Option<PlainSsh> {
        parse(
            command,
            Path::new("/home/me/project"),
            &["/usr/bin/ssh".into()],
            false,
        )
    }

    fn parts(
        program: Option<&str>,
        key: Option<&str>,
        port: Option<u16>,
        only: Option<bool>,
    ) -> Option<PlainSsh> {
        Some(PlainSsh {
            program: program.map(PathBuf::from),
            key: key.map(str::to_owned),
            port,
            identities_only: only,
        })
    }

    #[test]
    fn a_plain_command_is_returned_in_parts() {
        let windows = r"\\?\C:\Windows\System32\OpenSSH\ssh.exe";
        for (command, expected) in [
            ("ssh", parts(None, None, None, None)),
            ("  ssh   -p   22  ", parts(None, None, Some(22), None)),
            ("ssh -p 1", parts(None, None, Some(1), None)),
            ("ssh -p 65535", parts(None, None, Some(65535), None)),
            (
                "ssh -i C:/Users/me/.ssh/id_ed25519",
                parts(None, Some("C:/Users/me/.ssh/id_ed25519"), None, None),
            ),
            (
                "ssh -i ~/.ssh/work",
                parts(None, Some("~/.ssh/work"), None, None),
            ),
            (
                "ssh -i C:/Users/Zoë/.ssh/id",
                parts(None, Some("C:/Users/Zoë/.ssh/id"), None, None),
            ),
            // Beside the project, not in it.
            (
                "ssh -i C:/work/project-keys/id",
                parts(None, Some("C:/work/project-keys/id"), None, None),
            ),
            (
                "ssh -o IdentitiesOnly=yes",
                parts(None, None, None, Some(true)),
            ),
            (
                "ssh -o IdentitiesOnly=no",
                parts(None, None, None, Some(false)),
            ),
            (
                "ssh -o IdentitiesOnly=yes -p 2222 -i D:/keys/id",
                parts(None, Some("D:/keys/id"), Some(2222), Some(true)),
            ),
            // The caller's own path comes back, whatever letter case was written.
            (WINDOWS_SSH, parts(Some(windows), None, None, None)),
            (
                "c:/windows/SYSTEM32/openssh/SSH.EXE -p 22",
                parts(Some(windows), None, Some(22), None),
            ),
            (
                "D:/Git/usr/bin/ssh.exe",
                parts(Some(r"D:\Git\usr\bin\ssh.exe"), None, None, None),
            ),
        ] {
            assert_eq!(on_windows(command), expected, "{command:?}");
        }
        assert_eq!(
            elsewhere("/usr/bin/ssh -i /home/me/.ssh/id"),
            parts(Some("/usr/bin/ssh"), Some("/home/me/.ssh/id"), None, None)
        );
    }

    #[test]
    fn any_other_program_is_refused() {
        for command in [
            "",
            " ",
            "SSH",
            "Ssh",
            "ssh.exe",
            "./ssh",
            "../ssh",
            "tools/ssh",
            "sh",
            "plink",
            "putty",
            "env ssh",
            "exec ssh",
            "GIT_TRACE=1 ssh",
            "C:ssh.exe",
            "C:/Windows/System32/OpenSSH/../OpenSSH/ssh.exe",
            "C:/Windows/System32/OpenSSH//ssh.exe",
            "C:/Windows/System32/OpenSSH/ssh.exe.",
            "C:/Windows/System32/OpenSSH/ssh",
            "C:/Windows/System32/OpenSSH/ssh.exe:other",
            "/c/Windows/System32/OpenSSH/ssh.exe",
            "E:/elsewhere/ssh.exe",
            "//host/share/ssh.exe",
            // Inside the project, even when the caller lists it as trusted.
            "C:/work/project/tools/ssh.exe",
            "c:/WORK/Project/tools/ssh.exe",
            // A space cannot be written without a quote or a backslash.
            "C:/Program Files/Git/usr/bin/ssh.exe",
            r#""C:/Program Files/Git/usr/bin/ssh.exe""#,
            "'C:/Program Files/Git/usr/bin/ssh.exe'",
            r"C:/Program\ Files/Git/usr/bin/ssh.exe",
            "C:/PROGRA~1/Git/usr/bin/ssh.exe",
            r"C:\Windows\System32\OpenSSH\ssh.exe",
        ] {
            assert_eq!(on_windows(command), None, "{command:?}");
        }
        for command in [
            "/USR/BIN/SSH",
            "/tmp/ssh",
            "/home/me/project/ssh",
            "usr/bin/ssh",
            WINDOWS_SSH,
        ] {
            assert_eq!(elsewhere(command), None, "{command:?}");
        }
    }

    #[test]
    fn any_other_option_or_spelling_is_refused() {
        for rest in [
            "-o ProxyCommand=other",
            "-o ProxyCommand other",
            "-oProxyCommand=other",
            "-o proxycommand=other",
            "-o LocalCommand=other",
            "-o PermitLocalCommand=yes",
            "-o KnownHostsCommand=other",
            "-o Include=C:/x/config",
            "-o StrictHostKeyChecking=no",
            "-o IdentityFile=C:/x/id",
            "-o PKCS11Provider=C:/x/a.dll",
            "-o identitiesonly=yes",
            "-o IdentitiesOnly=YES",
            "-o IdentitiesOnly=true",
            "-o IdentitiesOnly",
            "-o IdentitiesOnly yes",
            "-o IdentitiesOnly=yes,ProxyCommand=other",
            "-oIdentitiesOnly=yes",
            "-F C:/x/config",
            "-E C:/x/log",
            "-I C:/x/a.dll",
            "-J host",
            "-S C:/x/socket",
            "-W host:22",
            "-A",
            "-v",
            "-4",
            "-T",
            "-n",
            "-P 22",
            "-p",
            "-i",
            "-o",
            "-p22",
            "-p=22",
            "-iC:/x/id",
            "-I",
            "--",
            "-- host",
            "host",
            "-p 22 host",
            "-p 0",
            "-p 022",
            "-p +22",
            "-p -22",
            "-p 65536",
            "-p 22a",
            "-p ssh",
            "-p \u{662}\u{662}",
            // Said twice: which one counts is ssh's business.
            "-p 22 -p 23",
            "-i C:/x/a -i C:/x/b",
            "-o IdentitiesOnly=yes -o IdentitiesOnly=no",
        ] {
            assert_eq!(on_windows(&format!("ssh {rest}")), None, "{rest:?}");
        }
    }

    #[test]
    fn a_key_on_a_share_in_the_project_or_without_a_full_path_is_refused() {
        for key in [
            "//host/share/id",
            "//?/UNC/host/share/id",
            "//./pipe/id",
            r"\\host\share\id",
            r"\\?\UNC\host\share\id",
            r"\\?\C:\x\id",
            r"C:\x\id",
            "C://host/id",
            "C:/x//id",
            "/x/id",
            "/c/x/id",
            "id",
            "keys/id",
            "./id",
            "../id",
            "-id",
            "C:id",
            "C:",
            "C:/",
            "C:/x/",
            "C:/x/../id",
            "C:/x/./id",
            "C:/x/id.",
            "C:/x/id:stream",
            "~",
            "~/",
            "~//host/id",
            "~/../id",
            "~other/.ssh/id",
            "~\\id",
            "C:/x/~/id",
            "1:/x/id",
            "CC:/x/id",
            "C:/work/project/id",
            "c:/WORK/PROJECT/keys/id",
            "C:/work/project",
            // Two words, so a second option that does not exist.
            "C:/Users/First Last/.ssh/id",
            "\"C:/Users/First Last/.ssh/id\"",
        ] {
            assert_eq!(on_windows(&format!("ssh -i {key}")), None, "{key:?}");
        }
        for key in [
            "//host/share/id",
            "C:/x/id",
            "/x/../id",
            "/x//id",
            "x/id",
            "/home/me/project/id",
        ] {
            assert_eq!(elsewhere(&format!("ssh -i {key}")), None, "{key:?}");
        }
    }

    #[test]
    fn no_character_a_shell_reads_is_accepted_anywhere() {
        let read_by_a_shell =
            "\"'`$\\;|&<>(){}[]*?!#%^\t\r\n\0\u{7}\u{1b}\u{7f}\u{85}\u{a0}\u{2028}\u{202e}\u{200b}";
        for c in read_by_a_shell.chars() {
            for command in [
                format!("{c}ssh"),
                format!("ssh{c}"),
                format!("ssh {c}"),
                format!("ssh -p 22{c}"),
                format!("ssh -p 22 {c} other"),
                format!("ssh -i C:/x/i{c}d"),
                format!("ssh -i ~/{c}id"),
                format!("ssh -o IdentitiesOnly=yes{c}"),
            ] {
                assert_eq!(on_windows(&command), None, "{command:?}");
            }
        }
    }
}
