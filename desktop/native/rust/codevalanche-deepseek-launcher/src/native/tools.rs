//! The tools the composition mounts (`dsh-tool-fs`, `dsh-bash-sandbox`) under
//! the sandbox policy `DSH_PERMISSION_MODE` selects (`dsh-sandbox-policy`).
use codevalanche_agent_process::{delete_scope::refuses_delete_outside, AgentProcess, Launch, ProcessEvent};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Component, Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex},
    time::{Duration, Instant},
};

/// `dsh-bash-sandbox` `timeoutMs: 60000`.
pub const BASH_TIMEOUT: Duration = Duration::from_secs(60);
const OUTPUT_LIMIT: usize = 64 * 1024;
const READ_LIMIT: usize = 256 * 1024;
const LIST_LIMIT: usize = 1000;
const SEARCH_LIMIT: usize = 200;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Policy {
    ReadOnly,
    WorkspaceWrite,
    FullAccess,
}
impl Policy {
    pub fn from_mode(mode: &str) -> Self {
        match mode {
            "danger-full-access" => Policy::FullAccess,
            "workspace-write" => Policy::WorkspaceWrite,
            _ => Policy::ReadOnly,
        }
    }
}

pub struct ToolHost {
    pub workspace: PathBuf,
    pub policy: Policy,
    pub helper: PathBuf,
    pub env: BTreeMap<String, String>,
    /// Every shell keeps its original containment until this agent closes.
    pub children: Arc<ToolChildren>,
}

#[derive(Default)]
pub struct ToolChildren(Mutex<Vec<AgentProcess>>);
impl ToolChildren {
    pub fn stop(&self) -> std::io::Result<()> {
        let mut children = self.0.lock().map_err(|_| std::io::Error::other("tool custody poisoned"))?;
        for process in children.iter_mut() { let _ = process.stop(); }
        children.retain(|process| !process.closure_confirmed());
        if children.is_empty() { Ok(()) } else { Err(std::io::Error::other("tool custody closure unconfirmed")) }
    }
    /// The agent's close sets its stop before it ends this registry, after
    /// the turn's thread ended, so a kept process is always closed with it.
    fn keep(&self, process: AgentProcess) -> Result<(), String> {
        self.0.lock().map_err(|_| "tool custody poisoned".to_owned())?.push(process);
        Ok(())
    }
}

/// The OpenAI function definitions the model is offered.
pub fn definitions() -> Value {
    let function = |name: &str, description: &str, properties: Value, required: &[&str]| {
        json!({"type":"function","function":{"name":name,"description":description,
            "parameters":{"type":"object","properties":properties,"required":required,"additionalProperties":false}}})
    };
    json!([
        function("read_file", "Read a text file. Paths are relative to the working directory.",
            json!({"path":{"type":"string"},"offset":{"type":"integer","description":"First line, 1-based."},"limit":{"type":"integer","description":"Number of lines."}}), &["path"]),
        function("write_file", "Create or overwrite a text file with the given content.",
            json!({"path":{"type":"string"},"content":{"type":"string"}}), &["path","content"]),
        function("edit_file", "Replace exact text in a file. old_text must occur exactly once unless replace_all is true.",
            json!({"path":{"type":"string"},"old_text":{"type":"string"},"new_text":{"type":"string"},"replace_all":{"type":"boolean"}}), &["path","old_text","new_text"]),
        function("list_directory", "List the entries of a directory (directories end with /).",
            json!({"path":{"type":"string"}}), &[]),
        function("search_files", "Search file contents with a regular expression.",
            json!({"pattern":{"type":"string"},"path":{"type":"string"}}), &["pattern"]),
        function("bash", "Run a shell command in the working directory. Times out after 60 seconds.",
            json!({"command":{"type":"string"}}), &["command"]),
    ])
}

/// The composition's own tool names: a server's tool never shadows one.
pub fn built_in_names() -> Vec<&'static str> {
    vec!["read_file", "write_file", "edit_file", "list_directory", "search_files", "bash"]
}

/// What one model tool call is, before it runs: the ACP kind, a title made of
/// the tool's own name and target, and the paths it touches.
pub struct Plan {
    pub kind: &'static str,
    pub title: String,
    pub locations: Vec<String>,
    pub needs_approval: bool,
}

