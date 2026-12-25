//! Whether a shell command may change something outside this computer. Read from its text alone,
//! for POSIX shells, PowerShell and cmd. Only a command known to stay here is [`Reach::Local`]:
//! anything not recognised is [`Reach::Unknown`].

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Reach {
    Local,
    Unknown,
    Outward,
}

/// A command inside a command (`bash -c "sh -c ..."`) deeper than this is not read.
const DEPTH: usize = 6;

/// Words that say a program or a script sends something out.
const SENDS: &[&str] = &[
    "push", "publish", "unpublish", "deploy", "release", "upload", "send", "submit", "ship", "scp", "sftp", "rsync", "ssh", "ftp", "sendmail", "mailx",
];

/// Programs that only read or change this computer, whatever their arguments.
const LOCAL: &[&str] = &[
    "[", "[[", "basename", "break", "cat", "cd", "chdir", "chmod", "clear", "cls", "cmp", "comm", "continue", "cp", "cut", "date", "del", "df", "diff",
    "dir", "dirname", "done", "du", "echo", "erase", "esac", "exit", "export", "false", "fi", "file", "fmt", "for", "foreach", "grep", "egrep", "fgrep",
    "head", "hostname", "jq", "kill", "ln", "local", "ls", "md", "md5sum", "mkdir", "mktemp", "move", "mv", "nl", "nproc", "popd", "printenv", "printf",
    "ps", "pushd", "pwd", "rd", "readlink", "realpath", "ren", "return", "rg", "rm", "rmdir", "sed", "seq", "set", "sha256sum", "shift", "sleep", "sort", "stat",
    "tail", "taskkill", "tasklist", "tee", "test", "touch", "tr", "tree", "true", "type", "uname", "uniq", "unset", "wait", "wc", "where", "which", "whoami",
    // PowerShell
    "add-content", "clear-content", "compare-object", "convertfrom-json", "convertto-json", "copy-item", "foreach-object", "format-list", "format-table",
    "get-childitem", "get-command", "get-content", "get-date", "get-item", "get-location", "get-process", "gc", "gci", "join-path", "measure-object",
    "move-item", "new-item", "out-file", "out-null", "out-string", "remove-item", "rename-item", "resolve-path", "select-object", "select-string",
    "set-content", "set-location", "sort-object", "split-path", "start-sleep", "stop-process", "test-path", "where-object", "write-error", "write-host", "write-output",
    // Compilers, tests and checks
    "clippy-driver", "eslint", "gcc", "clang", "javac", "jest", "mypy", "prettier", "pytest", "ruff", "rustc", "rustfmt", "tsc", "vitest",
];

const GIT_LOCAL: &[&str] = &[
    "add", "am", "apply", "blame", "branch", "cat-file", "check-ignore", "checkout", "cherry-pick", "clean", "clone", "commit", "config", "describe", "diff",
    "fetch", "for-each-ref", "format-patch", "grep", "help", "init", "log", "ls-files", "ls-remote", "ls-tree", "merge", "merge-base", "mv", "notes", "pull",
    "rebase", "reflog", "remote", "reset", "restore", "rev-list", "rev-parse", "revert", "rm", "shortlog", "show", "show-ref", "stash", "status", "switch",
    "symbolic-ref", "tag", "version", "worktree",
];

const PACKAGE_LOCAL: &[&str] = &["audit", "build", "ci", "i", "info", "install", "list", "ls", "outdated", "show", "test", "t", "view", "why"];
const SCRIPT_LOCAL: &[&str] = &["build", "check", "format", "lint", "test", "typecheck"];
const CARGO_LOCAL: &[&str] = &["add", "bench", "build", "check", "clean", "clippy", "doc", "fetch", "fmt", "metadata", "test", "tree", "update"];
const READS: &[&str] = &["checkout", "checks", "clone", "diff", "download", "list", "ls", "search", "status", "view", "watch"];

const WRAPPERS: &[&str] = &[
    "!", "bunx", "builtin", "call", "command", "do", "doas", "elif", "else", "env", "eval", "exec", "if", "nice", "nohup", "npx", "setsid", "start",
    "start-process", "stdbuf", "sudo", "then", "time", "timeout", "until", "while", "winpty", "xargs", "try", "finally",
];
const SHELLS: &[&str] = &["bash", "cmd", "dash", "ksh", "powershell", "pwsh", "sh", "wsl", "zsh"];

pub(crate) fn reach(command: &str) -> Reach {
    reach_at(command, DEPTH)
}

fn reach_at(command: &str, depth: usize) -> Reach {
    if depth == 0 {
        return Reach::Unknown;
    }
    // A backslash is a path separator on Windows and an escape elsewhere, which can move the end
    // of a quoted text: read both ways, and the worse answer counts.
    [true, false].into_iter().map(|escapes| match split(command, escapes) {
        Some(parts) => parts.iter().map(|words| reach_of(words, depth)).max().unwrap_or(Reach::Local),
        None => unless_sends(Reach::Unknown, command),
    }).max().unwrap_or(Reach::Unknown)
}

