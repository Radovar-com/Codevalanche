//! Expansion of a verified Codex prompt body. Binding, safe file opening and
//! revalidation are performed by the caller before and after this pure step.
use std::collections::HashMap;

pub fn expand_body(body: &str, args: &str, max_bytes: usize) -> Result<String, &'static str> {
    if body.len() > 1_048_576 || args.len() > 32_768 {
        return Err("prompt-input-too-large");
    }
    let mut words = Vec::new();
    let (mut word, mut quote, mut active) = (String::new(), None, false);
    let mut chars = args.chars();
    while let Some(c) = chars.next() {
        if c == '\\' && quote != Some('\'') {
            word.push(chars.next().ok_or("prompt-arguments-invalid")?);
            active = true;
        } else if let Some(q) = quote {
            if c == q {
                quote = None;
            } else {
                word.push(c);
            }
            active = true;
        } else if c == '\'' || c == '"' {
            quote = Some(c);
            active = true;
        } else if c.is_whitespace() {
            if active {
                words.push(std::mem::take(&mut word));
                active = false;
            }
        } else {
            word.push(c);
            active = true;
        }
    }
    if quote.is_some() {
        return Err("prompt-arguments-invalid");
    }
    if active {
        words.push(word);
    }
    let mut named = HashMap::new();
    let mut positional = Vec::new();
    for word in &words {
        let pair = word.split_once('=').filter(|(k, _)| {
            let mut c = k.chars();
            matches!(c.next(), Some('A'..='Z' | '_'))
                && c.all(|x| x.is_ascii_uppercase() || x.is_ascii_digit() || x == '_')
        });
        if let Some((k, v)) = pair {
            named.insert(k, v);
        } else {
            positional.push(word.as_str());
        }
    }
    let bytes = body.as_bytes();
    let mut out = String::new();
    let mut i = 0;
    let mut literal = 0;
    while i < bytes.len() {
        if bytes[i] != b'$' || i + 1 == bytes.len() {
            i += 1;
            continue;
        }
        let start = i;
        let next = bytes[i + 1];
        let (end, value): (usize, Option<&str>);
        if next == b'$' {
            end = i + 2;
            value = Some("$");
        } else if (b'1'..=b'9').contains(&next)
            && (i + 2 == bytes.len() || !bytes[i + 2].is_ascii_digit())
        {
            end = i + 2;
            value = positional.get((next - b'1') as usize).copied();
        } else if next.is_ascii_uppercase() || next == b'_' {
            let mut j = i + 2;
            while j < bytes.len()
                && (bytes[j].is_ascii_uppercase() || bytes[j].is_ascii_digit() || bytes[j] == b'_')
            {
                j += 1;
            }
            end = j;
            let name = &body[i + 1..j];
            value = if name == "ARGUMENTS"
                && (j == bytes.len() || !(bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_'))
            {
                Some(args.trim())
            } else {
                named.get(name).copied()
            };
        } else {
            i += 1;
            continue;
        }
        let value = value.ok_or("prompt-argument-required")?;
        let prefix = &body[literal..start];
        if out
            .len()
            .saturating_add(prefix.len())
            .saturating_add(value.len())
            > max_bytes
        {
            return Err("prompt-expanded-output-too-large");
        }
        out.push_str(prefix);
        out.push_str(value);
        i = end;
        literal = end;
    }
    if out.len().saturating_add(body.len() - literal) > max_bytes {
        return Err("prompt-expanded-output-too-large");
    }
    out.push_str(&body[literal..]);
    Ok(out)
}

/// Parse the metadata prefix of a custom prompt with the YAML 1.2 parser.
/// The event preflight bounds alias amplification before the loader clones it.
pub fn frontmatter_description(prefix: &str) -> Result<Option<String>, &'static str> {
    use yaml_rust2::{
        parser::{Event, EventReceiver, Parser},
        Yaml, YamlLoader,
    };
    let Some(after) = prefix
        .strip_prefix("---\r\n")
        .or_else(|| prefix.strip_prefix("---\n"))
    else {
        return Ok(None);
    };
    let mut end = None;
    let mut offset = 0;
    for line in after.split_inclusive('\n') {
        offset += line.len();
        if line.ends_with('\n') && line.trim() == "---" {
            end = Some(offset - line.len());
            break;
        }
        if offset >= 8192 {
            break;
        }
    }
    let header = &after[..end.ok_or("prompt-metadata-budget-exceeded")?];
    #[derive(Default)]
    struct Sink {
        anchors: std::collections::HashMap<usize, (usize, usize)>,
        stack: Vec<(usize, usize)>,
        bad: bool,
    }
    impl Sink {
        fn child(&mut self, n: usize) {
            if let Some((_, max)) = self.stack.last_mut() {
                *max = (*max).max(n);
            }
        }
    }
    impl EventReceiver for Sink {
        fn on_event(&mut self, event: Event) {
            match event {
                Event::Scalar(_, _, anchor, _) => {
                    if anchor != 0 {
                        self.anchors.insert(anchor, (1, 1));
                    }
                    self.child(1);
                }
                Event::SequenceStart(anchor, _) | Event::MappingStart(anchor, _) => {
                    self.stack.push((anchor, 0))
                }
                Event::SequenceEnd | Event::MappingEnd => {
                    if let Some((anchor, factor)) = self.stack.pop() {
                        let factor = factor;
                        if anchor != 0 {
                            self.anchors.insert(anchor, (1, factor));
                        }
                        self.child(factor);
                    }
                }
                Event::Alias(id) => {
                    let Some((count, factor)) = self.anchors.get_mut(&id) else {
                        self.bad = true;
                        return;
                    };
                    *count += 1;
                    let cost = count.saturating_mul(*factor);
                    if cost > 10 {
                        self.bad = true;
                    }
                    self.child(cost);
                }
                _ => (),
            }
        }
    }
    let mut sink = Sink::default();
    Parser::new(header.chars())
        .load(&mut sink, false)
        .map_err(|_| "prompt-metadata-budget-exceeded")?;
    if sink.bad {
        return Err("prompt-metadata-budget-exceeded");
    }
    let docs = YamlLoader::load_from_str(header).map_err(|_| "prompt-metadata-budget-exceeded")?;
    if docs.len() != 1 {
        return Err("prompt-metadata-budget-exceeded");
    }
    match &docs[0]["description"] {
        Yaml::String(value) => {
            let mut units = 0;
            Ok(Some(
                value
                    .chars()
                    .take_while(|c| {
                        units += c.len_utf16();
                        units <= 1000
                    })
                    .collect(),
            ))
        }
        _ => Ok(None),
    }
}