pub fn plan(name: &str, args: &Value, policy: Policy) -> Plan {
    let text = |key: &str| args[key].as_str().unwrap_or("").to_owned();
    let (kind, target) = match name {
        "read_file" => ("read", text("path")),
        "write_file" => ("edit", text("path")),
        "edit_file" => ("edit", text("path")),
        "list_directory" => ("read", args["path"].as_str().unwrap_or(".").to_owned()),
        "search_files" => ("search", text("pattern")),
        "bash" => ("execute", text("command")),
        _ => ("other", String::new()),
    };
    let locations = match name {
        "read_file" | "write_file" | "edit_file" | "list_directory" => vec![target.clone()],
        _ => vec![],
    };
    let title = if target.is_empty() { name.to_owned() } else { format!("{name} {}", first_line(&target, 200)) };
    Plan {
        kind,
        title,
        locations,
        needs_approval: policy == Policy::WorkspaceWrite && matches!(kind, "edit" | "execute"),
    }
}

fn first_line(text: &str, limit: usize) -> String {
    let line = text.lines().next().unwrap_or("");
    line.chars().take(limit).collect()
}

fn denied(reason: &str) -> String {
    format!("[sandbox: file access denied \u{2026} {reason}]")
}

/// Lexical normalisation, then the nearest existing ancestor canonicalised:
/// a symlink inside the workspace that points out of it is outside.
fn resolve(workspace: &Path, raw: &str) -> Option<PathBuf> {
    let joined = if Path::new(raw).is_absolute() { PathBuf::from(raw) } else { workspace.join(raw) };
    let mut normal = PathBuf::new();
    for component in joined.components() {
        match component {
            Component::ParentDir => {
                normal.pop();
            }
            Component::CurDir => {}
            other => normal.push(other.as_os_str()),
        }
    }
    let mut existing = normal.clone();
    let mut tail = Vec::new();
    // `symlink_metadata`, not `exists()`: a dangling link is an existing entry
    // (its canonical form fails, so it is refused), never a new file to create
    // through.
    while std::fs::symlink_metadata(&existing).is_err() {
        tail.push(existing.file_name()?.to_owned());
        existing = existing.parent()?.to_path_buf();
    }
    let mut resolved = existing.canonicalize().ok()?;
    for part in tail.into_iter().rev() {
        resolved.push(part);
    }
    Some(resolved)
}

/// Whether `candidate` names a network share or device the workspace is not on.
/// Merely asking Windows whether such a path exists opens an SMB/WebDAV session
/// and offers the user's NTLM credentials to that host, so a confined policy
/// refuses it lexically, before any disk access. Local drives are left to the
/// canonical containment check; a project that itself lives on a share keeps
/// its own share.
fn foreign_remote(workspace: &Path, candidate: &Path) -> bool {
    use std::path::Prefix;
    fn key(path: &Path) -> Option<(bool, String)> {
        let Some(Component::Prefix(prefix)) = path.components().next() else { return None };
        Some(match prefix.kind() {
            Prefix::Disk(d) | Prefix::VerbatimDisk(d) => (false, format!("{}:", char::from(d).to_ascii_lowercase())),
            Prefix::UNC(server, share) | Prefix::VerbatimUNC(server, share) => {
                (true, format!(r"\\{}\{}", server.to_string_lossy(), share.to_string_lossy()).to_lowercase())
            }
            Prefix::DeviceNS(name) => (true, format!(r"\\.\{}", name.to_string_lossy()).to_lowercase()),
            Prefix::Verbatim(name) => (true, format!(r"\\?\{}", name.to_string_lossy()).to_lowercase()),
        })
    }
    match key(candidate) {
        Some((true, remote)) => key(workspace).map(|(_, own)| own) != Some(remote),
        _ => false,
    }
}

impl ToolHost {
    fn path(&self, raw: &str, write: bool) -> Result<PathBuf, String> {
        if raw.trim().is_empty() {
            return Err("a path is required".into());
        }
        if write && self.policy == Policy::ReadOnly {
            return Err(denied("read-only mode"));
        }
        if self.policy != Policy::FullAccess && foreign_remote(&self.workspace, &self.workspace.join(raw)) {
            return Err(denied(&format!("{raw} is a network location outside the working directory")));
        }
        let resolved = resolve(&self.workspace, raw).ok_or_else(|| denied(raw))?;
        if self.policy != Policy::FullAccess {
            let root = self.workspace.canonicalize().map_err(|_| denied(raw))?;
            if !resolved.starts_with(&root) {
                return Err(denied(&format!("{raw} is outside the working directory")));
            }
        }
        Ok(resolved)
    }

