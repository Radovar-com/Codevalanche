//! The start of a text, measured as the chat measures it: in UTF-16 units. A
//! character that would pass the end is left out whole.
pub(super) fn units(text: &str, max: usize) -> &str {
    let mut used = 0;
    for (at, c) in text.char_indices() {
        used += c.len_utf16();
        if used > max {
            return &text[..at];
        }
    }
    text
}
