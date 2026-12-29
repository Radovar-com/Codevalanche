//! Persisted raw-output masking; patterns and tagged HMACs follow the desktop journal.
use crate::encoding::{hash, hex, hmac};
use fancy_regex::Regex;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex, OnceLock, Weak};
#[path = "masking_failure.rs"]
mod failure;

const PATTERNS: &[&str] = &[
    // Index 0 is the PEM private key. Its body is found by `private_key_blocks`
    // (a backreference made the old single pattern exceed the backtracking
    // limit on a text with ~100 headers and no END, which failed every
    // journal compaction: VITEZA 2, 8 Nov 2026). This entry only finds headers.
    r"-----BEGIN ((?:[A-Z]+ )*)PRIVATE KEY-----",
    r"(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])",
    r"(?i)(?<![A-Za-z0-9_])(bearer)(\s+)([A-Za-z0-9._~+/-]{16,}=*)(?![A-Za-z0-9._~+/=-])",
    r#"(?i)("(?:[A-Za-z0-9_.-]*(?:password|passwd|passphrase)|pwd)")(\s*:\s*)"((?:[^"\\\n]|\\[^\n]){1,4096})""#,
    r#"(?i)(\\"(?:[A-Za-z0-9_.-]*(?:password|passwd|passphrase)|pwd)\\")(\s*:\s*)\\"([^"\\\n]{1,4096})\\""#,
    // The look-behind `(?<![A-Za-z0-9])` is a consumed boundary (group 1)
    // instead: without it the pattern runs in linear time. With it, a long
    // run of `[A-Za-z0-9_.-]` in a text that also says "password" was
    // quadratic (60 kB of base64url took 16 s on every append).
    r#"(?i)(^|[^A-Za-z0-9])([A-Za-z0-9_.-]*(?:password|passwd|passphrase))(\s*=\s*)([^\s"'`\\&;,<>()\[\]{}]{3,4096})"#,
    r"(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])",
    r"(?<![A-Za-z0-9_])(gh[pousr]_)[A-Za-z0-9]{36,255}(?![A-Za-z0-9_])",
    r"(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{40,255}(?![A-Za-z0-9_])",
    r"(?<![A-Za-z0-9_-])glpat-[A-Za-z0-9_-]{20,255}(?![A-Za-z0-9_-])",
    r"(?<![A-Za-z0-9-])(xox[abposr]-)[A-Za-z0-9-]{10,255}(?![A-Za-z0-9-])",
    r"(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])",
    r"(?<![A-Z0-9])(AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])",
    // The password of a URL (`https://user:PAT@host`, `postgres://u:p@db`):
    // such a secret carries no vendor prefix any other pattern knows.
    r"(?i)((?:\b|[^\x00-\x7F])[a-z][a-z0-9+.-]{1,20}://[^\s/:@]{1,256}:)([^\s/@]{3,4096})(@)",
];
/// Texts longer than this are masked with [`LARGE_TEXT_BACKTRACK_LIMIT`].
///
/// Owner, 8 Nov 2026 (1.1.36, after VITEZA 2): fancy-regex counts its
/// backtracking steps over a whole search, and its default (1,000,000) is
/// spent by any look-behind pattern on a long text even with no match. Three
/// `stream_json` evidence texts of 0.55, 0.88 and 1.2 MB on the reference system
/// still failed every hourly compaction (the AKIA/ASIA pattern alone on two
/// of them), so the journal stayed at 359 MB and the app at 4 GB. Every
/// pattern's repetition is bounded, so the work stays linear in the text;
/// only the budget has to grow with it.
pub const LARGE_TEXT_BYTES: usize = 64 * 1024;
pub const LARGE_TEXT_BACKTRACK_LIMIT: usize = 4_000_000_000;
/// Every pattern, each compiled by the first text that can match it. The four
/// for passwords and addresses take most of the time and memory, and the first
/// text with an address (often a permission request) waited for all of them.
struct Compiled {
    limit: Option<usize>,
    slots: [OnceLock<Result<Regex, String>>; PATTERNS.len()],
    named: OnceLock<Result<Regex, String>>,
}
impl Compiled {
    fn new(limit: Option<usize>) -> Self {
        Self { limit, slots: [const { OnceLock::new() }; PATTERNS.len()], named: OnceLock::new() }
    }
    fn get(&self, i: usize) -> Result<&Regex, String> {
        let (slot, pattern) = self.slots.get(i).zip(PATTERNS.get(i)).ok_or("journal_mask_pattern_unknown")?;
        self.once(slot, pattern)
    }
    fn named(&self) -> Result<&Regex, String> {
        self.once(&self.named, failure::NAMED)
    }
    fn once<'a>(&self, slot: &'a OnceLock<Result<Regex, String>>, pattern: &str) -> Result<&'a Regex, String> {
        slot.get_or_init(|| {
            let mut builder = fancy_regex::RegexBuilder::new(pattern);
            if let Some(limit) = self.limit {
                builder.backtrack_limit(limit);
            }
            builder.build().map_err(|e| e.to_string())
        }).as_ref().map_err(Clone::clone)
    }
    #[cfg(test)]
    fn ready(&self) -> Vec<usize> {
        (0..PATTERNS.len()).filter(|i| self.slots[*i].get().is_some()).collect()
    }
}
/// An archive pass can need both compiled sets even if ordinary appends
/// never need either. Share with concurrent users, but let the last owning
/// verifier release archive-only patterns when its pass ends.
#[derive(Default)]
pub(crate) struct Patterns {
    small: OnceLock<Arc<Compiled>>,
    large: OnceLock<Arc<Compiled>>,
}
static APPENDS: Patterns = Patterns { small: OnceLock::new(), large: OnceLock::new() };