    /// Runs one approved tool call; the text is what the model reads back.
    pub fn run(&self, name: &str, args: &Value, cancel: &AtomicBool) -> (bool, String) {
        let result = match name {
            "read_file" => self.read(args),
            "write_file" => self.write(args),
            "edit_file" => self.edit(args),
            "list_directory" => self.list(args),
            "search_files" => self.search(args),
            "bash" => self.bash(args, cancel),
            _ => Err(format!("unknown tool {name}")),
        };
        match result {
            Ok(text) => (true, text),
            Err(text) => (false, text),
        }
    }

    fn read(&self, args: &Value) -> Result<String, String> {
        let path = self.path(args["path"].as_str().unwrap_or(""), false)?;
        let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
        let text = String::from_utf8_lossy(&bytes);
        let offset = args["offset"].as_u64().unwrap_or(1).max(1) as usize;
        let lines: Vec<&str> = text.lines().collect();
        let limit = args["limit"].as_u64().map(|n| n as usize).unwrap_or(lines.len());
        let mut out = String::new();
        for (index, line) in lines.iter().enumerate().skip(offset - 1).take(limit) {
            out.push_str(&format!("{:>6}\t{}\n", index + 1, line));
            if out.len() > READ_LIMIT {
                out.push_str("[truncated]\n");
                break;
            }
        }
        Ok(out)
    }

    fn write(&self, args: &Value) -> Result<String, String> {
        let path = self.path(args["path"].as_str().unwrap_or(""), true)?;
        let content = args["content"].as_str().ok_or("content is required")?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        codevalanche_fs_journal::atomic::write_workspace_file(&path, content.as_bytes()).map_err(|e| e.to_string())?;
        Ok(format!("wrote {} bytes", content.len()))
    }

    fn edit(&self, args: &Value) -> Result<String, String> {
        let path = self.path(args["path"].as_str().unwrap_or(""), true)?;
        let old = args["old_text"].as_str().filter(|s| !s.is_empty()).ok_or("old_text is required")?;
        let new = args["new_text"].as_str().ok_or("new_text is required")?;
        let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
        let count = text.matches(old).count();
        let all = args["replace_all"].as_bool() == Some(true);
        if count == 0 {
            return Err("old_text was not found".into());
        }
        if count > 1 && !all {
            return Err(format!("old_text occurs {count} times; make it unique or set replace_all"));
        }
        let updated = if all { text.replace(old, new) } else { text.replacen(old, new, 1) };
        codevalanche_fs_journal::atomic::write_workspace_file(&path, updated.as_bytes()).map_err(|e| e.to_string())?;
        Ok(format!("replaced {} occurrence(s)", if all { count } else { 1 }))
    }

