//! Which of a turn's test files the app may run again by itself: only those
//! the agent's own test command already ran, with the same tool, in the
//! project's folder, on the code as it is now, and with an explicit good
//! result. A command that cannot be read with certainty covers nothing, and
//! then nothing is repeated and nothing is claimed.
use std::path::Path;

use serde_json::Value;

use super::Runner;

/// One command the agent ran to a good end.
pub struct Ran {
    command: String,
    at_ms: i64,
}

/// The turn's finished commands. Claude Code gives no exit code: its result
/// says itself whether the command failed. A command left in the background
/// has shown no result.
pub fn commands(steps: &Value) -> Vec<Ran> {
    let well = |step: &Value| match step["exitCode"].as_f64() {
        Some(code) => code == 0.0,
        None => step["id"].as_str().is_some_and(|id| id.starts_with("claude:")),
    };
    steps["steps"].as_array().into_iter().flatten()
        .filter(|step| step["kind"] == "command" && step["status"] == "done" && step["background"].is_null() && well(step))
        .filter_map(|step| Some(Ran {
            command: step["label"].as_str()?.to_owned(),
            at_ms: chrono::DateTime::parse_from_rfc3339(step["startedAt"].as_str()?).ok()?.timestamp_millis(),
        }))
        .collect()
}

/// The words of a command, by its `&&` and `|` parts: with a good result every
/// `&&` part ran. `None` for anything else a shell would interpret.
fn parts(command: &str) -> Option<Vec<Vec<String>>> {
    let command = command.replace("2>&1", " ");
    let (mut parts, mut arg, mut quote) = (vec![vec![]], None::<String>, None);
    let mut chars = command.chars().peekable();
    while let Some(c) = chars.next() {
        // `…` ends a command that was cut.
        if matches!(c, '$' | '`' | '…' | '\n') {
            return None;
        }
        match quote {
            Some(open) if c == open => quote = None,
            Some(_) => arg.get_or_insert_default().push(c),
            None => match c {
                '"' | '\'' => {
                    quote = Some(c);
                    arg.get_or_insert_default();
                }
                ' ' => parts.last_mut()?.extend(arg.take()),
                '&' | '|' => {
                    // `a & b` and `a || b` do not say that both ran.
                    if chars.next_if_eq(&c).is_some() != (c == '&') {
                        return None;
                    }
                    parts.last_mut()?.extend(arg.take());
                    parts.push(vec![]);
                }
                ';' | '<' | '>' | '(' | ')' | '{' | '}' | '*' | '?' | '[' | '#' | '%' | '^' => return None,
                c => arg.get_or_insert_default().push(c),
            },
        }
    }
    parts.last_mut()?.extend(arg);
    quote.is_none().then_some(parts)
}

/// `arg` inside `root`, with `/`; `.` for the root itself.
fn inside(arg: &str, root: &Path) -> Option<String> {
    let arg = arg.replace('\\', "/");
    let root = root.to_str()?.replace('\\', "/");
    let under = arg.get(..root.len()).filter(|lead| if cfg!(windows) { lead.eq_ignore_ascii_case(&root) } else { *lead == root });
    let rest = match under {
        Some(_) if arg.len() == root.len() || arg[root.len()..].starts_with('/') => arg[root.len()..].trim_start_matches('/'),
        _ => &arg,
    };
    let rest = rest.trim_start_matches("./").trim_end_matches('/');
    let plain = !rest.starts_with('/') && !rest.contains(':') && !rest.split('/').any(|part| part == "..");
    plain.then(|| if rest.is_empty() { ".".to_owned() } else { rest.to_owned() })
}

/// The tool a command starts and what it was given, behind the usual launchers.
fn tool(words: &[String]) -> Option<(Runner, &[String])> {
    let (first, rest) = words.split_first()?;
    let name = first.replace('\\', "/").rsplit('/').next()?.to_ascii_lowercase();
    let name = name.strip_suffix(".exe").or_else(|| name.strip_suffix(".cmd")).unwrap_or(&name);
    let next = |skip: usize| tool(rest.get(skip..)?);
    match (name, rest.first().map(String::as_str)) {
        ("vitest", _) => Some((Runner::Vitest, rest)),
        ("pytest" | "py.test", _) => Some((Runner::Pytest, rest)),
        ("python" | "python3" | "py", Some("-m")) if rest.get(1)? == "pytest" => Some((Runner::Pytest, &rest[2..])),
        ("node", _) if rest.iter().any(|arg| arg == "--test") => Some((Runner::Node, rest)),
        ("npx" | "bunx", _) | ("pnpm" | "yarn", Some("vitest")) => next(0),
        ("pnpm" | "yarn", Some("exec")) | ("uv" | "poetry", Some("run")) => next(1),
        _ => None,
    }
}

