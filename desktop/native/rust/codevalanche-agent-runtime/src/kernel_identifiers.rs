//! The identifiers a signed event may carry. Checked for every event of every
//! journal read, so by hand: a pattern compiled each time took about 0.3 ms.
use serde_json::Value;

/// A letter or a digit, then letters, digits and `. _ : -`.
pub(super) fn identifier(value: &Value, longest: usize) -> bool {
    value.as_str().is_some_and(|text| {
        text.len() <= longest
            && text.starts_with(|c: char| c.is_ascii_alphanumeric())
            && text.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
    })
}

/// A random UUID in its lower-case spelling.
pub(super) fn instance_id(value: &Value) -> bool {
    value.as_str().is_some_and(|text| {
        text.len() == 36
            && text.bytes().enumerate().all(|(at, b)| match at {
                8 | 13 | 18 | 23 => b == b'-',
                14 => b == b'4',
                19 => b"89ab".contains(&b),
                _ => matches!(b, b'0'..=b'9' | b'a'..=b'f'),
            })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The patterns these checks replaced stay here as the definition.
    #[test]
    fn identifiers_keep_the_exact_shape_of_their_patterns() {
        let long = |n: usize| "a".repeat(n);
        let id = "00000000-0000-4000-8000-00000000000f";
        let mut texts: Vec<String> = ["", "a", "7", "Run_1.a:b-c", "_a", ".a", "-a", "a b", "a\n", "\na", "ă", "aă", "a/b", id].map(String::from).to_vec();
        texts.extend([128, 129, 256, 257].map(long));
        for at in 0..id.len() {
            for with in ['-', '0', '1', '4', '7', '8', '9', 'a', 'b', 'c', 'f', 'g', 'A', '_', '\n', 'ă'] {
                let mut text: Vec<char> = id.chars().collect();
                text[at] = with;
                texts.push(text.into_iter().collect());
            }
        }
        texts.extend([id[1..].to_owned(), format!("{id}0"), format!("{id}\n")]);
        let owner = regex::Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$").unwrap();
        let operation = regex::Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$").unwrap();
        let instance = regex::Regex::new(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$").unwrap();
        for text in &texts {
            let value = json!(text);
            assert_eq!(identifier(&value, 128), owner.is_match(text), "{text:?}");
            assert_eq!(identifier(&value, 256), operation.is_match(text), "{text:?}");
            assert_eq!(instance_id(&value), instance.is_match(text), "{text:?}");
        }
        for value in [Value::Null, json!(7)] {
            assert!(!identifier(&value, 128) && !instance_id(&value));
        }
    }
}