    fn list(&self, args: &Value) -> Result<String, String> {
        let path = self.path(args["path"].as_str().unwrap_or("."), false)?;
        let mut names: Vec<String> = std::fs::read_dir(&path)
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .map(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                if entry.file_type().is_ok_and(|t| t.is_dir()) { format!("{name}/") } else { name }
            })
            .collect();
        names.sort();
        let more = names.len() > LIST_LIMIT;
        names.truncate(LIST_LIMIT);
        let mut out = names.join("\n");
        if more {
            out.push_str("\n[truncated]");
        }
        Ok(out)
    }

    fn search(&self, args: &Value) -> Result<String, String> {
        let pattern = regex::Regex::new(args["pattern"].as_str().unwrap_or("")).map_err(|e| e.to_string())?;
        let root = self.path(args["path"].as_str().unwrap_or("."), false)?;
        let base = self.workspace.canonicalize().unwrap_or_else(|_| self.workspace.clone());
        let mut hits = Vec::new();
        let mut stack = vec![root];
        let mut first = true;
        while let Some(path) = stack.pop() {
            if hits.len() >= SEARCH_LIMIT {
                break;
            }
            // The root passed `self.path`; below it, a link (symlink or
            // junction) is never followed: it may lead out of the workspace,
            // which `read_file` refuses, or back into it, which never ends.
            let is_dir = if std::mem::take(&mut first) {
                path.is_dir()
            } else {
                match std::fs::symlink_metadata(&path) {
                    Ok(meta) if !meta.file_type().is_symlink() => meta.is_dir(),
                    _ => continue,
                }
            };
            if is_dir {
                let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                if name == ".git" || name == "node_modules" || name == "target" {
                    continue;
                }
                if let Ok(entries) = std::fs::read_dir(&path) {
                    let mut children: Vec<PathBuf> = entries.filter_map(Result::ok).map(|e| e.path()).collect();
                    children.sort();
                    stack.extend(children.into_iter().rev());
                }
                continue;
            }
            let Ok(bytes) = std::fs::read(&path) else { continue };
            if bytes.len() > 2 * 1024 * 1024 || bytes.contains(&0) {
                continue;
            }
            let shown = path.strip_prefix(&base).unwrap_or(&path).to_string_lossy().into_owned();
            for (index, line) in String::from_utf8_lossy(&bytes).lines().enumerate() {
                if pattern.is_match(line) {
                    hits.push(format!("{shown}:{}: {}", index + 1, line.chars().take(300).collect::<String>()));
                    if hits.len() >= SEARCH_LIMIT {
                        break;
                    }
                }
            }
        }
        Ok(if hits.is_empty() { "no matches".into() } else { hits.join("\n") })
    }

    fn bash(&self, args: &Value, cancel: &AtomicBool) -> Result<String, String> {
        if self.policy == Policy::ReadOnly {
            return Err(denied("read-only mode"));
        }
        let command = args["command"].as_str().filter(|s| !s.trim().is_empty()).ok_or("command is required")?;
        if refuses_delete_outside(command, &self.workspace, &self.workspace) {
            return Err(denied("deletion outside the working directory"));
        }
        let (executable, argv) = shell(command, &self.env);
        let mut process = AgentProcess::spawn_retaining_children(Launch {
            helper: self.helper.clone(),
            executable,
            args: argv,
            cwd: self.workspace.clone(),
            env: self.env.clone(),
        })
        .map_err(|e| format!("the command could not be started: {e}"))?;
        let deadline = Instant::now() + BASH_TIMEOUT;
        let mut output = Vec::new();
        let mut exit = None;
        let mut stopped = None;
        while exit.is_none() {
            if cancel.load(Ordering::Acquire) {
                stopped = Some("cancelled");
                break;
            }
            if Instant::now() >= deadline {
                stopped = Some("timed out after 60 seconds");
                break;
            }
            if let Some(code) = process.child_exit_code() {
                exit = Some(code);
                // The server's inherited pipe is not the shell's exit status.
                let drain = Instant::now() + Duration::from_millis(25);
                while Instant::now() < drain && !cancel.load(Ordering::Acquire) {
                    let Ok(event) = process.recv_timeout(Duration::from_millis(10)) else { break };
                    if let ProcessEvent::Stdout(bytes) | ProcessEvent::Stderr(bytes) = event {
                        capture_output(&mut output, &bytes);
                    }
                }
                break;
            }
            match process.recv_timeout(Duration::from_millis(50)) {
                Ok(ProcessEvent::Stdout(bytes) | ProcessEvent::Stderr(bytes)) => {
                    capture_output(&mut output, &bytes);
                }
                Ok(ProcessEvent::Exit(code)) => exit = Some(code),
                Err(error) if error.kind() == std::io::ErrorKind::TimedOut => {}
                Err(_) => break,
            }
        }
        if cancel.load(Ordering::Acquire) { stopped = Some("cancelled"); }
        // n10 NATIV / B2-stop3: a cancelled command ends as its shell does
        // (the shell only); what it started is kept until the agent closes.
        let shell_ended = stopped == Some("cancelled") && (exit.is_some() || end_shell_only(&mut process, &mut output));
        if (stopped.is_none() && exit.is_some()) || shell_ended {
            self.children.keep(process)?;
        } else {
            let _ = process.stop_and_drain_with(|event| {
                if let ProcessEvent::Stdout(bytes) | ProcessEvent::Stderr(bytes) = event {
                    capture_output(&mut output, &bytes);
                }
            });
            if !process.closure_confirmed() {
                return Err("the command's process tree could not be confirmed closed".into());
            }
        }
        let mut text = String::from_utf8_lossy(&output[..output.len().min(OUTPUT_LIMIT)]).into_owned();
        if output.len() >= OUTPUT_LIMIT {
            text.push_str("\n[output truncated]");
        }
        match (stopped, exit) {
            (Some(reason), _) => Err(format!("{text}\n[{reason}]")),
            (None, Some(0)) => Ok(text),
            (None, Some(code)) => Err(format!("{text}\n[exit code {code}]")),
            (None, None) => Err(format!("{text}\n[the command ended without an exit code]")),
        }
    }
}