/// The project's own script behind `npm test` or `npm run name`, with what the
/// command added to it.
fn script(words: &[String], root: &Path) -> Option<String> {
    let mut words = words.iter().map(String::as_str);
    let manager = words.next()?;
    if !matches!(manager, "npm" | "pnpm" | "yarn") {
        return None;
    }
    let name = match words.next()? {
        "run" => words.next()?,
        "test" | "t" => "test",
        _ => return None,
    };
    let package: Value = serde_json::from_slice(&std::fs::read(root.join("package.json")).ok()?).ok()?;
    let mut command = package["scripts"][name].as_str()?.to_owned();
    let mut passed = manager != "npm";
    for arg in words {
        if arg == "--" && !passed {
            passed = true;
        } else if arg != "--" {
            // Before npm's `--` the word is npm's own: not read here.
            passed.then_some(())?;
            command.push_str(&format!(" \"{arg}\""));
        }
    }
    Some(command)
}

/// Options that change what is printed, never which tests run.
fn harmless(runner: Runner, option: &str) -> bool {
    let name = option.split('=').next().unwrap_or(option);
    match runner {
        Runner::Node => matches!(name, "--test" | "--test-reporter" | "--no-warnings"),
        Runner::Vitest => matches!(name, "--run" | "--reporter" | "--silent" | "--no-color"),
        Runner::Pytest => matches!(name, "-q" | "-qq" | "-v" | "-vv" | "-s" | "-x" | "-ra" | "-rA" | "--quiet" | "--verbose" | "--tb" | "--color"),
    }
}

/// pytest leaves files out of a whole folder when the project says so; named
/// one by one, as the app would, they would run.
fn pytest_leaves_out(root: &Path, file: &str) -> bool {
    let says = |path: &Path, words: &[&str]| match std::fs::read(path) {
        Ok(bytes) => {
            let text = String::from_utf8_lossy(&bytes);
            words.iter().any(|arg| text.contains(arg))
        }
        Err(error) => error.kind() != std::io::ErrorKind::NotFound,
    };
    ["pytest.ini", ".pytest.ini", "pytest.toml", ".pytest.toml", "pyproject.toml", "tox.ini", "setup.cfg"].iter()
        .any(|name| says(&root.join(name), &["testpaths", "norecursedirs", "python_files", "--ignore"]))
        || Path::new(file).ancestors().skip(1).any(|dir| says(&root.join(dir).join("conftest.py"), &["ignore"]))
}

/// Whether a run of `runner` given `words` ran the whole of `file`.
fn ran(runner: Runner, words: &[String], file: &str, root: &Path) -> bool {
    let (mut named, mut options) = (Vec::new(), true);
    for arg in words {
        if options && arg == "--" {
            options = false;
        } else if options && arg.starts_with('-') {
            if !harmless(runner, arg) {
                return false;
            }
        } else if arg.contains("::") {
            return false;
        } else {
            named.push(arg.as_str());
        }
    }
    if runner == Runner::Vitest {
        match named.first() {
            Some(&"run") => drop(named.remove(0)),
            Some(&("list" | "related" | "bench" | "init" | "watch" | "dev")) => return false,
            _ => {}
        }
    }
    let name = file.rsplit('/').next().unwrap_or(file);
    let paths: Vec<_> = named.iter().filter_map(|arg| inside(arg, root)).collect();
    if paths.len() != named.len() {
        return false;
    }
    if paths.iter().any(|path| path == file) {
        return true;
    }
    match runner {
        // Vitest itself keeps to the project's own include and exclude lists,
        // here and when the app names the file.
        Runner::Vitest => paths.is_empty() || paths.iter().any(|path| file.contains(path.as_str())),
        Runner::Node => paths.is_empty() && name.contains(".test.") && matches!(name.rsplit('.').next(), Some("js" | "mjs" | "cjs")),
        Runner::Pytest => (paths.is_empty() || paths.iter().any(|path| path == "." || file.starts_with(&format!("{path}/"))))
            && !pytest_leaves_out(root, file),
    }
}

fn covers(command: &str, runner: Runner, file: &str, root: &Path, scripts: bool) -> bool {
    let Some(parts) = parts(command) else { return false };
    for words in parts {
        if words.first().is_some_and(|arg| arg == "cd") {
            // From another folder the tool reads another configuration.
            if words.len() != 2 || inside(&words[1], root).as_deref() != Some(".") {
                return false;
            }
        } else if let Some((used, given)) = tool(&words) {
            if used == runner && ran(runner, given, file, root) {
                return true;
            }
        } else if scripts && script(&words, root).is_some_and(|command| covers(&command, runner, file, root, false)) {
            return true;
        }
    }
    false
}