impl Patterns {
    fn for_text(&self, len: usize) -> &Compiled {
        static SMALL: Mutex<Weak<Compiled>> = Mutex::new(Weak::new());
        static LARGE: Mutex<Weak<Compiled>> = Mutex::new(Weak::new());
        let (slot, shared, limit) = if len <= LARGE_TEXT_BYTES {
            (&self.small, &SMALL, None)
        } else {
            (&self.large, &LARGE, Some(LARGE_TEXT_BACKTRACK_LIMIT))
        };
        slot.get_or_init(|| {
            let mut weak = shared.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(existing) = weak.upgrade() {
                return existing;
            }
            let patterns = Arc::new(Compiled::new(limit));
            *weak = Arc::downgrade(&patterns);
            patterns
        })
    }
}

#[cfg(test)]
fn patterns() -> &'static Compiled {
    APPENDS.for_text(0)
}
fn masked(s: &str) -> bool {
    s.starts_with("…[masked·") || s.starts_with("[masked·")
}
fn digits(s: &str) -> bool {
    s.bytes().any(|b| b.is_ascii_digit())
}
fn placeholder(s: &str) -> bool {
    matches!(s.as_bytes().first(), Some(b'$' | b'%' | b'<' | b'*' | b'{'))
        || [
            "true",
            "false",
            "null",
            "none",
            "undefined",
            "required",
            "optional",
        ]
        .contains(&s.to_ascii_lowercase().as_str())
}
/// A pattern that gave up (fancy-regex's backtracking limit) is this code.
fn pattern_limit<T>(result: Result<T, fancy_regex::Error>) -> Result<T, String> {
    result.map_err(|_| "journal_mask_pattern_limit".to_owned())
}
/// The PEM private-key mask, as the old single pattern
/// `(BEGIN L PRIVATE KEY)([\s\S]{16,16384}?)(END L PRIVATE KEY)` matched it:
/// leftmost header first, the nearest END with the SAME label whose body is
/// 16 to 16 384 characters, and a header without one is passed over. Linear
/// in the text: each header looks at most 16 384 characters ahead.
fn mask_private_keys(
    text: &str,
    header: &Regex,
    tag: &dyn Fn(&str) -> String,
) -> Result<String, String> {
    const MIN_BODY_CHARS: usize = 16;
    const MAX_BODY_CHARS: usize = 16384;
    let mut out = String::with_capacity(text.len());
    let mut copied = 0;
    let mut from = 0;
    while from <= text.len() {
        let Some(found) = pattern_limit(header.captures_from_pos(text, from))? else {
            break;
        };
        let whole = found.get(0).ok_or("journal_mask_match_missing")?;
        let label = found.get(1).map(|m| m.as_str()).unwrap_or("");
        let body_start = whole.end();
        let end_marker = format!("-----END {label}PRIVATE KEY-----");
        let rest = &text[body_start..];
        // The END may start after the 16th body character and no later than
        // the 16 384th; `nth` gives the byte offset just past that character.
        let end = rest
            .char_indices()
            .nth(MIN_BODY_CHARS)
            .and_then(|(min_at, _)| {
                let max_at = rest
                    .char_indices()
                    .nth(MAX_BODY_CHARS)
                    .map_or(rest.len(), |(at, _)| at);
                let window_end = (max_at + end_marker.len()).min(rest.len());
                rest.get(min_at..window_end)?
                    .find(&end_marker)
                    .map(|at| at + min_at)
            });
        match end {
            Some(body_len) => {
                let body = &rest[..body_len];
                let block_end = body_start + body_len + end_marker.len();
                out.push_str(&text[copied..whole.start()]);
                if masked(body) {
                    out.push_str(&text[whole.start()..block_end]);
                } else {
                    out.push_str(whole.as_str());
                    out.push_str(&tag(body));
                    out.push_str(&end_marker);
                }
                copied = block_end;
                from = block_end;
            }
            None => {
                // As the old pattern did: try the next start position.
                from = whole.start()
                    + text[whole.start()..]
                        .chars()
                        .next()
                        .map_or(1, char::len_utf8);
            }
        }
    }
    out.push_str(&text[copied..]);
    Ok(out)
}
/// Whether the quoted-password patterns can match; `lower` has ASCII letters
/// only lowered. They also take `ſ` for an `s`.
fn names_a_password(lower: &str) -> bool {
    ["password", "passwd", "passphrase", "pwd", "ſ"].iter().any(|s| lower.contains(s))
}
/// Node's cheap gate (`TRIGGER`): a text with none of these is left exactly
/// as it is, so a pattern no trigger names (`"pwd": "…"`) never runs alone.
fn triggered(text: &str) -> Result<bool, String> {
    static RE: OnceLock<Result<Regex, String>> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)eyJ|bearer|passw|passphrase|sk-|gh[pousr]_|github_pat_|AKIA|ASIA|AIza|xox[abposr]-|glpat-|PRIVATE KEY|://")
            .map_err(|e| e.to_string())
    })
    .as_ref()
    .map_err(Clone::clone)?
    .is_match(text)
    .map_err(|_| "journal_mask_pattern_limit".to_owned())
}
pub fn mask_text(text: &str, secret: &str) -> Result<String, String> {
    let masked = mask_text_with(text, secret, &APPENDS)?;
    Ok(mask_vendor_shapes(masked, secret))
}
/// What is written now is also masked by the shared list of vendor keys
/// (`contracts/redaction/shapes.json`), so a vendor added there is not left
/// clear here. A compaction of older lines keeps to the patterns above.
fn mask_vendor_shapes(text: String, secret: &str) -> String {
    if !codevalanche_redaction::has_trigger(&text) {
        return text;
    }
    let found = codevalanche_redaction::find(&text);
    if found.is_empty() {
        return text;
    }
    let tag = tagger(secret);
    let (mut out, mut end) = (String::with_capacity(text.len()), 0);
    for token in found {
        out.push_str(&text[end..token.start + token.prefix_len]);
        out.push_str(&tag(&text[token.start..token.end]));
        end = token.end;
    }
    out.push_str(&text[end..]);
    out
}
fn tagger(secret: &str) -> impl Fn(&str) -> String {
    let key = hmac(secret.as_bytes(), b"codevalanche-journal-secret-mask-v1");
    move |s| format!("…[masked·{}]", &hex(&hmac(&key, s.as_bytes()))[..8])
}
fn mask_text_with(text: &str, secret: &str, patterns: &Patterns) -> Result<String, String> {
    mask_text_by(text, secret, patterns, true)
}
/// An answer the agent's stream already hid by what stands around a value
/// (`password =`, `Bearer`, an address). The patterns here for those know no
/// code: `password = request.form.password` in a finished answer was damaged.
/// Only what is a key by its own shape is masked once more.
fn mask_answer(text: &str, secret: &str) -> Result<String, String> {
    let masked = mask_text_by(text, secret, &APPENDS, false)?;
    Ok(mask_vendor_shapes(masked, secret))
}
fn mask_text_by(text: &str, secret: &str, patterns: &Patterns, by_name: bool) -> Result<String, String> {
    if text.is_empty() || !triggered(text)? {
        return Ok(text.to_owned());
    }
    let tag = tagger(secret);
    let mut out = text.to_owned();
    let patterns = patterns.for_text(text.len());
    for i in 0..PATTERNS.len() {
        if !by_name && matches!(i, 2..=5 | 13) {
            continue;
        }
        let lower = out.to_ascii_lowercase();
        let relevant = match i {
            0 => out.contains("PRIVATE KEY"),
            1 => out.contains("eyJ"),
            2 => lower.contains("bearer"),
            3 => out.contains('"') && names_a_password(&lower),
            4 => out.contains("\\\"") && names_a_password(&lower),
            5 => ["password", "passwd", "passphrase"]
                .iter()
                .any(|s| lower.contains(s)),
            6 => out.contains("sk-"),
            7 => ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"]
                .iter()
                .any(|s| out.contains(s)),
            8 => out.contains("github_pat_"),
            9 => out.contains("glpat-"),
            10 => out.contains("xox"),
            11 => out.contains("AIza"),
            12 => out.contains("AKIA") || out.contains("ASIA"),
            13 => out.contains("://") && out.contains('@'),
            _ => false,
        };
        if !relevant {
            continue;
        }
        let re = patterns.get(i)?;
        if i == 0 {
            out = mask_private_keys(&out, re, &tag)?;
            continue;
        }
        let mut next = String::new();
        let mut end = 0;
        for capture in re.captures_iter(&out) {
            let c = capture.map_err(|_| "journal_mask_pattern_limit".to_owned())?;
            let m = c.get(0).ok_or("journal_mask_match_missing")?;
            let g = |n| c.get(n).map(|m| m.as_str()).unwrap_or("");
            let replacement = match i {
                1 => {
                    if m.as_str().len() > 16384 {
                        m.as_str().to_owned()
                    } else {
                        format!("eyJ{}", tag(m.as_str()))
                    }
                }
                2 => {
                    if !digits(g(3)) || g(3).len() > 16384 {
                        m.as_str().to_owned()
                    } else {
                        format!("{}{}{}", g(1), g(2), tag(g(3)))
                    }
                }
                3 | 4 => {
                    if masked(g(3)) {
                        m.as_str().to_owned()
                    } else {
                        let q = if i == 3 { "\"" } else { "\\\"" };
                        format!("{}{}{q}{}{q}", g(1), g(2), tag(g(3)))
                    }
                }
                5 => {
                    if masked(g(4)) || g(4).starts_with('…') || placeholder(g(4)) {
                        m.as_str().to_owned()
                    } else {
                        format!("{}{}{}{}", g(1), g(2), g(3), tag(g(4)))
                    }
                }
                6 => {
                    if !digits(m.as_str()) || m.as_str().len() > 16384 {
                        m.as_str().to_owned()
                    } else {
                        format!("sk-{}", tag(m.as_str()))
                    }
                }
                7 | 10 | 12 => format!("{}{}", g(1), tag(m.as_str())),
                8 => format!("github_pat_{}", tag(m.as_str())),
                9 => format!("glpat-{}", tag(m.as_str())),
                11 => format!("AIza{}", tag(m.as_str())),
                13 => {
                    if masked(g(2)) || placeholder(g(2)) {
                        m.as_str().to_owned()
                    } else {
                        format!("{}{}{}", g(1), tag(g(2)), g(3))
                    }
                }
                _ => return Err("journal_mask_pattern_unknown".into()),
            };
            next.push_str(&out[end..m.start()]);
            next.push_str(&replacement);
            end = m.end();
        }
        next.push_str(&out[end..]);
        out = next;
    }
    Ok(out)
}
pub fn mask_event(value: &Value, secret: &str) -> Result<Value, String> {
    let mut out = mask_event_by(value, &|text| mask_text(text, secret))?;
    // Copies of what an agent or its protocol said, kept for explaining a run
    // and read back by nothing: written masked too.
    if value["kind"] == "evidence.added"
        && matches!(value["payload"]["kind"].as_str(), Some("native_event" | "native_tool_request" | "diagnostic"))
    {
        if let Some(content) = value["payload"]["content"].as_str() {
            out["payload"]["content"] = json!(mask_text(content, secret)?);
        }
    }
    // The final answer is masked where the agent's stream ends; here it is once
    // more, whatever way it came to the journal.
    for field in ["assistantMessage", "assistantTranscript"] {
        if let Some(answer) = value["payload"]["output"][field].as_str() {
            out["payload"]["output"][field] = json!(mask_answer(answer, secret)?);
        }
    }
    // What a failure says can quote what the provider answered. An error made
    // from plain words carries them as its code too, and the run's reason.
    // Here a secret is also known by the name before it.
    if matches!(value["kind"].as_str(), Some("tool.failed" | "run.failed")) {
        for field in ["error", "reason"] {
            if let Some(said) = out["payload"].get_mut(field) {
                mask_strings(said, secret)?;
            }
        }
    }
    Ok(out)
}
fn mask_strings(value: &mut Value, secret: &str) -> Result<(), String> {
    match value {
        Value::String(text) => *text = mask_text(&failure::mask_named(text, secret)?, secret)?,
        Value::Array(items) => items.iter_mut().try_for_each(|item| mask_strings(item, secret))?,
        Value::Object(fields) => fields.values_mut().try_for_each(|item| mask_strings(item, secret))?,
        _ => {}
    }
    Ok(())
}
pub(crate) fn mask_event_with(value: &Value, secret: &str, patterns: &Patterns) -> Result<Value, String> {
    mask_event_by(value, &|text| mask_text_with(text, secret, patterns))
}
fn mask_event_by(value: &Value, mask: &dyn Fn(&str) -> Result<String, String>) -> Result<Value, String> {
    let kind = value["kind"].as_str().unwrap_or("");
    let mut out = value.clone();
    if codevalanche_projects_lead::canonical::is_control_kind(kind) {
        // `maskCodevalancheProjectsControlEvent`: the keyed mask over the
        // record data's canonical JSON (the provider redaction ran before).
        if let Some(data) = value["payload"].get("data").filter(|d| d.is_object()) {
            let encoded = codevalanche_projects_lead::canonical::canonical_json(data)?;
            let masked = mask(&encoded)?;
            if masked != encoded {
                out["payload"]["data"] = serde_json::from_str(&masked).map_err(|e| e.to_string())?;
            }
        }
    } else if kind == "tool.stdout" || kind == "tool.stderr" {
        if let Some(chunk) = value["payload"]["chunk"].as_str() {
            out["payload"]["chunk"] = json!(mask(chunk)?);
        }
    } else if kind == "evidence.added" {
        let p = &value["payload"];
        let k = p["kind"].as_str().unwrap_or("");
        if (k == "diff" || k == "artifact") && p["contentMasked"] != true {
            if let Some(content) = p["content"].as_str() {
                let changed = mask(content)?;
                if changed != content {
                    out["payload"]["content"] = json!(changed);
                    out["payload"]["contentMasked"] = json!(true);
                    out["payload"]["contentSha256"] = json!(hash(content));
                    if let Some(line) = p["line"].as_str() {
                        out["payload"]["line"] = json!(mask(line)?);
                    }
                }
            }
        } else if k == "summary" || k == "stream_json" {
            for field in ["content", "line"] {
                if let Some(s) = p[field].as_str() {
                    out["payload"][field] = json!(mask(s)?);
                }
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod url_userinfo_tests {
    use super::mask_text;

    /// Security audit 7 Nov 2026: a password in a URL (`scheme://user:pass@host`)
    /// had no pattern, so `git clone https://alice:<PAT>@dev.azure.com/...`,
    /// Bitbucket app passwords or `postgres://u:p@db` reached the journal in
    /// clear: they carry no vendor prefix any other pattern recognises.
    #[test]
    fn a_url_password_is_masked_in_the_journal() {
        for (line, secret) in [
            ("git clone https://alice:q7Zt2mWk9xLp4RvB8nCd@dev.azure.com/org/_git/repo", "q7Zt2mWk9xLp4RvB8nCd"),
            ("DATABASE_URL=postgres://app:s3cr3t-Pa55@db.internal:5432/main", "s3cr3t-Pa55"),
            ("fetch failed for HTTPS://bot:Zx9!kQ2@example.com/x", "Zx9!kQ2"),
        ] {
            let masked = mask_text(line, "journal-key").unwrap();
            assert!(!masked.contains(secret), "{line} -> {masked}");
            assert!(masked.contains("…[masked·"), "{masked}");
        }
        // The user name, host and path stay readable; a re-mask is stable.
        let once = mask_text("https://alice:q7Zt2mWk9xLp4RvB8nCd@dev.azure.com/org", "k").unwrap();
        assert!(once.starts_with("https://alice:…[masked·") && once.ends_with("@dev.azure.com/org"), "{once}");
        assert_eq!(mask_text(&once, "k").unwrap(), once);
    }

    #[test]
    fn urls_without_a_password_are_left_alone() {
        for line in [
            "https://github.com/org/repo",
            "ssh://git@github.com/org/repo.git",
            "https://user:${TOKEN}@example.com/x",
            "http://localhost:3000/api",
            "mailto:someone@example.com",
        ] {
            assert_eq!(mask_text(line, "k").unwrap(), line);
        }
    }
}

#[cfg(test)]
mod viteza_tests {
    //! VITEZA 2 (8 Nov 2026): the PEM and `password=` masks were rewritten so
    //! they can no longer fail (backtracking limit) or go quadratic. These
    //! prove the masked text is exactly what the old patterns produced.
    use super::{mask_private_keys, mask_text, masked, patterns, placeholder};
    use fancy_regex::Regex;

    const OLD_PRIVATE_KEY: &str = r"(-----BEGIN ((?:[A-Z]+ )*)PRIVATE KEY-----)([\s\S]{16,16384}?)(-----END \2PRIVATE KEY-----)";
    const OLD_PASSWORD: &str = r#"(?i)(?<![A-Za-z0-9])([A-Za-z0-9_.-]*(?:password|passwd|passphrase))(\s*=\s*)([^\s"'`\\&;,<>()\[\]{}]{3,4096})"#;

    fn tag(s: &str) -> String {
        format!("…[masked·{}]", &crate::encoding::hash(s)[..8])
    }
    fn old_private_keys(text: &str) -> String {
        let re = Regex::new(OLD_PRIVATE_KEY).unwrap();
        let mut out = String::new();
        let mut end = 0;
        for c in re.captures_iter(text) {
            let c = c.unwrap();
            let m = c.get(0).unwrap();
            let g = |n| c.get(n).map(|m| m.as_str()).unwrap_or("");
            let replacement = if masked(g(3)) {
                m.as_str().to_owned()
            } else {
                format!("{}{}{}", g(1), tag(g(3)), g(4))
            };
            out.push_str(&text[end..m.start()]);
            out.push_str(&replacement);
            end = m.end();
        }
        out.push_str(&text[end..]);
        out
    }
    fn passwords(text: &str, re: &Regex, value_group: usize) -> String {
        let mut out = String::new();
        let mut end = 0;
        for c in re.captures_iter(text) {
            let c = c.unwrap();
            let m = c.get(0).unwrap();
            let g = |n: usize| c.get(n).map(|m| m.as_str()).unwrap_or("");
            let value = g(value_group);
            let replacement = if masked(value) || value.starts_with('…') || placeholder(value) {
                m.as_str().to_owned()
            } else {
                let mut kept = String::new();
                for n in 1..value_group {
                    kept.push_str(g(n));
                }
                format!("{kept}{}", tag(value))
            };
            out.push_str(&text[end..m.start()]);
            out.push_str(&replacement);
            end = m.end();
        }
        out.push_str(&text[end..]);
        out
    }

    fn pem(label: &str, body: &str) -> String {
        format!("-----BEGIN {label}PRIVATE KEY-----{body}-----END {label}PRIVATE KEY-----")
    }

    #[test]
    fn private_keys_are_masked_exactly_as_before() {
        let body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nabcdefgh";
        let long = "Q".repeat(16384);
        let too_long = "Q".repeat(16385);
        let cases = vec![
            pem("", body),
            pem("RSA ", body),
            pem("EC ", body),
            pem("ENCRYPTED ", body),
            format!("before {} middle {} after", pem("RSA ", body), pem("", "0123456789abcdefXYZ")),
            pem("", "short"),
            pem("", "0123456789abcdef"),
            pem("", &long),
            pem("", &too_long),
            format!("-----BEGIN RSA PRIVATE KEY-----{body}-----END EC PRIVATE KEY-----"),
            format!("-----BEGIN RSA PRIVATE KEY-----{body}-----END EC PRIVATE KEY-----{body}-----END RSA PRIVATE KEY-----"),
            format!("-----BEGIN PRIVATE KEY-----{}", pem("", body)),
            format!("------BEGIN PRIVATE KEY-----{body}-----END PRIVATE KEY-----"),
            pem("", "ăîșțâ ünïcödé body with ✓ marks"),
            pem("", "…[masked·0123abcd] and more text"),
            "no key here at all".to_owned(),
            "-----BEGIN PRIVATE KEY----- and never an end".to_owned(),
        ];
        let header = patterns().get(0).unwrap();
        for text in cases {
            assert_eq!(
                mask_private_keys(&text, header, &tag).unwrap(),
                old_private_keys(&text),
                "{text:.80}"
            );
        }
    }

    #[test]
    fn many_headers_without_an_end_no_longer_fail_the_mask() {
        // The old pattern returned journal_mask_pattern_limit here, which made
        // every hourly journal compaction fail since 5 Nov.
        let text = format!("-----BEGIN PRIVATE KEY-----{}", "x".repeat(200)).repeat(300);
        assert!(Regex::new(OLD_PRIVATE_KEY)
            .unwrap()
            .captures_iter(&text)
            .any(|c| c.is_err()));
        let started = std::time::Instant::now();
        assert_eq!(mask_text(&text, "journal-key").unwrap(), text);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "{:?}",
            started.elapsed()
        );
        // A real key after all those headers is still masked.
        let with_key = format!("{text}{}", pem("", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC"));
        assert!(!mask_text(&with_key, "journal-key")
            .unwrap()
            .contains("MIIEvQIBADANBgkqhkiG9w0BAQEFAASC"));
    }

    #[test]
    fn passwords_are_masked_exactly_as_before() {
        let old = Regex::new(OLD_PASSWORD).unwrap();
        let new = patterns().get(5).unwrap();
        for text in [
            "password=hunter22",
            "DB_PASSWORD = s3cr3t-value; next",
            "x_password=abc123",
            "mypassword=abc123 and PASSWD=xyz789",
            "user.passphrase=correct-horse",
            "export PGPASSWORD=Zq9xx",
            "password=a1b;password=c2d",
            "password=$SECRET and password=<redacted> and password=true",
            "password=…[masked·0123abcd]",
            "line one\npassword=n3wl1ne\n",
            "a password=x9 (too short) password=ok123",
            "9password=abc123",
            "-password=abc123",
            "pass=1234567",
            "pässword=abc1234 ünïcode password=ăîș123",
            "foo.password=bar baz qux",
        ] {
            assert_eq!(passwords(text, new, 4), passwords(text, &old, 3), "{text}");
        }
    }

    #[test]
    fn a_long_run_in_a_password_text_is_no_longer_quadratic() {
        // 60 kB of base64url in a text that also says "password" took 16 s on
        // every append before (release build).
        let blob: String = (0..60_000)
            .map(|i| ["A", "b", "-", "_", "9"][i % 5])
            .collect();
        let text = format!("{{\"password\": \"x\"}} {blob} password=Secret123");
        let started = std::time::Instant::now();
        let out = mask_text(&text, "journal-key").unwrap();
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "{:?}",
            started.elapsed()
        );
        assert!(
            !out.contains("Secret123"),
            "the real password is still masked"
        );
    }
}

#[cfg(test)]
mod large_text_tests {
    use super::{mask_text, PATTERNS};

    /// The three journal lines that still failed every compaction on the
    /// the reference system after VITEZA 2, rebuilt without their content: `stream_json`
    /// output of 0.55, 0.88 and 1.2 MB (agent JSON lines, file paths, a word
    /// that wakes the AKIA/ASIA pattern) with a real-looking key at the end.
    fn stream_json(bytes: usize) -> String {
        let mut text = String::from("{\"type\":\"system\",\"text\":\"ASIA region check\"}
");
        let mut n = 0;
        while text.len() < bytes {
            n += 1;
            text.push_str(&format!(
                "{{\"type\":\"assistant\",\"message\":{{\"content\":[{{\"type\":\"text\",\"text\":\"step {n}: read src/lib.rs, ran cargo test (ok), see https://docs.rs/serde\"}}]}}}}
"
            ));
        }
        text.push_str("aws_access_key_id = AKIAABCDEFGHIJKLMNOP
");
        text
    }

    #[test]
    fn the_owners_three_large_outputs_are_masked_instead_of_failing_the_compaction() {
        // The cause, kept visible: the default budget cannot scan such a text.
        let default = fancy_regex::Regex::new(PATTERNS[12]).unwrap();
        assert!(default.captures_iter(&stream_json(1_200_000)).any(|c| c.is_err()));
        for bytes in [550_000, 880_000, 1_220_000] {
            let text = stream_json(bytes);
            let started = std::time::Instant::now();
            let masked = mask_text(&text, "journal-key").expect("a large text is masked, not refused");
            assert!(!masked.contains("AKIAABCDEFGHIJKLMNOP"), "the key at the end is masked");
            assert!(masked.contains("https://docs.rs/serde"), "ordinary text stays");
            assert!(started.elapsed() < std::time::Duration::from_secs(10), "{bytes}: {:?}", started.elapsed());
        }
    }

    #[test]
    fn a_short_text_keeps_the_default_budget() {
        let masked = mask_text("key AKIAABCDEFGHIJKLMNOP", "k").unwrap();
        assert!(masked.starts_with("key AKIA…[masked·"), "{masked}");
    }
}

/// A compaction reads lines that are already on disk with the rule they were
/// written under: a mask added for new lines never changes them.
#[cfg(test)]
mod older_lines {
    use super::{mask_event, mask_event_with, Patterns};
    use serde_json::json;

    #[test]
    fn a_compaction_leaves_what_only_the_newer_masks_know() {
        let key = format!("{}{}", "xai-", "aB3xQ9mK2pL7vR4t".repeat(5));
        let known = format!("{}{}", "sk-", "aB3xQ9mK2pL7vR4t".repeat(3));
        let tool = |kind: &str, payload| json!({"v":1,"runId":"r","seq":3,"kind":kind,"payload":payload});
        let (chunk, answer) = (format!("API_KEY=plain {key}"), format!("answer {known}"));
        for event in [
            tool("tool.stdout", json!({"chunk": chunk})),
            tool("evidence.added", json!({"kind":"stream_json","content": chunk})),
            tool("evidence.added", json!({"kind":"native_event","content": answer})),
            tool("tool.requested", json!({"input":{"prompt": answer}})),
            tool("tool.failed", json!({"error":{"code":"refused","message": answer}})),
            tool("tool.resolved", json!({"output":{"assistantMessage": answer,"assistantTranscript": answer}})),
        ] {
            assert_eq!(mask_event_with(&event, "k", &Patterns::default()).unwrap(), event);
        }
        // What it always masked it still masks, the same way as a new line.
        let old = tool("tool.stdout", json!({"chunk": known}));
        let masked = mask_event_with(&old, "k", &Patterns::default()).unwrap();
        assert_ne!(masked, old);
        assert_eq!(masked, mask_event(&old, "k").unwrap());
        assert_eq!(mask_event_with(&masked, "k", &Patterns::default()).unwrap(), masked);
    }
}

/// The committed answer is what the person reads after the run ends.
#[cfg(test)]
mod finished_answers {
    use super::mask_event;
    use serde_json::json;

    #[test]
    fn code_in_a_finished_answer_stays_and_a_key_does_not() {
        let answered = |text: &str| {
            let event = json!({"v":1,"runId":"r","seq":3,"kind":"tool.resolved",
                "payload":{"output":{"assistantMessage":text,"assistantTranscript":text}}});
            let output = mask_event(&event, "k").unwrap()["payload"]["output"].clone();
            assert_eq!(output["assistantMessage"], output["assistantTranscript"]);
            output["assistantMessage"].as_str().unwrap().to_owned()
        };
        for code in [
            "password = request.form.password",
            "const password = process.env.DB_PASSWORD;",
            "password=os.environ.get('X')",
            "password = hash_password(raw)",
        ] {
            assert_eq!(answered(code), code);
        }
        for key in [format!("sk-{}", "aB3xQ9mK2pL7vR4t".repeat(3)), format!("ghp_{}", "aB3xQ9mK2pL7vR4t".repeat(3)),
            format!("xai-{}", "aB3xQ9mK2pL7vR4t".repeat(5))] {
            let shown = answered(&format!("use {key} here"));
            assert!(!shown.contains(&key[8..]) && shown.starts_with("use ") && shown.ends_with(" here"), "{shown}");
        }
    }
}

/// The first text of a kind waits only for the patterns it can match.
#[cfg(test)]
mod first_use {
    use super::{mask_text_with, Patterns, PATTERNS};

    #[test]
    fn an_address_alone_compiles_no_password_pattern() {
        let fresh = Patterns::default();
        let text = r#"{"command":"curl http://127.0.0.1:3000/a","note":"no key"}"#;
        // Its own set: the shared one may be filled by another test.
        let _ = fresh.large.set(std::sync::Arc::new(super::Compiled::new(None)));
        let _ = fresh.small.set(std::sync::Arc::new(super::Compiled::new(None)));
        assert_eq!(mask_text_with(text, "k", &fresh).unwrap(), text);
        assert_eq!(fresh.for_text(0).ready(), Vec::<usize>::new());
        let masked = mask_text_with("see https://user:s3cr3tvalue@host/a", "k", &fresh).unwrap();
        assert!(!masked.contains("s3cr3tvalue"), "{masked}");
        assert_eq!(fresh.for_text(0).ready(), [13]);
    }

    /// A pattern is passed over only when it cannot match: each one, run on
    /// its own, finds nothing in a text whose masked form is the text itself.
    #[test]
    fn a_pattern_passed_over_would_have_found_nothing() {
        let key = "aB3xQ9mK2pL7vR4t";
        let samples = [
            format!(r#"{{"password":"{key}"}} ://"#), format!(r#"{{\"passwd\":\"{key}\"}} ://"#),
            format!(r#"sk- "pwd":"{key}""#), format!(r#"sk- "PWD" : "{key}""#),
            format!("sk- \"pa\u{17f}\u{17f}word\":\"{key}\""), format!("PassPhrase = {key}"),
            format!("HTTPS://me:{key}@host"), format!("a://b c@d"), format!("Bearer {key}{key}"),
            format!("sk-{key}{key}"), format!("xoxb-{key}"), format!("AKIA{}", "A1B2C3D4E5F6G7H8"),
        ];
        for text in samples {
            let set = Patterns::default();
            let masked = mask_text_with(&text, "k", &set).unwrap();
            if masked != text { continue; }
            for i in 1..PATTERNS.len() {
                let found = set.for_text(0).get(i).unwrap().is_match(&text).unwrap();
                // Index 5 has always looked for the plain names only.
                assert!(!found || i == 5, "pattern {i} was passed over on {text}");
            }
        }
    }
}
