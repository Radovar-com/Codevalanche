//! What a paired phone is (owner, 12 Oct 2026): "android" or "ios", read from
//! its HTTP client or named by its push registration. Port of
//! `isCompanionDevicePlatform` and `readCompanionDevicePlatformFromUserAgent`
//! in `desktop/bridge/pairing.mjs`. Only the word is kept; the User-Agent is
//! read and dropped, never stored.
use super::text::utf16_len;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum DevicePlatform {
    Android,
    Ios,
}

impl DevicePlatform {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Android => "android",
            Self::Ios => "ios",
        }
    }

    /// `isCompanionDevicePlatform`: exactly the two words, nothing else.
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "android" => Some(Self::Android),
            "ios" => Some(Self::Ios),
            _ => None,
        }
    }
}

/// JavaScript's `\w` without the `u` flag: ASCII only.
fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

#[derive(Clone, Copy)]
enum After {
    /// `\btoken\b`
    WordBoundary,
    /// `\btoken\/\d`
    SlashDigit,
}

/// Does `\b<token><after>` match anywhere in `text`?
fn matches_token(text: &str, token: &str, case_insensitive: bool, after: After) -> bool {
    let haystack = text.as_bytes();
    let needle = token.as_bytes();
    if needle.len() > haystack.len() {
        return false;
    }
    (0..=haystack.len() - needle.len()).any(|start| {
        let candidate = &haystack[start..start + needle.len()];
        let equal = if case_insensitive {
            candidate.eq_ignore_ascii_case(needle)
        } else {
            candidate == needle
        };
        if !equal || (start > 0 && is_word_byte(haystack[start - 1])) {
            return false;
        }
        let end = start + needle.len();
        match after {
            After::WordBoundary => haystack.get(end).is_none_or(|byte| !is_word_byte(*byte)),
            After::SlashDigit => {
                haystack.get(end) == Some(&b'/')
                    && haystack.get(end + 1).is_some_and(u8::is_ascii_digit)
            }
        }
    })
}

/// The phone's platform as its HTTP client names itself, or `None`.
///
/// Android: OkHttp (`okhttp/4.12.0`) or Dalvik, or an agent saying Android.
/// iOS: NSURLSession (`CFNetwork/… Darwin/…`, not a Mac) or an iPhone/iPad
/// agent. An agent naming both, or neither, answers `None`.
pub fn read_companion_device_platform_from_user_agent(user_agent: Option<&str>) -> Option<DevicePlatform> {
    let user_agent = user_agent?;
    if user_agent.is_empty() || utf16_len(user_agent) > 1024 {
        return None;
    }
    let android = matches_token(user_agent, "Android", true, After::WordBoundary)
        || matches_token(user_agent, "okhttp", true, After::SlashDigit)
        || matches_token(user_agent, "Dalvik", true, After::SlashDigit);
    let ios = ["iPhone", "iPad", "iPod", "iOS"]
        .iter()
        .any(|token| matches_token(user_agent, token, false, After::WordBoundary))
        || (matches_token(user_agent, "CFNetwork", false, After::SlashDigit)
            && matches_token(user_agent, "Darwin", false, After::SlashDigit)
            && !matches_token(user_agent, "Macintosh", false, After::WordBoundary));
    match (android, ios) {
        (true, false) => Some(DevicePlatform::Android),
        (false, true) => Some(DevicePlatform::Ios),
        _ => None,
    }
}