/// The simple commands of a compound one, each as its words. `None`: a quote is not closed.
fn split(command: &str, escapes: bool) -> Option<Vec<Vec<String>>> {
    let (mut parts, mut words, mut piece, mut in_word) = (vec![], vec![], String::new(), false);
    let mut quote: Option<char> = None;
    let mut chars = command.chars().peekable();
    while let Some(c) = chars.next() {
        if let Some(open) = quote {
            match c {
                _ if c == open => quote = None,
                '\\' if escapes && open == '"' && chars.peek().is_some_and(|n| matches!(n, '"' | '\\' | '$' | '`')) => piece.extend(chars.next()),
                _ => piece.push(c),
            }
            continue;
        }
        match c {
            '"' | '\'' => (quote, in_word) = (Some(c), true),
            '\\' if escapes => match chars.next() {
                Some('\n') | None => {}
                Some(next) => {
                    piece.push(next);
                    in_word = true;
                }
            },
            // `2>&1` and `&>file` are redirections, not the end of a command.
            '&' if piece.ends_with('>') || chars.peek() == Some(&'>') => {
                piece.push(c);
                in_word = true;
            }
            ';' | '&' | '|' | '\n' | '\r' | '(' | ')' | '{' | '}' | '`' => {
                if std::mem::take(&mut in_word) {
                    words.push(std::mem::take(&mut piece));
                }
                parts.push(std::mem::take(&mut words));
            }
            _ if c.is_whitespace() => {
                if std::mem::take(&mut in_word) {
                    words.push(std::mem::take(&mut piece));
                }
            }
            _ => {
                piece.push(c);
                in_word = true;
            }
        }
    }
    if in_word {
        words.push(piece);
    }
    parts.push(words);
    quote.is_none().then(|| parts.into_iter().filter(|words| !words.is_empty()).collect())
}

fn reach_of(words: &[String], depth: usize) -> Reach {
    // Inside double quotes `$(...)` and a backquote still run a command.
    let nested = words.iter().filter_map(|w| w.find("$(").map(|at| &w[at + 2..]).or_else(|| w.find('`').map(|at| &w[at + 1..])))
        .map(|inner| reach_at(inner, depth - 1)).max().unwrap_or(Reach::Local);
    nested.max(simple(words, depth))
}

fn simple(words: &[String], depth: usize) -> Reach {
    // `NAME=value cmd`, `$name = cmd`: what is run comes after.
    let mut at = 0;
    while let Some(piece) = words.get(at) {
        let assigns = piece.split_once('=').is_some_and(|(name, _)| !name.is_empty() && name.chars().all(|c| c.is_alphanumeric() || "_$:+".contains(c)));
        if assigns {
            at += 1;
        } else if piece.starts_with('$') && words.get(at + 1).is_some_and(|w| w == "=") {
            at += 2;
        } else {
            break;
        }
    }
    let Some(first) = words.get(at) else { return Reach::Local };
    let rest = &words[at + 1..];
    if first.starts_with('#') || first == "$" {
        return Reach::Local;
    }
    // A share of another computer, or a socket the shell opens itself.
    let elsewhere = words.iter().any(|w| w.starts_with("\\\\") || w.starts_with("//") || w.contains("/dev/tcp/") || w.contains("/dev/udp/"));
    let program = first.rsplit(['/', '\\']).next().unwrap_or_default().to_lowercase();
    let program = [".exe", ".cmd", ".bat"].iter().find_map(|end| program.strip_suffix(end)).unwrap_or(&program);
    let args: Vec<String> = rest.iter().map(|w| w.to_lowercase()).collect();
    let verb = args.iter().find(|w| !w.starts_with('-')).map(String::as_str);
    let known = |local: bool| if local { Reach::Local } else { Reach::Unknown };
    let found = match program {
        _ if WRAPPERS.contains(&program) => {
            let inner = rest.iter().position(|w| !w.starts_with('-') && !w.contains('=') && !w.starts_with(|c: char| c.is_ascii_digit()));
            let direct = inner.map_or(Reach::Local, |i| simple(&rest[i..], depth));
            direct.max(anywhere(rest, depth, simple))
        }
        _ if SHELLS.contains(&program) => {
            let given = rest.iter().position(|w| matches!(w.to_lowercase().as_str(), "-c" | "-lc" | "-command" | "/c")).map(|i| rest[i + 1..].join(" "));
            let direct = given.map_or_else(|| unless_sends(Reach::Unknown, &rest.join(" ")), |text| reach_at(&text, depth - 1));
            direct.max(anywhere(rest, depth, |words, depth| reach_at(&words.join(" "), depth - 1)))
        }
        "git" => git(rest, &args),
        "gh" | "glab" => {
            let mut named = args.iter().filter(|w| !w.starts_with('-'));
            let (group, action) = (named.next(), named.next());
            let reads = group.is_none() || group.is_some_and(|g| READS.contains(&g.as_str())) || action.is_some_and(|a| READS.contains(&a.as_str()));
            if reads && group.is_none_or(|g| g != "api") { Reach::Local } else { Reach::Outward }
        }
        "npm" | "pnpm" | "yarn" | "bun" => match verb {
            Some("deprecate" | "dist-tag" | "access" | "owner") => Reach::Outward,
            Some("run" | "run-script") => {
                let script = args.iter().filter(|w| !w.starts_with('-')).nth(1);
                script.map_or(Reach::Local, |s| unless_sends(known(SCRIPT_LOCAL.contains(&s.as_str())), s))
            }
            Some(verb) => unless_sends(known(PACKAGE_LOCAL.contains(&verb)), verb),
            None => Reach::Unknown,
        },
        "cargo" => match args.iter().find(|w| !w.starts_with(['-', '+'])).map(String::as_str) {
            Some("yank" | "owner") => Reach::Outward,
            Some(verb) => unless_sends(known(CARGO_LOCAL.contains(&verb)), verb),
            None => Reach::Unknown,
        },
        "curl" | "wget" => {
            let sends = rest.iter().any(|w| {
                ["-X", "-d", "-F", "-T"].iter().any(|o| w.starts_with(o)) || ["--data", "--form", "--json", "--post", "--request", "--upload", "--method", "--body"].iter().any(|o| w.starts_with(o))
            });
            if sends { Reach::Outward } else { Reach::Unknown }
        }
        "invoke-webrequest" | "invoke-restmethod" | "iwr" | "irm" => {
            if args.iter().any(|w| ["-method", "-body", "-infile", "-form"].contains(&w.as_str())) { Reach::Outward } else { Reach::Unknown }
        }
        "find" => known(!args.iter().any(|w| w.starts_with("-exec") || w.starts_with("-ok"))),
        _ if LOCAL.contains(&program) => Reach::Local,
        _ => unless_sends(Reach::Unknown, &words[at..].join(" ")),
    };
    if elsewhere { found.max(Reach::Unknown) } else { found }
}

