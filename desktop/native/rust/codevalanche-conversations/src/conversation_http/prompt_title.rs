//! The title a conversation takes from its first prompt.
use super::*;

pub(super) fn prompt_title(prompt: &JsString) -> Option<JsString> {
    if let Ok(text) = String::from_utf16(prompt.units()) {
        return conversations::title_from_prompt(&text).map(Into::into);
    }
    let whitespace = |u: &u16| matches!(*u,9..=13|32|0xa0|0x1680|0x2000..=0x200a|0x2028|0x2029|0x202f|0x205f|0x3000|0xfeff);
    let first = prompt
        .units()
        .split(|u| *u == 10)
        .map(|s| JsString::from_units(s.to_vec()).trim())
        .find(|s| !s.is_empty())?;
    let cleaned = first
        .units()
        .iter()
        .copied()
        .skip_while(|u| whitespace(u) || [45, 42, 35, 62].contains(u))
        .filter(|u| *u != 96)
        .collect::<Vec<_>>();
    let words = cleaned
        .split(whitespace)
        .filter(|s| !s.is_empty())
        .take(9)
        .collect::<Vec<_>>();
    let mut units = Vec::new();
    for (i, word) in words.iter().enumerate() {
        if i > 0 {
            units.push(32);
        }
        units.extend_from_slice(word);
    }
    let mut title = JsString::from_units(units);
    if title.len() > 64 {
        let mut end = 61;
        if (0xd800..=0xdbff).contains(&title.units()[end - 1])
            && (0xdc00..=0xdfff).contains(&title.units()[end])
        {
            end -= 1;
        }
        title = title.slice(0, end).trim_end();
        title.push_str("...");
    }
    let end = title
        .units()
        .iter()
        .rposition(|u| ![46, 44, 59, 58, 33, 63, 45].contains(u))
        .map_or(0, |n| n + 1);
    let title = title.slice(0, end).trim();
    (!title.is_empty()).then_some(title)
}
