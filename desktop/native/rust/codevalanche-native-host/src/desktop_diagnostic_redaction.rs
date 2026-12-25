//! Exact diagnostic rewrite/scanner tables, executed with ECMAScript UCS-2
//! matching so lone UTF-16 units keep the same meaning as in the Node owner.
use crate::studio_app_ui_state::js_json::{self, JsValue};
use regress::{Match, Regex};
use serde_json::Value;
use std::sync::OnceLock;
const MAX_TEXT: usize = 256 * 1024;
struct Rule {
    regex: Regex,
    kind: String,
    multiline: bool,
    index: usize,
}
struct Tables {
    rewrite: Vec<Rule>,
    audit: Vec<Rule>,
    paths: Vec<(Regex, Vec<u16>)>,
    placeholder: Regex,
    counterfeit: Regex,
    valid: Regex,
    sensitive: Regex,
    content: Regex,
    content_safe: Regex,
}
// All reviewed patterns are ASCII. Expand their non-Unicode ignore-case
// alphabet explicitly: regress otherwise includes Kelvin/long-s in ranges,
// unlike ECMAScript's legacy Canonicalize rule.
fn ascii_icase(source: &str) -> String {
    assert!(
        source.is_ascii() && !source.contains("\\u") && !source.contains("\\x"),
        "legacy ignore-case compiler requires reviewed ASCII patterns"
    );
    let chars: Vec<char> = source.chars().collect();
    let mut out = String::new();
    let mut inside = false;
    let mut at = 0;
    while at < chars.len() {
        let c = chars[at];
        if c == '\\' && at + 1 < chars.len() {
            out.push(c);
            out.push(chars[at + 1]);
            at += 2;
            continue;
        }
        if c == '[' {
            inside = true;
            out.push(c);
        } else if c == ']' {
            inside = false;
            out.push(c);
        } else if c.is_ascii_alphabetic() {
            let other = |v: char| {
                if v.is_ascii_lowercase() {
                    v.to_ascii_uppercase()
                } else {
                    v.to_ascii_lowercase()
                }
            };
            if inside
                && at + 2 < chars.len()
                && chars[at + 1] == '-'
                && chars[at + 2].is_ascii_alphabetic()
            {
                out.push(c);
                out.push('-');
                out.push(chars[at + 2]);
                out.push(other(c));
                out.push('-');
                out.push(other(chars[at + 2]));
                at += 3;
                continue;
            }
            if inside {
                out.push(c);
                out.push(other(c));
            } else {
                out.push('[');
                out.push(c);
                out.push(other(c));
                out.push(']');
            }
        } else {
            out.push(c);
        }
        at += 1;
    }
    out
}
pub fn regex(source: &str, flags: &str) -> Regex {
    if flags.contains('i') && !flags.contains('u') {
        Regex::with_flags(&ascii_icase(source), flags.replace('i', "").as_str())
            .expect("generated legacy ECMAScript pattern")
    } else {
        Regex::with_flags(source, flags).expect("generated ECMAScript pattern")
    }
}
fn tables() -> &'static Tables {
    static TABLES: OnceLock<Tables> = OnceLock::new();
    TABLES.get_or_init(|| {
        let config: Value =
            serde_json::from_str(include_str!("desktop_diagnostic_redaction_rules.json"))
                .expect("generated rules");
        let rules = |key: &str| {
            config[key]
                .as_array()
                .unwrap()
                .iter()
                .enumerate()
                .map(|(index, r)| Rule {
                    regex: regex(r["source"].as_str().unwrap(), r["flags"].as_str().unwrap()),
                    kind: r["kind"].as_str().unwrap().to_owned(),
                    multiline: r["multiline"] == true,
                    index,
                })
                .collect()
        };
        Tables {
            rewrite: rules("rewrite"),
            audit: rules("audit"),
            paths: config["paths"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| {
                    (
                        regex(p["source"].as_str().unwrap(), p["flags"].as_str().unwrap()),
                        units(p["replacement"].as_str().unwrap()),
                    )
                })
                .collect(),
            placeholder: regex(config["placeholder"].as_str().unwrap(), "g"),
            counterfeit: regex(config["counterfeit"].as_str().unwrap(), "g"),
            valid: regex(config["valid"].as_str().unwrap(), ""),
            sensitive: regex(config["sensitive"].as_str().unwrap(), "i"),
            content: regex(config["content"].as_str().unwrap(), "i"),
            content_safe: regex("^content[-_]?(?:type|length|encoding|disposition)$", "i"),
        }
    })
}
pub fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}
fn find(re: &Regex, text: &[u16]) -> bool {
    re.find_from_ucs2(text, 0).next().is_some()
}
fn replace(
    text: &[u16],
    re: &Regex,
    mut replacement: impl FnMut(&Match) -> Option<Vec<u16>>,
) -> Vec<u16> {
    let mut out = Vec::new();
    let mut offset = 0;
    for m in re.find_from_ucs2(text, 0) {
        out.extend_from_slice(&text[offset..m.start()]);
        if let Some(value) = replacement(&m) {
            out.extend(value)
        } else {
            out.extend_from_slice(&text[m.range()])
        }
        offset = m.end();
    }
    out.extend_from_slice(&text[offset..]);
    out
}
fn counterfeit(text: &[u16]) -> Vec<u16> {
    replace(text, &tables().counterfeit, |m| {
        let piece = &text[m.range()];
        Some(if find(&tables().valid, piece) {
            piece.to_vec()
        } else {
            piece
                .iter()
                .copied()
                .filter(|c| *c != 91 && *c != 93)
                .collect()
        })
    })
}
fn group<'a>(text: &'a [u16], m: &Match, index: usize) -> &'a [u16] {
    m.group(index).map(|r| &text[r]).unwrap_or(&[])
}
fn opaque(text: &[u16]) -> bool {
    if text
        .iter()
        .all(|&c| (48..=57).contains(&c) || (65..=70).contains(&c) || (97..=102).contains(&c))
    {
        return text.len() >= 48;
    }
    if text.iter().filter(|&&c| c == 47).count() >= 3 {
        return false;
    }
    let classes = [
        text.iter().any(|c| (97..=122).contains(c)),
        text.iter().any(|c| (65..=90).contains(c)),
        text.iter().any(|c| (48..=57).contains(c)),
    ]
    .into_iter()
    .filter(|v| *v)
    .count();
    classes >= 3 || (classes >= 2 && text.last() == Some(&61))
}
fn rule(text: &[u16], rule: &Rule, found: &mut bool) -> Vec<u16> {
    replace(text, &rule.regex, |m| {
        if rule.index == 9
            && ["true", "false", "null"].contains(
                &String::from_utf16_lossy(group(text, m, 3))
                    .trim()
                    .to_ascii_lowercase()
                    .as_str(),
            )
        {
            return None;
        }
        if rule.index == 11 && !opaque(&text[m.range()]) {
            return None;
        }
        *found = true;
        let placeholder = units(&format!("[redacted:{}]", rule.kind));
        let mut value = match rule.index {
            0 | 1 | 5 | 6 | 8 => group(text, m, 1).to_vec(),
            7 | 9 => [group(text, m, 1), group(text, m, 2)].concat(),
            _ => Vec::new(),
        };
        value.extend(placeholder);
        if rule.index == 5 {
            value.push(64);
        }
        Some(value)
    })
}
fn chunks(text: &[u16]) -> Vec<&[u16]> {
    if text.len() <= 4000 {
        return vec![text];
    }
    let mut out = Vec::new();
    let mut block = 0;
    let mut line = 0;
    for end in (1..=text.len())
        .filter(|&n| n == text.len() || (text[n - 1] == 10 && text[n] != 32 && text[n] != 9))
    {
        let length = end - line;
        if length >= 4000 {
            if line > block {
                out.push(&text[block..line]);
            }
            out.push(&text[line..end]);
            block = end;
        } else if end - block > 4000 {
            out.push(&text[block..line]);
            block = line;
        }
        line = end;
    }
    if block < text.len() {
        out.push(&text[block..]);
    }
    out
}
fn apply(text: &[u16], rules: &[Rule], found: &mut bool) -> Vec<u16> {
    let mut text = text.to_vec();
    for r in rules.iter().filter(|r| r.multiline) {
        text = rule(&text, r, found);
    }
    let mut output = Vec::new();
    for chunk in chunks(&text) {
        let mut piece = chunk.to_vec();
        for r in rules.iter().filter(|r| !r.multiline) {
            piece = rule(&piece, r, found);
        }
        output.extend(piece);
    }
    output
}
pub fn scan(text: &[u16]) -> bool {
    let mut found = false;
    let clean = counterfeit(text);
    let clean = replace(&clean, &tables().placeholder, |_| Some(vec![10]));
    apply(&clean, &tables().audit, &mut found);
    found
}
/// Rewrites diagnostic text without converting a remaining audit finding into
/// a whole-field placeholder. The report export gate audits this result.
pub fn rewrite(text: &[u16]) -> Vec<u16> {
    let end = if text.len() > MAX_TEXT {
        text.len().min(MAX_TEXT + 4000)
    } else {
        text.len()
    };
    let mut text = counterfeit(&text[..end]);
    for (pattern, replacement) in &tables().paths {
        text = replace(&text, pattern, |_| Some(replacement.clone()));
    }
    text = apply(&text, &tables().rewrite, &mut false);
    if text.len() > MAX_TEXT {
        text.truncate(MAX_TEXT);
        let prefix = units("[redacted:");
        if let Some(marker) = text.windows(prefix.len()).rposition(|p| p == prefix) {
            if text
                .iter()
                .rposition(|&c| c == 93)
                .is_none_or(|closed| marker > closed)
            {
                text.truncate(marker);
            }
        }
        text.push(0x2026);
    }
    text
}
pub fn strict(text: &[u16]) -> Vec<u16> {
    let text = rewrite(text);
    if scan(&text) {
        units("[redacted:unsafe]")
    } else {
        text
    }
}
/// Ordered, value-free audit findings, matching the public diagnostic gate.
pub fn findings(text: &[u16]) -> Vec<(String, String)> {
    fn inspect(text: &[u16], rule_spec: &Rule, output: &mut Vec<(String, String)>) -> Vec<u16> {
        for matched in rule_spec.regex.find_from_ucs2(text, 0) {
            if rule_spec.index == 9
                && ["true", "false", "null"].contains(
                    &String::from_utf16_lossy(group(text, &matched, 3))
                        .trim()
                        .to_ascii_lowercase()
                        .as_str(),
                )
            {
                continue;
            }
            if rule_spec.index == 11 && !opaque(&text[matched.range()]) {
                continue;
            }
            let safe_hint = |value: &[u16]| {
                String::from_utf16_lossy(value)
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric() || "_.:-".contains(*c))
                    .take(40)
                    .collect::<String>()
            };
            let hint = match rule_spec.index {
                0 => "authorization_header".to_owned(),
                1 => "cookie_header".to_owned(),
                2 => "pem_block".to_owned(),
                3 => "jwt".to_owned(),
                4 => "provider_key".to_owned(),
                5 => "url_userinfo".to_owned(),
                6 => safe_hint(group(text, &matched, 1)),
                7 | 8 => "recovery_phrase".to_owned(),
                9 => {
                    let key = group(text, &matched, 1);
                    tables()
                        .sensitive
                        .find_from_ucs2(key, 0)
                        .next()
                        .map(|m| safe_hint(&key[m.range()]))
                        .unwrap_or_else(|| "assignment".to_owned())
                }
                10 => "email_address".to_owned(),
                11 => "opaque_run".to_owned(),
                _ => rule_spec.kind.clone(),
            };
            output.push((rule_spec.kind.clone(), hint));
        }
        rule(text, rule_spec, &mut false)
    }
    let clean = counterfeit(text);
    let mut text = replace(&clean, &tables().placeholder, |_| Some(vec![10]));
    let mut output = Vec::new();
    for rule_spec in tables().audit.iter().filter(|r| r.multiline) {
        text = inspect(&text, rule_spec, &mut output);
    }
    for chunk in chunks(&text) {
        let mut piece = chunk.to_vec();
        for rule_spec in tables().audit.iter().filter(|r| !r.multiline) {
            piece = inspect(&piece, rule_spec, &mut output);
        }
    }
    output
}
fn trim(text: &[u16]) -> &[u16] {
    let space = |v: &u16| matches!(v,0x09..=0x0d|0x20|0xa0|0x1680|0x2000..=0x200a|0x2028|0x2029|0x202f|0x205f|0x3000|0xfeff);
    let start = text.iter().position(|v| !space(v)).unwrap_or(text.len());
    let end = text
        .iter()
        .rposition(|v| !space(v))
        .map(|n| n + 1)
        .unwrap_or(start);
    &text[start..end]
}
pub fn value(value: JsValue, depth: usize) -> JsValue {
    let source = js_json::JsValueGuard::new(value);
    value_ref(&source, depth)
}
fn value_ref(value: &JsValue, depth: usize) -> JsValue {
    match value {
        JsValue::String(text) => JsValue::String(strict(text)),
        JsValue::Array(values) => {
            if depth >= 12 {
                return JsValue::String(units("[depth-limited]"));
            }
            let mut output: Vec<_> = values
                .iter()
                .take(100)
                .map(|v| value_ref(v, depth + 1))
                .collect();
            if values.len() > 100 {
                output.push(JsValue::String(units(&format!(
                    "[+{} more]",
                    values.len() - 100
                ))));
            }
            JsValue::Array(output)
        }
        JsValue::Object(values) => {
            if depth >= 12 {
                return JsValue::String(units("[depth-limited]"));
            }
            let mut output: Vec<(Vec<u16>, JsValue)> = Vec::new();
            for (key, entry) in values.iter().take(100) {
                let safe = strict(key);
                if safe == units("__proto__") {
                    continue;
                }
                let sensitive = find(&tables().sensitive, key)
                    || (find(&tables().content, trim(key)) && !find(&tables().content_safe, key));
                let value = if sensitive {
                    JsValue::String(units("[redacted:assignment]"))
                } else {
                    value_ref(entry, depth + 1)
                };
                if let Some(existing) = output.iter_mut().find(|(k, _)| *k == safe) {
                    existing.1 = value
                } else {
                    output.push((safe, value));
                }
            }
            JsValue::Object(output)
        }
        other => other.clone(),
    }
}
pub fn pretty(value: &JsValue) -> String {
    js_json::stringify(value, true) + "\n"
}

#[cfg(test)]
mod tests {
    use super::{strict, units};

    /// The cases of `tests/diagnostics/home-folder-names.test.mts`.
    #[test]
    fn only_the_home_folder_leaves_a_text() {
        let cases: Vec<(String, String)> =
            serde_json::from_str(include_str!("../../../../../tests/fixtures/home-folder-names.json")).unwrap();
        for (raw, kept) in cases {
            assert_eq!(String::from_utf16_lossy(&strict(&units(&raw))), kept, "{raw:?}");
        }
    }
}