/// An outward command found from any word on: a wrapper's or a shell's own options are not known here.
fn anywhere(words: &[String], depth: usize, read: impl Fn(&[String], usize) -> Reach) -> Reach {
    let found = (0..words.len()).any(|i| {
        let program = words[i].to_lowercase();
        ["git", "gh", "glab", "npm", "pnpm", "yarn", "cargo", "curl"].iter().any(|p| program.contains(p)) && read(&words[i..], depth) == Reach::Outward
    });
    if found { Reach::Outward } else { Reach::Local }
}

fn git(rest: &[String], args: &[String]) -> Reach {
    let (mut at, mut configured) = (0, false);
    while let Some(piece) = rest.get(at).filter(|w| w.starts_with('-')) {
        configured |= piece == "-c" || piece.starts_with("--config-env");
        at += if matches!(piece.as_str(), "-c" | "-C" | "--git-dir" | "--work-tree" | "--namespace") { 2 } else { 1 };
    }
    let Some(verb) = args.get(at) else { return Reach::Local };
    let after = &args[at + 1..];
    let runs_more = configured || matches!(verb.as_str(), "rebase") && after.iter().any(|w| w.starts_with("--exec") || w == "-x");
    match verb.as_str() {
        "push" | "send-email" | "send-pack" => Reach::Outward,
        "lfs" | "subtree" | "svn" | "annex" | "flow" => if after.iter().any(|w| ["push", "dcommit", "sync", "publish"].contains(&w.as_str())) { Reach::Outward } else { Reach::Unknown },
        verb if GIT_LOCAL.contains(&verb) && !runs_more => Reach::Local,
        _ => Reach::Unknown,
    }
}

/// `found`, unless a word says that something is sent: `deploy.sh`, `scripts/publish-site.ps1`, `deploy:prod`.
fn unless_sends(found: Reach, text: &str) -> Reach {
    let says = text.to_lowercase().split(|c: char| !c.is_alphanumeric()).any(|w| SENDS.contains(&w));
    if says { Reach::Outward } else { found }
}

/// The same question for a tool that is not a shell (an MCP tool), from its name.
pub(crate) fn tool_reach(name: &str) -> Reach {
    const CHANGES: &[&str] = &["add", "close", "comment", "create", "delete", "edit", "fork", "merge", "post", "remove", "reply", "set", "trigger", "update", "write"];
    const LOOKS: &[&str] = &["describe", "fetch", "find", "get", "list", "query", "read", "search", "status", "view"];
    let mut spaced = String::new();
    for c in name.chars() {
        if c.is_uppercase() {
            spaced.push(' ');
        }
        spaced.extend(c.to_lowercase());
    }
    let words: Vec<&str> = spaced.split(|c: char| !c.is_alphanumeric()).collect();
    let says = |list: &[&str]| words.iter().any(|w| list.contains(w));
    if says(SENDS) || says(CHANGES) {
        Reach::Outward
    } else if says(LOOKS) {
        Reach::Local
    } else {
        Reach::Unknown
    }
}
