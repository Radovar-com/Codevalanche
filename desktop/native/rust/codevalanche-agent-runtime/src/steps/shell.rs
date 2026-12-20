//! `codevalancheAgentShellCommandDisplay.ts`: the command the agent meant,
//! never the shell that carried it. No redaction hook: the steps fold passes none.
use super::js;
use serde_json::Value;

const MAX_UNWRAP_DEPTH: usize = 3;
const POWERSHELL_VALUE_FLAGS: [&str; 12] = [
    "executionpolicy",
    "ep",
    "windowstyle",
    "inputformat",
    "outputformat",
    "version",
    "configurationname",
    "psconsolefile",
    "workingdirectory",
    "wd",
    "settingsfile",
    "custompipename",
];

/// `describeCodevalancheShellCommand(command, { actions })`.
pub(crate) fn describe(command: &Value, actions: Option<&Value>) -> String {
    if let Some(from) = actions.and_then(read_actions) {
        return collapse(&from);
    }
    if let Some(parts) = command.as_array() {
        let argv: Vec<String> = parts.iter().filter_map(|p| p.as_str().map(String::from)).collect();
        if argv.is_empty() {
            return String::new();
        }
        let unwrapped = unwrap_argv(&argv, 0);
        return collapse(&unwrapped.unwrap_or_else(|| argv.join(" ")));
    }
    let Some(text) = command.as_str() else {
        return String::new();
    };
    collapse(&unwrap_text(text, 0).unwrap_or_else(|| text.to_string()))
}
fn read_actions(actions: &Value) -> Option<String> {
    let list = actions.as_array().filter(|a| !a.is_empty())?;
    let mut commands: Vec<String> = vec![];
    for action in list {
        let text = action.as_object()?.get("command")?.as_str()?;
        if js::trim(text).is_empty() {
            return None;
        }
        let trimmed = js::trim(text).to_string();
        if !commands.contains(&trimmed) {
            commands.push(trimmed)
        }
    }
    Some(commands.join(" && "))
}
fn unwrap_text(text: &str, depth: usize) -> Option<String> {
    if depth >= MAX_UNWRAP_DEPTH {
        return None;
    }
    let tokens = tokenize(text)?;
    if tokens.is_empty() {
        return None;
    }
    unwrap_argv(&tokens, depth)
}
fn unwrap_argv(argv: &[String], depth: usize) -> Option<String> {
    let inner = unwrap_once(argv)?;
    if js::trim(&inner).is_empty() {
        return None;
    }
    Some(unwrap_text(&inner, depth + 1).unwrap_or(inner))
}
fn unwrap_once(argv: &[String]) -> Option<String> {
    let shell = shell_name(argv.first().map(String::as_str).unwrap_or(""));
    match shell.as_str() {
        "powershell" | "pwsh" => unwrap_powershell(argv),
        "cmd" => unwrap_cmd(argv),
        "bash" | "sh" | "zsh" | "dash" | "ksh" | "fish" => unwrap_posix(argv),
        _ => None,
    }
}
fn shell_name(executable: &str) -> String {
    let base = js::trim(executable).rsplit(['\\', '/']).next().unwrap_or("");
    let lower = base.to_lowercase();
    lower.strip_suffix(".exe").map(String::from).unwrap_or(lower)
}
fn is_prefix_of(value: &str, word: &str, minimum: usize) -> bool {
    js::ulen(value) >= minimum && word.starts_with(value)
}
fn unwrap_powershell(argv: &[String]) -> Option<String> {
    let mut index = 1;
    while index < argv.len() {
        let token = &argv[index];
        if !token.starts_with(['-', '/']) {
            return join_rest(argv, index);
        }
        let name = token.trim_start_matches(['-', '/']).to_lowercase();
        if !name.is_empty() {
            if is_prefix_of(&name, "encodedcommand", 2) || name == "e" || name == "ec" {
                return None;
            }
            if is_prefix_of(&name, "command", 1) || is_prefix_of(&name, "file", 1) {
                return join_rest(argv, index + 1);
            }
            if POWERSHELL_VALUE_FLAGS.iter().any(|f| name == *f || is_prefix_of(&name, f, 3)) {
                index += 1;
            }
        }
        index += 1;
    }
    None
}
fn unwrap_cmd(argv: &[String]) -> Option<String> {
    for index in 1..argv.len() {
        let token = argv[index].to_lowercase();
        if token == "/c" || token == "/k" {
            return join_rest(argv, index + 1);
        }
        if !token.starts_with('/') {
            return None;
        }
    }
    None
}
fn unwrap_posix(argv: &[String]) -> Option<String> {
    let mut index = 1;
    while index < argv.len() {
        let token = argv[index].as_str();
        if token == "--" {
            return None;
        }
        if token.starts_with("--") {
            index += 1;
            continue;
        }
        if token == "-o" || token == "+o" {
            index += 2;
            continue;
        }
        if token.len() > 1 && token.starts_with('-') && token[1..].chars().all(|c| c.is_ascii_alphabetic()) {
            if token.contains('c') {
                return argv.get(index + 1).cloned();
            }
            index += 1;
            continue;
        }
        return None;
    }
    None
}
fn join_rest(argv: &[String], from: usize) -> Option<String> {
    let rest = argv.get(from..).unwrap_or(&[]);
    (!rest.is_empty()).then(|| rest.join(" "))
}
/// `tokenizeShellWords`.
pub(crate) fn tokenize(text: &str) -> Option<Vec<String>> {
    let c: Vec<char> = text.chars().collect();
    let mut tokens = vec![];
    let mut current = String::new();
    let mut in_token = false;
    let mut i = 0;
    while i < c.len() {
        let ch = c[i];
        if matches!(ch, ' ' | '\t' | '\n' | '\r') {
            if in_token {
                tokens.push(std::mem::take(&mut current));
            }
            current.clear();
            in_token = false;
            i += 1;
            continue;
        }
        in_token = true;
        if ch == '\'' {
            let close = c[i + 1..].iter().position(|x| *x == '\'')? + i + 1;
            current.extend(&c[i + 1..close]);
            i = close + 1;
            continue;
        }
        if ch == '"' {
            i += 1;
            let mut closed = false;
            while i < c.len() {
                let inner = c[i];
                if inner == '\\' && i + 1 < c.len() && matches!(c[i + 1], '\\' | '"' | '$' | '`') {
                    current.push(c[i + 1]);
                    i += 2;
                    continue;
                }
                if inner == '"' {
                    closed = true;
                    i += 1;
                    break;
                }
                current.push(inner);
                i += 1;
            }
            if !closed {
                return None;
            }
            continue;
        }
        if ch == '\\' && i + 1 < c.len() && matches!(c[i + 1], '"' | '\'') {
            current.push(c[i + 1]);
            i += 2;
            continue;
        }
        current.push(ch);
        i += 1;
    }
    if in_token {
        tokens.push(current);
    }
    Some(tokens)
}
fn collapse(text: &str) -> String {
    js::trim(&js::collapse_ws(text)).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn unwraps() {
        assert_eq!(
            describe(&json!(r#""C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "npm install""#), None),
            "npm install"
        );
        assert_eq!(describe(&json!(["/bin/bash", "-lc", "ls -la"]), None), "ls -la");
        assert_eq!(describe(&json!("x"), Some(&json!([{"command":"cat a"},{"command":"cat a"}]))), "cat a");
    }
}