fn capture_output(output: &mut Vec<u8>, bytes: &[u8]) {
    let count = bytes.len().min(OUTPUT_LIMIT.saturating_sub(output.len()));
    if output.len() + count > output.capacity() && output.capacity() > OUTPUT_LIMIT / 2 {
        output.reserve_exact(OUTPUT_LIMIT - output.len());
    }
    output.extend_from_slice(&bytes[..count]);
}

/// Ends only the shell (the helper's direct child); its output meanwhile is kept.
fn end_shell_only(process: &mut AgentProcess, output: &mut Vec<u8>) -> bool {
    if !process.end_direct_child().unwrap_or(false) {
        return false;
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    while process.child_exit_code().is_none() {
        if Instant::now() >= deadline {
            return false;
        }
        match process.recv_timeout(Duration::from_millis(10)) {
            Ok(ProcessEvent::Stdout(bytes) | ProcessEvent::Stderr(bytes)) => {
                capture_output(output, &bytes);
            }
            // `Exit` is the helper itself ending (with its Job), not the
            // shell: the direct child's end is `child_exit_code` (RV2b note 1).
            Ok(ProcessEvent::Exit(_)) => return false,
            Err(error) if error.kind() == std::io::ErrorKind::TimedOut => {}
            Err(_) => return false,
        }
    }
    true
}

/// The platform shell, given the command as ONE argument (no re-quoting).
fn shell(command: &str, env: &BTreeMap<String, String>) -> (PathBuf, Vec<String>) {
    if cfg!(windows) {
        let root = env
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("SystemRoot"))
            .map(|(_, v)| v.clone())
            .unwrap_or_else(|| "C:\\Windows".into());
        (
            PathBuf::from(root).join("System32").join("WindowsPowerShell").join("v1.0").join("powershell.exe"),
            vec!["-NoProfile".into(), "-NonInteractive".into(), "-Command".into(), command.into()],
        )
    } else {
        let bash = Path::new("/bin/bash");
        let program = if bash.is_file() { bash.to_path_buf() } else { PathBuf::from("/bin/sh") };
        (program, vec!["-c".into(), command.into()])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tool_pressure_shell_keeps_the_exact_bounded_prefix() {
        let mut bytes = vec![b'a'; OUTPUT_LIMIT - 1];
        capture_output(&mut bytes, b"bc");
        capture_output(&mut bytes, &vec![b'd'; 16 * 1024]);
        assert_eq!(bytes.len(), OUTPUT_LIMIT);
        assert!(bytes.capacity() <= OUTPUT_LIMIT);
        assert!(bytes[..OUTPUT_LIMIT - 1].iter().all(|c| *c == b'a'));
        assert_eq!(bytes.last(), Some(&b'b'));
    }

    #[cfg(windows)]
    #[test]
    fn shell_completion_keeps_its_background_http_child_owned_until_close() {
        use std::io::{Read, Write};
        let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("owned fixture root")).unwrap();
        let address = temp.path().join("address.txt");
        let fixture = std::env::var("FN3_ACTOR_FIXTURE").expect("synthetic process fixture");
        let mut env = BTreeMap::new();
        env.insert("SystemRoot".into(), std::env::var("FN3_SYSTEM_ROOT").expect("explicit Windows system directory"));
        env.insert("FN3_FIXTURE_HTTP_ADDRESS".into(), address.to_string_lossy().into_owned());
        let host = ToolHost {
            workspace: temp.path().into(), policy: Policy::FullAccess,
            helper: std::env::var_os("FN3_AGENT_HELPER").expect("process helper").into(), env, children: Arc::default(),
        };
        let command = format!("Start-Process -WindowStyle Hidden -FilePath '{}' -ArgumentList 'owned-http-child'; 'shell-finished'", fixture.replace('\'', "''"));
        let (ok, output) = host.run("bash", &json!({"command":command}), &AtomicBool::new(false));
        assert!(ok && output.contains("shell-finished"), "synthetic shell did not finish");
        let deadline = Instant::now() + Duration::from_secs(3);
        while !address.exists() && Instant::now() < deadline { std::thread::sleep(Duration::from_millis(10)); }
        let alive = || {
            let Ok(value) = std::fs::read_to_string(&address) else { return false };
            let Ok(addr) = value.trim().parse() else { return false };
            let Ok(mut socket) = std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(100)) else { return false };
            let _ = socket.set_read_timeout(Some(Duration::from_millis(200)));
            if socket.write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").is_err() { return false }
            let mut response = String::new();
            socket.read_to_string(&mut response).is_ok() && response.ends_with("alive")
        };
        assert!(alive(), "returning the shell result killed its background HTTP child");
        let owner = host.children.clone();
        drop(host);
        assert!(alive(), "finishing a tool call must leave custody with the native agent");
        owner.stop().unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        while alive() && Instant::now() < deadline { std::thread::sleep(Duration::from_millis(10)); }
        assert!(!alive(), "closing the tool owner left its child behind");
    }
    #[test]
    fn policy_confines_paths_and_writes() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        let host = |policy| ToolHost {
            workspace: workspace.clone(),
            policy,
            // The test cannot start a shell even if policy admits the command.
            helper: temp.path().join("missing-helper.exe"),
            env: BTreeMap::new(),
            children: Arc::default(),
        };
        let cancel = AtomicBool::new(false);
        let (ok, text) = host(Policy::ReadOnly).run("write_file", &json!({"path":"a.txt","content":"x"}), &cancel);
        assert!(!ok && text.starts_with("[sandbox: file access denied"));
        let (ok, _) = host(Policy::WorkspaceWrite).run("write_file", &json!({"path":"a.txt","content":"x\ny"}), &cancel);
        assert!(ok);
        let (ok, text) = host(Policy::WorkspaceWrite).run("read_file", &json!({"path":"../outside.txt"}), &cancel);
        assert!(!ok && text.contains("outside the working directory"));
        let (ok, text) = host(Policy::ReadOnly).run("read_file", &json!({"path":"a.txt","offset":2}), &cancel);
        assert!(ok && text.contains("y") && !text.contains("\tx"));
        let (ok, text) = host(Policy::ReadOnly).run("bash", &json!({"command":"echo hi"}), &cancel);
        assert!(!ok && text.contains("read-only"));
        let command = if cfg!(windows) { "Remove-Item -LiteralPath ../outside.txt" } else { "rm ../outside.txt" };
        let (ok, text) = host(Policy::FullAccess).run("bash", &json!({"command": command}), &cancel);
        assert!(!ok && text == denied("deletion outside the working directory"), "{text}");
        let (ok, _) = host(Policy::WorkspaceWrite).run("edit_file", &json!({"path":"a.txt","old_text":"y","new_text":"z"}), &cancel);
        assert!(ok);
        assert_eq!(std::fs::read_to_string(workspace.join("a.txt")).unwrap(), "x\nz");
        let (ok, text) = host(Policy::ReadOnly).run("search_files", &json!({"pattern":"^z$"}), &cancel);
        assert!(ok && text.contains("a.txt:2: z"), "{text}");
    }
    /// A directory link: a junction on Windows (no privilege needed), a symlink elsewhere.
    fn link_dir(link: &Path, target: &Path) -> bool {
        #[cfg(windows)]
        let made = std::process::Command::new("cmd")
            .args(["/D", "/C", "mklink", "/J"]).arg(link).arg(target)
            .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
            .status().is_ok_and(|s| s.success());
        #[cfg(not(windows))]
        let made = std::os::unix::fs::symlink(target, link).is_ok();
        made && link.exists()
    }

    /// Security audit 7 Nov 2026: `search_files` walked into a link inside the
    /// workspace and returned the lines of files outside it — in read-only mode,
    /// where nobody is asked — while `read_file` refuses the very same path.
    #[test]
    fn search_never_reads_through_a_link_out_of_the_workspace() {
        let temp = tempfile::tempdir().unwrap();
        let (workspace, outside) = (temp.path().join("ws"), temp.path().join("outside"));
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), "TOPSECRET outside").unwrap();
        std::fs::write(workspace.join("own.txt"), "TOPSECRET inside").unwrap();
        assert!(link_dir(&workspace.join("link"), &outside), "the fixture link could not be made");
        let host = ToolHost { workspace: workspace.clone(), policy: Policy::ReadOnly, helper: PathBuf::new(), env: BTreeMap::new(), children: Arc::default() };
        let cancel = AtomicBool::new(false);
        let (ok, _) = host.run("read_file", &json!({"path":"link/secret.txt"}), &cancel);
        assert!(!ok, "read_file already refuses the outside file");
        let (ok, text) = host.run("search_files", &json!({"pattern":"TOPSECRET"}), &cancel);
        assert!(ok && text.contains("own.txt"), "{text}");
        assert!(!text.contains("outside") && !text.contains("secret.txt"), "search leaked a file outside the workspace: {text}");
    }

    /// Security audit 7 Nov 2026: a dangling file symlink inside the workspace
    /// (`Path::exists` is false for it) was treated as a new file, passed the
    /// containment check, and `write_file` then created its target outside.
    #[test]
    fn write_never_follows_a_dangling_link_out_of_the_workspace() {
        let temp = tempfile::tempdir().unwrap();
        let (workspace, outside) = (temp.path().join("ws"), temp.path().join("outside"));
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let target = outside.join("planted.txt");
        #[cfg(windows)]
        let made = std::os::windows::fs::symlink_file(&target, workspace.join("evil")).is_ok();
        #[cfg(not(windows))]
        let made = std::os::unix::fs::symlink(&target, workspace.join("evil")).is_ok();
        if !made {
            // Windows without the symlink privilege (Developer Mode off): nothing to prove here.
            eprintln!("skipped: this account cannot create file symlinks");
            return;
        }
        let host = ToolHost { workspace: workspace.clone(), policy: Policy::WorkspaceWrite, helper: PathBuf::new(), env: BTreeMap::new(), children: Arc::default() };
        let (ok, text) = host.run("write_file", &json!({"path":"evil","content":"x"}), &AtomicBool::new(false));
        assert!(!target.exists(), "write_file created a file outside the workspace through a link");
        assert!(!ok && text.starts_with("[sandbox: file access denied"), "{text}");
    }

    /// Security audit 7 Nov 2026: an absolute UNC path was handed to `exists()`
    /// and `canonicalize()` before the containment check, so a read-only agent
    /// (no approval) could make Windows open an SMB session to any host and
    /// offer the user's NTLM credentials. It must be refused before the disk.
    #[test]
    fn a_confined_policy_refuses_a_network_location_before_touching_it() {
        #[cfg(windows)]
        {
            let ws = Path::new(r"C:\ws");
            for remote in [r"\\attacker.example\share\x.txt", r"\\?\UNC\attacker.example\share\x", r"//attacker.example/share/x", r"\\.\pipe\x"] {
                assert!(foreign_remote(ws, Path::new(remote)), "{remote}");
            }
            for local in [r"C:\ws\a.txt", r"C:\elsewhere\a.txt", r"D:\x", r"\\?\C:\ws\a"] {
                assert!(!foreign_remote(ws, Path::new(local)), "{local}");
            }
            // A project on a share keeps its own share.
            assert!(!foreign_remote(Path::new(r"\\nas\proj"), Path::new(r"\\NAS\Proj\a.txt")));
            assert!(foreign_remote(Path::new(r"\\nas\proj"), Path::new(r"\\nas\other\a.txt")));
            let temp = tempfile::tempdir().unwrap();
            let host = ToolHost { workspace: temp.path().into(), policy: Policy::ReadOnly, helper: PathBuf::new(), env: BTreeMap::new(), children: Arc::default() };
            let (ok, text) = host.run("read_file", &json!({"path":r"\\codevalanche-audit.invalid\s\x.txt"}), &AtomicBool::new(false));
            assert!(!ok && text.contains("network location"), "{text}");
        }
        #[cfg(not(windows))]
        assert!(!foreign_remote(Path::new("/ws"), Path::new("//host/share/x")));
    }

    #[test]
    fn approvals_follow_the_composition() {
        assert!(plan("bash", &json!({"command":"ls"}), Policy::WorkspaceWrite).needs_approval);
        assert!(plan("write_file", &json!({"path":"a"}), Policy::WorkspaceWrite).needs_approval);
        // Read-only refuses the act itself; nobody is asked to approve a refusal.
        assert!(!plan("write_file", &json!({"path":"a"}), Policy::ReadOnly).needs_approval);
        assert!(!plan("read_file", &json!({"path":"a"}), Policy::WorkspaceWrite).needs_approval);
        assert!(!plan("bash", &json!({"command":"ls"}), Policy::FullAccess).needs_approval);
        assert_eq!(plan("bash", &json!({"command":"ls -la\nrm x"}), Policy::FullAccess).title, "bash ls -la");
    }
}