/// Exact request fields that bind a listed source; model IDs are deliberately absent.
pub struct PromptIdentity<'a> {
    pub workspace_root: &'a str,
    pub driver_id: &'a str,
    pub harness_id: &'a str,
    pub connection_id: &'a str,
    pub model_connection_id: Option<&'a str>,
    pub native_account_ref: Option<&'a str>,
    pub harness_version: Option<&'a str>,
}
fn safe_prompt_directory(home: &std::path::Path) -> Result<std::path::PathBuf, &'static str> {
    let home = std::fs::canonicalize(home).map_err(|_| "prompt-directory-unavailable")?;
    let path = home.join("prompts");
    let meta = std::fs::symlink_metadata(&path).map_err(|_| "prompt-directory-unavailable")?;
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return Err("prompt-directory-unavailable");
    }
    if codevalanche_platform::paths::is_reparse(&meta) {
        return Err("prompt-directory-unavailable");
    }
    if std::fs::canonicalize(&path).map_err(|_| "prompt-directory-unavailable")? != path {
        return Err("prompt-directory-unavailable");
    }
    Ok(path)
}
fn source_stamp(file: &std::fs::File) -> Result<serde_json::Value, &'static str> {
    codevalanche_projects::fs::node_stat_stamp(file).map_err(|_| "prompt-source-changed")
}
fn stamp_path(path: &std::path::Path) -> Result<serde_json::Value, &'static str> {
    let file = std::fs::File::open(path).map_err(|_| "prompt-source-changed")?;
    source_stamp(&file)
}
fn source_id(
    input: &PromptIdentity<'_>,
    scope: &str,
    file: &std::path::Path,
    stamp: &serde_json::Value,
) -> String {
    use sha2::{Digest, Sha256};
    let path = file.to_string_lossy();
    let path = path.strip_prefix(r"\\?\").unwrap_or(&path);
    let path_hash = format!("{:x}", Sha256::digest(path.as_bytes()));
    let value = serde_json::json!([
        input.workspace_root,
        input.driver_id,
        input.harness_id,
        input.connection_id,
        input.model_connection_id,
        input.native_account_ref,
        input.harness_version,
        scope,
        path_hash,
        stamp
    ]);
    format!(
        "{:x}",
        Sha256::digest(codevalanche_projects::fs::json_stringify(&value, false).as_bytes())
    )
}
/// List bounded metadata only; prompt bodies are opened only on explicit expansion.
pub fn list_custom_prompts(
    input: &PromptIdentity<'_>,
    home: &std::path::Path,
    scope: &str,
) -> Result<(Vec<serde_json::Value>, Vec<String>), &'static str> {
    let Ok(directory) = safe_prompt_directory(home) else {
        return Ok((Vec::new(), Vec::new()));
    };
    let entries = std::fs::read_dir(&directory).map_err(|_| "prompt-directory-unavailable")?;
    let start = std::time::Instant::now();
    let mut budget = 65_536usize;
    let mut count = 0;
    let mut commands = Vec::new();
    let mut limitations = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|_| "prompt-directory-unavailable")?;
        count += 1;
        if count > 128
            || commands.len() >= 50
            || budget == 0
            || start.elapsed() >= std::time::Duration::from_secs(1)
        {
            if !limitations.contains(&"prompt-catalog-truncated".to_owned()) {
                limitations.push("prompt-catalog-truncated".into());
            }
            break;
        }
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if !name.ends_with(".md") {
            continue;
        }
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if !kind.is_file() || kind.is_symlink() {
            continue;
        }
        let stem = &name[..name.len() - 3];
        if stem.is_empty()
            || stem.chars().count() > 110
            || name
                .chars()
                .any(|c| c <= '\u{1f}' || c.is_whitespace() || c == '/' || c == '\\')
        {
            if !limitations.contains(&"unsupported-prompt-name".to_owned()) {
                limitations.push("unsupported-prompt-name".into());
            }
            continue;
        }
        let path = directory.join(&name);
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_file() || meta.file_type().is_symlink() {
            continue;
        }
        if codevalanche_platform::paths::is_reparse(&meta) {
            continue;
        }
        let Ok(stamp) = stamp_path(&path) else {
            continue;
        };
        let description = match read_prompt_prefix(&path, &stamp, &mut budget, start) {
            Ok(d) => d,
            Err(_) => {
                if !limitations.contains(&"prompt-metadata-budget-exceeded".to_owned()) {
                    limitations.push("prompt-metadata-budget-exceeded".into());
                }
                None
            }
        };
        let id = source_id(input, scope, &path, &stamp);
        let delivery = if meta.len() > 1_048_576 {
            serde_json::json!({"kind":"unsupported","reason":"prompt-size-limit"})
        } else {
            serde_json::json!({"kind":"prompt","sourceId":id})
        };
        commands.push(serde_json::json!({"name":format!("prompts:{stem}"),"description":description,"provenance":"codex-custom-prompt","delivery":delivery}));
    }
    Ok((commands, limitations))
}
fn read_prompt_prefix(
    path: &std::path::Path,
    expected: &serde_json::Value,
    budget: &mut usize,
    start: std::time::Instant,
) -> Result<Option<String>, &'static str> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path).map_err(|_| "prompt-source-changed")?;
    if &source_stamp(&file)? != expected {
        return Err("prompt-source-changed");
    }
    let mut prefix = [0u8; 5];
    let read = file
        .read(&mut prefix)
        .map_err(|_| "prompt-source-changed")?;
    *budget = budget.saturating_sub(read);
    let first = &prefix[..read];
    let start_len = if first.starts_with(b"---\r\n") {
        5
    } else if first.starts_with(b"---\n") {
        4
    } else {
        return Ok(None);
    };
    let mut bytes = first[..start_len].to_vec();
    file.seek(SeekFrom::Start(start_len as u64))
        .map_err(|_| "prompt-source-changed")?;
    let mut collected = 0;
    while collected < 8192 && *budget > 0 && start.elapsed() < std::time::Duration::from_secs(1) {
        let mut one = [0u8; 1];
        if file.read(&mut one).map_err(|_| "prompt-source-changed")? == 0 {
            break;
        }
        bytes.push(one[0]);
        *budget -= 1;
        collected += 1;
        if one[0] == b'\n' {
            let line = bytes[..bytes.len() - 1]
                .rsplit(|b| *b == b'\n')
                .next()
                .unwrap_or(&[]);
            if String::from_utf8_lossy(line).trim() == "---" {
                return frontmatter_description(&String::from_utf8_lossy(&bytes));
            }
        }
    }
    Err("prompt-metadata-budget-exceeded")
}
/// Expand only the still-stat-bound source, rechecking the open file and path.
pub fn expand_custom_prompt(
    input: &PromptIdentity<'_>,
    home: &std::path::Path,
    scope: &str,
    command: &str,
    expected_id: &str,
    args: &str,
) -> Result<String, &'static str> {
    use std::io::Read;
    let name = command
        .strip_prefix("prompts:")
        .ok_or("prompt-invocation-invalid")?;
    if name.is_empty()
        || name.chars().count() > 110
        || name
            .chars()
            .any(|c| c <= '\u{1f}' || c.is_whitespace() || c == '/' || c == '\\')
        || args.encode_utf16().count() > 32768
    {
        return Err("prompt-invocation-invalid");
    }
    let directory = safe_prompt_directory(home)?;
    let path = directory.join(format!("{name}.md"));
    let meta = std::fs::symlink_metadata(&path).map_err(|_| "prompt-source-changed")?;
    let stamp = stamp_path(&path)?;
    let source = source_id(input, scope, &path, &stamp);
    if !meta.is_file()
        || meta.file_type().is_symlink()
        || meta.len() > 1_048_576
        || source.is_empty()
        || source != expected_id
    {
        return Err("prompt-source-changed");
    }
    if codevalanche_platform::paths::is_reparse(&meta) {
        return Err("prompt-source-changed");
    }
    let file = std::fs::File::open(&path).map_err(|_| "prompt-source-changed")?;
    if source_stamp(&file)? != stamp {
        return Err("prompt-source-changed");
    }
    let mut bytes = Vec::new();
    (&file)
        .take(1_048_577)
        .read_to_end(&mut bytes)
        .map_err(|_| "prompt-source-changed")?;
    if bytes.len() > 1_048_576 || source_stamp(&file)? != stamp || stamp_path(&path)? != stamp {
        return Err("prompt-source-changed");
    }
    let text = std::str::from_utf8(&bytes).map_err(|_| "prompt-encoding-invalid")?;
    let body = if text.starts_with("---\n") || text.starts_with("---\r\n") {
        let rest = text.split_once('\n').unwrap().1;
        let mut offset = text.len() - rest.len();
        let mut end = None;
        for line in rest.split_inclusive('\n') {
            offset += line.len();
            if line.trim_end_matches(['\r', '\n']) == "---" {
                end = Some(offset);
                break;
            }
        }
        end.map(|i| &text[i..]).unwrap_or(text)
    } else {
        text
    };
    expand_body(body, args, 1_048_576)
}
