//! The order of equal rows in the running list (split out of history_running.rs).
/// `String.prototype.localeCompare` under the root collation, for the ASCII
/// ids runs carry: primary order (punctuation, symbols, digits, then letters
/// without case), then lower case before upper case. A non-ASCII pair falls
/// back to UTF-16 order.
pub fn locale_compare(left: &str, right: &str) -> std::cmp::Ordering {
    const VARIABLE: &str = "\t\n\x0B\x0C\r _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    if !left.is_ascii() || !right.is_ascii() {
        return left.encode_utf16().cmp(right.encode_utf16());
    }
    let primary = |c: char| -> u32 {
        if let Some(i) = VARIABLE.find(c) {
            return i as u32;
        }
        if c.is_ascii_digit() {
            return 100 + c as u32 - '0' as u32;
        }
        if c.is_ascii_alphabetic() {
            return 200 + c.to_ascii_lowercase() as u32 - 'a' as u32;
        }
        300 + c as u32
    };
    left.chars()
        .map(primary)
        .cmp(right.chars().map(primary))
        .then_with(|| {
            left.chars()
                .map(|c| c.is_ascii_uppercase())
                .cmp(right.chars().map(|c| c.is_ascii_uppercase()))
        })
}