/// Whether the agent already ran `file` with `runner`, after the last of the
/// turn's changes (`changed`, relative to `root`) was written.
pub(super) fn approved(commands: &[Ran], runner: Runner, file: &str, root: &Path, changed: &[&Path]) -> bool {
    let mut last = i64::MIN;
    for path in changed {
        let written = match std::fs::symlink_metadata(root.join(path)) {
            Ok(meta) => meta.modified().ok().and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok()),
            // Deleted by the turn. The test itself must still be there.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && *path != Path::new(file) => continue,
            Err(_) => None,
        };
        let Some(written) = written else { return false };
        last = last.max(written.as_millis() as i64);
    }
    commands.iter().any(|ran| ran.at_ms >= last && covers(&ran.command, runner, file, root, true))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_what_the_agents_command_ran_is_covered() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("package.json"), json!({"scripts":{"test":"vitest run","unit":"node --test a.test.mjs","risky":"echo ok; vitest run"}}).to_string()).unwrap();
        let full = root.display().to_string();
        let covers = |command: &str, runner, file: &str| super::covers(command, runner, file, root, true);
        for (command, runner, file) in [
            ("node --test a.test.mjs", Runner::Node, "a.test.mjs"),
            ("node --test", Runner::Node, "deep/a.test.mjs"),
            ("cd . && npx vitest run 2>&1 | tail -20", Runner::Vitest, "a.test.ts"),
            (&format!("cd \"{full}\" && npx vitest run src/a"), Runner::Vitest, "src/a.test.ts"),
            ("npm test", Runner::Vitest, "a.test.ts"),
            ("npm test -- src/a.test.ts", Runner::Vitest, "src/a.test.ts"),
            ("npm run unit", Runner::Node, "a.test.mjs"),
            ("pytest -q", Runner::Pytest, "tests/test_a.py"),
            ("uv run pytest tests/ -v", Runner::Pytest, "tests/test_a.py"),
            (r".venv\Scripts\python.exe -m pytest tests\test_a.py", Runner::Pytest, "tests/test_a.py"),
        ] {
            assert!(covers(command, runner, file), "{command}");
        }
        for (command, runner, file) in [
            // Another file, another tool, or only some of its tests.
            ("node --test a.test.mjs", Runner::Node, "deploy.test.mjs"),
            ("npm test -- src/a.test.ts", Runner::Vitest, "src/deploy.test.ts"),
            ("npm run unit", Runner::Node, "deploy.test.mjs"),
            ("npx vitest run", Runner::Node, "a.test.mjs"),
            ("pytest -k quick", Runner::Pytest, "tests/test_a.py"),
            ("pytest tests/test_a.py::test_one", Runner::Pytest, "tests/test_a.py"),
            ("pytest --collect-only", Runner::Pytest, "tests/test_a.py"),
            ("npx vitest run -t quick", Runner::Vitest, "a.test.ts"),
            ("npx vitest list", Runner::Vitest, "a.test.ts"),
            // It may never have run, or not here.
            ("false; pytest", Runner::Pytest, "tests/test_a.py"),
            ("npm run risky", Runner::Vitest, "a.test.ts"),
            ("true || pytest", Runner::Pytest, "tests/test_a.py"),
            ("echo pytest tests/test_a.py", Runner::Pytest, "tests/test_a.py"),
            ("cd other && npx vitest run", Runner::Vitest, "a.test.ts"),
            ("pytest ../other", Runner::Pytest, "tests/test_a.py"),
            ("pytest $FILES", Runner::Pytest, "tests/test_a.py"),
            ("npm --version test", Runner::Vitest, "a.test.ts"),
        ] {
            assert!(!covers(command, runner, file), "{command}");
        }
        std::fs::write(root.join("pytest.ini"), "[pytest]\ntestpaths = tests/unit\n").unwrap();
        assert!(!covers("pytest", Runner::Pytest, "tests/e2e/test_a.py"), "the project left it out");
        assert!(covers("pytest tests/e2e/test_a.py", Runner::Pytest, "tests/e2e/test_a.py"));
    }

    #[test]
    fn a_command_counts_only_with_its_own_good_result() {
        let step = |id: &str, more: Value| {
            let mut step = json!({"id": id, "kind": "command", "status": "done", "label": "pytest", "startedAt": "2026-12-22T18:00:00.000Z"});
            step.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            commands(&json!({"steps": [step]})).len()
        };
        assert_eq!((step("codex:1", json!({"exitCode": 0})), step("claude:1", json!({"exitCode": null}))), (1, 1));
        assert_eq!(step("codex:1", json!({"exitCode": 1})), 0);
        assert_eq!(step("codex:1", json!({"exitCode": null})), 0, "no result was given");
        assert_eq!(step("claude:1", json!({"background": "running"})), 0);
        assert_eq!(step("claude:1", json!({"status": "failed"})), 0);
    }
}
