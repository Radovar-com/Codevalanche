//! The two policies share the spelling of assignment names. Their boundaries,
//! whitespace, capture groups and value syntax are transport-specific.
macro_rules! assignment_name {
    () => {
        r"(?:[A-Z][A-Z0-9_]*_)?(?:API_KEY|TOKEN|SECRET|PASSWORD)"
    };
}

/// Group 1 keeps the key and equals sign, group 2 is the candidate value.
/// The process adapter compiles this with its bounded look-around engine.
pub const AGENT_ASSIGNMENT: &str = concat!(r##"(?i)(?<![A-Za-z0-9_])("##, assignment_name!(), r##"\s*=(?![=>~])\s*)(\\"(?:[^\\\r\n]|\\(?!")[^\r\n])*\\"|\\'(?:[^\\\r\n]|\\(?!')[^\r\n])*\\'|"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|\\"(?:[^"\s\\]|\\(?!")[^\s])+|\\'(?:[^'\s\\]|\\(?!')[^\s])+|"(?:[^"\s\\]|\\[^\s])+|'(?:[^'\s\\]|\\[^\s])+|[^\s;'"`]+?)(?=\s|;|['"`]|$)"##);

/// CDP uses the regular regex engine and keeps only group 1.
pub fn browser_assignment() -> String {
    // JavaScript whitespace includes FEFF and excludes U+0085.
    // Raw artifacts reach this rule without whitespace normalization.
    let whitespace = r"\x09-\x0d\x20\u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
    format!(r#"((?i-u:\b{name})[{whitespace}]*=[{whitespace}]*)[^{whitespace}"',;]+"#, name = assignment_name!())
}
