use std::sync::LazyLock;

/// "Whole word" as Studio shows it: a letter of any alphabet, a combining
/// accent, a digit or an underscore beside the match makes it part of a longer
/// word. Text-core's `is_whole_word` keeps its ASCII contract for its other
/// clients; it accepts `pat` inside `pată`, and Replace All then rewrites it.
pub(super) fn is_whole_word(content: &str, start: usize, end: usize) -> bool {
    let word = |neighbor: Option<char>| neighbor.is_some_and(is_word_char);
    !word(content[..start].chars().next_back()) && !word(content[end..].chars().next())
}

fn is_word_char(c: char) -> bool {
    static WORD: LazyLock<Option<regex::Regex>> = LazyLock::new(|| regex::Regex::new(r"^\w$").ok());
    if c.is_ascii() {
        return c.is_ascii_alphanumeric() || c == '_';
    }
    c.is_alphanumeric() || WORD.as_ref().is_some_and(|word| word.is_match(c.encode_utf8(&mut [0; 4])))
}
