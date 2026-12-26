//! What is read from a checkout before its work is merged.
use super::*;

/// Content that is a key or token whatever the file is called.
pub fn secret_content(bytes: &[u8]) -> bool {
    let rules = &rules().secret_content;
    let text = String::from_utf8_lossy(bytes);
    if text.contains(rules.private_key_block.0.as_str()) && text.contains(rules.private_key_block.1.as_str()) {
        return true;
    }
    rules.tokens.iter().any(|token| {
        let ok = |c: char| match token.chars.as_str() {
            "upperDigit" => c.is_ascii_uppercase() || c.is_ascii_digit(),
            _ => c.is_ascii_alphanumeric() || c == '_' || c == '-',
        };
        text.match_indices(token.prefix.as_str()).any(|(at, _)| {
            let before = text[..at].chars().next_back();
            before.map_or(true, |c| !c.is_ascii_alphanumeric()) && text[at + token.prefix.len()..].chars().take_while(|c| ok(*c)).count() >= token.min
        })
    })
}

/// Conflict files are read in W before abort; links and oversized/binary
/// content get an honest unavailable preview rather than following outside W.
pub(crate) fn conflict_diffs(worktree: &Path, files: &[String]) -> Vec<Value> {
    use std::io::Read;
    files.iter().map(|path| {
        let file = worktree.join(path);
        let read = || -> Option<String> {
            let root = worktree.canonicalize().ok()?;
            if !file.canonicalize().ok()?.starts_with(&root) { return None; }
            let meta = std::fs::symlink_metadata(&file).ok()?;
            if !meta.file_type().is_file() || meta.len() > HELD_SIZE_BYTES { return None; }
            let mut bytes = Vec::new();
            std::fs::File::open(file).ok()?.take(HELD_SIZE_BYTES + 1).read_to_end(&mut bytes).ok()?;
            if bytes.len() as u64 > HELD_SIZE_BYTES || bytes.contains(&0) { return None; }
            String::from_utf8(bytes).ok()
        };
        match read() {
            Some(text) => {
                let total = text.lines().count();
                json!({"path":path,"text":text.lines().take(200).collect::<Vec<_>>().join("\n"),"remaining":total.saturating_sub(200),"unavailable":false})
            }
            None => json!({"path":path,"text":"","remaining":0,"unavailable":true}),
        }
    }).collect()
}

/// `*` matches any run of characters; nothing else is special.
pub(super) fn glob(pattern: &str, text: &str) -> bool {
    let (p, t): (Vec<char>, Vec<char>) = (pattern.chars().collect(), text.chars().collect());
    let (mut pi, mut ti, mut star, mut mark) = (0, 0, None, 0);
    while ti < t.len() {
        if pi < p.len() && p[pi] != '*' && p[pi] == t[ti] {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            mark = ti;
            pi += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            ti = mark;
        } else {
            return false;
        }
    }
    p[pi..].iter().all(|c| *c == '*')
}
