//! Retained command classification. These strings are inspected, never executed.
use codevalanche_agent_process::delete_scope::command_tokens as tokens;
use serde_json::{json, Value};
fn test(pattern: &str, value: &str) -> bool {
    regex::Regex::new(&format!("(?i){}", pattern.replace(r"\b", r"(?-u:\b)")))
        .unwrap()
        .is_match(value)
}
fn decision(risk: &str, reason: &str) -> Value {
    json!({"risk":risk,"reason":reason})
}
fn normal(token: &str) -> String {
    token
        .trim()
        .trim_start_matches('&')
        .trim_matches(['\'', '"'])
        .to_lowercase()
}
pub(super) fn command_name(token: &str) -> String {
    let token = normal(token);
    let leaf = token.rsplit(['\\', '/']).next().unwrap_or(&token);
    for ext in [".exe", ".cmd", ".bat", ".ps1"] {
        if let Some(name) = leaf.strip_suffix(ext) {
            return name.into();
        }
    }
    leaf.into()
}
fn separator(token: &str, shell: bool) -> bool {
    matches!(token, ";" | "|" | "&&" | "||") || (shell && matches!(token, "$(" | ")" | "`"))
}
fn segment<'a>(tokens: &'a [String], i: usize, shell: bool) -> &'a [String] {
    let end = tokens[i..]
        .iter()
        .position(|v| separator(v, shell))
        .map(|n| i + n)
        .unwrap_or(tokens.len());
    &tokens[i..end]
}
fn home(path: &str) -> bool {
    path == "~"
        || [
            "~/",
            "~\\",
            "%userprofile%",
            "%home%",
            "$home",
            "${home}",
            "$env:userprofile",
            "$env:home",
        ]
        .iter()
        .any(|p| path.starts_with(p))
}
fn absolute(path: &str) -> bool {
    path.starts_with(['\\', '/']) || test(r"^[a-z]:[\\/]", path)
}
fn path_risk(raw: &str) -> &'static str {
    let p = normal(raw);
    if p.is_empty() {
        "approval_required"
    } else if matches!(p.as_str(), "." | "./" | ".\\")
        || home(&p)
        || absolute(&p)
        || p.split(['\\', '/']).any(|p| p == "..")
    {
        "blocked"
    } else if matches!(p.as_str(), "*" | "./*" | ".\\*") || p.contains(['$', '{', '}', '%']) {
        "approval_required"
    } else {
        "allow"
    }
}
fn delete_command(token: &str) -> bool {
    matches!(
        token,
        "remove-item"
            | "remove-item.exe"
            | "ri"
            | "ri.exe"
            | "rm"
            | "rm.exe"
            | "rmdir"
            | "rmdir.exe"
            | "rd"
            | "rd.exe"
            | "del"
            | "del.exe"
            | "erase"
            | "erase.exe"
    )
}
fn delete_flag(token: &str) -> bool {
    matches!(
        token,
        "-recurse" | "--recursive" | "/s" | "-force" | "--force" | "/f" | "/q"
    ) || (test(r"^-[a-z]+$", token) && (token.contains('r') || token.contains('f')))
}
fn targets(segment: &[String], mutation: bool) -> Vec<String> {
    let mut result = vec![];
    let mut i = 1;
    while i < segment.len() {
        let t = normal(&segment[i]);
        i += 1;
        if t.is_empty() || t == "--" {
            continue;
        }
        let pattern = if mutation {
            r"^-(?:literal-?path|path|destination|target)(?::|=)(.*)$"
        } else {
            r"^-(?:literal-?path|path)(?::|=)(.*)$"
        };
        let re = regex::Regex::new(pattern).unwrap();
        if let Some(c) = re.captures(&t) {
            if !c[1].is_empty() {
                result.push(c[1].into())
            }
            continue;
        }
        if matches!(t.as_str(), "-path" | "-literalpath" | "-literal-path")
            || (mutation && matches!(t.as_str(), "-destination" | "-target"))
        {
            if let Some(next) = segment.get(i) {
                if !separator(next, !mutation) {
                    result.push(normal(next));
                    i += 1;
                }
            }
            continue;
        }
        if delete_flag(&t) || t.starts_with('-') || (mutation && t.starts_with('/')) {
            continue;
        }
        result.push(t)
    }
    result
}
fn destructive_delete(command: &str) -> Option<Value> {
    let tok = tokens(command, true);
    for i in 0..tok.len() {
        if !delete_command(&normal(&tok[i])) {
            continue;
        }
        let seg = segment(&tok, i, true);
        let targets = targets(seg, false);
        if seg.iter().any(|s| delete_flag(&normal(s))) && targets.is_empty() {
            return Some(decision("approval_required","Destructive delete command has no statically classifiable target; explicit approval is required."));
        }
        for target in targets {
            match path_risk(&target){"blocked"=>return Some(decision("blocked","Recursive or forced delete targets an absolute, home, workspace root, or outside-workspace path.")),"approval_required"=>return Some(decision("approval_required","Destructive delete target is ambiguous; explicit approval is required before execution.")),_=>{}}
        }
    }
    None
}
fn raw_device(raw: &str) -> bool {
    let s = normal(raw);
    s == "/dev" || s.starts_with("/dev/") || s.starts_with(r"\\.\physicaldrive")
}
fn broad_mode(mode: &str) -> bool {
    let re = regex::Regex::new(r"(?i)^(?:0o?)?([0-7]{3,4})$").unwrap();
    if let Some(c) = re.captures(mode) {
        let digits = c[1].as_bytes();
        return (digits[digits.len() - 2] - b'0') & 2 != 0
            || (digits[digits.len() - 1] - b'0') & 2 != 0;
    }
    test(r"^(?:a|ugo|go|g|o)[+=][rwxXst]*w[rwxXst]*$", mode)
}
fn destructive_system(command: &str) -> Option<Value> {
    let tok = tokens(command, true);
    for i in 0..tok.len() {
        let name = command_name(&tok[i]);
        let seg = segment(&tok, i, true);
        if (name == "mkfs" || name.starts_with("mkfs."))
            && !seg
                .iter()
                .skip(1)
                .all(|s| matches!(normal(s).as_str(), "--help" | "-h" | "--version" | "-v"))
        {
            return Some(decision(
                "blocked",
                "Filesystem formatting commands are blocked.",
            ));
        }
        if name == "dd" {
            for (j, t) in seg.iter().enumerate().skip(1) {
                let t = normal(t);
                if t.strip_prefix("of=").is_some_and(raw_device)
                    || (t == "of" && seg.get(j + 1).is_some_and(|s| raw_device(s)))
                {
                    return Some(decision("blocked", "Raw-device writes are blocked."));
                }
            }
        }
        if name == "chmod" {
            if let Some(j) = seg.iter().position(|s| broad_mode(&normal(s))) {
                if seg[j + 1..]
                    .iter()
                    .filter(|s| !normal(s).starts_with('-'))
                    .any(|s| path_risk(s) == "blocked")
                {
                    return Some(decision("blocked","Broad permission changes to absolute or outside-workspace paths are blocked."));
                }
            }
        }
    }
    None
}
fn fused(token: &str) -> Option<(String, String)> {
    let name = command_name(token);
    let re=regex::Regex::new(r"^(node|deno|bun|python|python3|ruby|perl|php|powershell|pwsh|cmd|bash|sh|zsh)-(eval|print|encodedcommand|command|enc|e|p|c|k|r)$").unwrap();
    let c = re.captures(&name)?;
    let command = c[1].to_owned();
    let raw = &c[2];
    let flag = if command == "cmd" {
        format!("/{raw}")
    } else if raw == "eval" {
        if command == "deno" {
            "eval".into()
        } else {
            "--eval".into()
        }
    } else if raw == "print" {
        "--print".into()
    } else {
        format!("-{raw}")
    };
    Some((command, flag))
}
fn eval_flag(command: &str, t: &str) -> bool {
    matches!(t, "--eval" | "--print" | "-e" | "-p" | "-c")
        || t.starts_with("--eval=")
        || t.starts_with("--print=")
        || (matches!(command, "node" | "bun") && test(r"^-[a-z]*[ep][a-z]*$", t))
        || (command == "php" && t == "-r")
}
fn shell_flag(command: &str, t: &str, next: Option<&String>) -> bool {
    if next.is_none() && !test(r"^-(?:c|command|encodedcommand|enc|e)(?:[:=].+)$", t) {
        return false;
    }
    match command {
        "cmd" => matches!(t, "/c" | "/k"),
        "powershell" | "pwsh" => {
            matches!(t, "-c" | "-command" | "-encodedcommand" | "-enc" | "-e")
                || t.starts_with("-command:")
                || t.starts_with("-command=")
        }
        _ => t == "-c" || test(r"^-[a-z]*c[a-z]*$", t),
    }
}
const INTERPRETERS: &[&str] = &[
    "node", "deno", "bun", "python", "python3", "ruby", "perl", "php",
];
const SHELLS: &[&str] = &["powershell", "pwsh", "cmd", "bash", "sh", "zsh"];
fn unvetted(command: &str) -> Option<&'static str> {
    if command.contains("$(") || command.contains('`') {
        return Some("Shell command substitution cannot be safely auto-approved and requires explicit approval.");
    }
    if test(r"(?:^|[;&|]\s*)(?:eval|iex|invoke-expression)\b", command) {
        return Some("Shell expression evaluation is arbitrary code execution and requires explicit approval.");
    }
    let tok: Vec<String> = tokens(command, false)
        .iter()
        .map(|s| normal(s))
        .filter(|s| !s.is_empty())
        .collect();
    for i in 0..tok.len() {
        let f = fused(&tok[i]);
        let name = f
            .as_ref()
            .map(|p| p.0.clone())
            .unwrap_or_else(|| command_name(&tok[i]));
        if !INTERPRETERS.contains(&name.as_str()) {
            continue;
        }
        if f.as_ref()
            .is_some_and(|(_, flag)| eval_flag(&name, flag) || (name == "deno" && flag == "eval"))
        {
            return Some("Inline interpreter evaluation is arbitrary code execution and requires explicit approval.");
        }
        for t in segment(&tok, i, false).iter().skip(1) {
            if (name == "deno" && t == "eval") || eval_flag(&name, t) {
                return Some("Inline interpreter evaluation is arbitrary code execution and requires explicit approval.");
            }
            if t == "--" || !t.starts_with('-') {
                break;
            }
        }
    }
    for i in 0..tok.len() {
        let f = fused(&tok[i]);
        let name = f
            .as_ref()
            .map(|p| p.0.clone())
            .unwrap_or_else(|| command_name(&tok[i]));
        if !SHELLS.contains(&name.as_str()) {
            continue;
        }
        let seg = segment(&tok, i, false);
        if f.as_ref()
            .is_some_and(|(_, flag)| shell_flag(&name, flag, seg.get(1)))
        {
            return Some("Inline shell command launchers cannot be safely vetted statically and require explicit approval.");
        }
        for (j, t) in seg.iter().enumerate().skip(1) {
            if shell_flag(&name, t, seg.get(j + 1)) {
                return Some("Inline shell command launchers cannot be safely vetted statically and require explicit approval.");
            }
            if t == "--" || (!t.starts_with('-') && !t.starts_with('/')) {
                break;
            }
        }
    }
    for pair in tok.windows(2) {
        let next = fused(&pair[1])
            .map(|p| p.0)
            .unwrap_or_else(|| command_name(&pair[1]));
        if pair[0] == "|"
            && (INTERPRETERS.contains(&next.as_str())
                || SHELLS.contains(&next.as_str())
                || matches!(
                    next.as_str(),
                    "iex"
                        | "invoke-expression"
                        | "remove-item"
                        | "ri"
                        | "rm"
                        | "rmdir"
                        | "rd"
                        | "del"
                        | "erase"
                ))
        {
            return Some("Piping into a shell, interpreter, expression evaluator, or mutating command requires explicit approval.");
        }
    }
    let sensitive = |s: &str| {
        let s = normal(s);
        s.is_empty()
            || home(&s)
            || absolute(&s)
            || s.contains(['$', '{', '}', '%'])
            || s.split(['\\', '/']).any(|p| p == "..")
    };
    for i in 0..tok.len() {
        if matches!(tok[i].as_str(), ">" | ">>") {
            if tok.get(i + 1).is_some_and(|s| sensitive(s)) {
                return Some("Filesystem mutation targets a sensitive or outside-workspace path and requires explicit approval.");
            }
            continue;
        }
        if matches!(
            command_name(&tok[i]).as_str(),
            "remove-item"
                | "ri"
                | "rm"
                | "rmdir"
                | "rd"
                | "del"
                | "erase"
                | "move-item"
                | "mv"
                | "move"
                | "ren"
                | "rename"
                | "rename-item"
        ) && targets(segment(&tok, i, false), true)
            .iter()
            .any(|s| sensitive(s))
        {
            return Some("Filesystem mutation targets a sensitive or outside-workspace path and requires explicit approval.");
        }
    }
    None
}
pub fn command_decision(command: &str) -> Value {
    let c = command.trim();
    if c.is_empty() {
        return decision("blocked", "Empty commands are not valid runtime actions.");
    }
    if test(
        r"\b(shutdown|restart-computer|stop-computer|reboot|format|reg(?:edit)?|bcdedit|diskpart)\b",
        c,
    ) {
        return decision(
            "blocked",
            "Command is blocked by the destructive system command denylist.",
        );
    }
    if let Some(d) = destructive_delete(c).or_else(|| destructive_system(c)) {
        return d;
    }
    let tok = tokens(c, true);
    for i in 0..tok.len() {
        if matches!(
            command_name(&tok[i]).as_str(),
            "eval" | "iex" | "invoke-expression"
        ) {
            let payload = segment(&tok, i, true)
                .iter()
                .skip(1)
                .cloned()
                .collect::<Vec<_>>()
                .join(" ");
            if destructive_delete(&payload)
                .or_else(|| destructive_system(&payload))
                .is_some_and(|d| d["risk"] == "blocked")
            {
                return decision(
                    "blocked",
                    "Expression evaluation wraps a destructive command.",
                );
            }
        }
    }
    if test(
        r"\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b",
        c,
    ) && test(
        r"(?:\|\s*(?:sh|bash|pwsh|powershell)|iex|invoke-expression)",
        c,
    ) {
        return decision(
            "blocked",
            "Piping downloaded network content into a shell is blocked.",
        );
    }
    if test(
        r"(?:^|[;&|]\s*)[&.]\s*(?:\$|\()|`|\$\(|(?:^|\s)-(?:encodedcommand|enc)\b",
        c,
    ) {
        return decision(
            "approval_required",
            "Dynamic shell evaluation cannot be proven safe; explicit approval is required.",
        );
    }
    if let Some(reason) = unvetted(c) {
        return decision("approval_required", reason);
    }
    let approval = [
        r"\bnpm\s+(?:install|i|add)\b",
        r"\bpnpm\s+(?:install|add)\b",
        r"\byarn\s+(?:install|add)\b",
        r"\b(?:winget|choco)\s+(?:install|upgrade|uninstall)\b",
        r"\bscoop\s+(?:install|update|uninstall)\b",
        r"\bgit\s+(?:push|clean)\b",
        r"\bgit\s+reset\b[\s\S]*\b--hard\b",
        r"\b(?:curl|iwr|irm|wget|certutil|bitsadmin|invoke-webrequest|invoke-restmethod|start-process)\b",
        r"\bpowershell\b[\s\S]*\b-encodedcommand\b",
        r"\b(?:powershell|pwsh)(?:\.exe)?\b[\s\S]*(?:^|\s)-(?:encodedcommand|enc|e)\b",
    ];
    if approval.iter().any(|p| test(p, c)) {
        return decision(
            "approval_required",
            "Command can change external state, install software, or use the network.",
        );
    }
    decision("allow", "Command is allowed inside the selected workspace.")
}
