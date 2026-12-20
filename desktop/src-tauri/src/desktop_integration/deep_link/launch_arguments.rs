//! OS launch arguments and the first Codevalanche link, independent of Tauri.

use std::ffi::OsString;

pub const SCHEME: &str = crate::install_identity::LINK_SCHEME;

/// Keep argv positions: the link finder excludes only the original argv[0].
/// An undecodable OS argument cannot be a valid link, so keep an empty slot.
pub fn collect_launch_arguments(arguments: impl IntoIterator<Item = OsString>) -> Vec<String> {
    arguments
        .into_iter()
        .map(|argument| match argument.into_string() {
            Ok(argument) => argument,
            Err(_) => String::new(),
        })
        .collect()
}

/// Whether `argument` is a link of this scheme at all.
pub fn is_deep_link(argument: &str) -> bool {
    let argument = argument.trim();
    argument.len() > SCHEME.len()
        && argument.as_bytes()[SCHEME.len()] == b':'
        && argument.as_bytes()[..SCHEME.len()].eq_ignore_ascii_case(SCHEME.as_bytes())
}

/// The first link among a launch's arguments (the program name excluded).
pub fn find_in_arguments(arguments: &[String]) -> Option<&str> {
    arguments.iter().skip(1).map(String::as_str).find(|argument| is_deep_link(argument))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unicode_arguments_keep_their_positions_and_first_link() {
        let values = ["/tmp/雪", "--flag", "CODEVALANCHE://open", "codevalanche://new"];
        let arguments = collect_launch_arguments(values.map(OsString::from));
        assert_eq!(arguments, values);
        assert_eq!(find_in_arguments(&arguments), Some("CODEVALANCHE://open"));
        let argv_zero_link = collect_launch_arguments([OsString::from("codevalanche://new")]);
        assert_eq!(find_in_arguments(&argv_zero_link), None);
    }

    #[cfg(unix)]
    #[test]
    fn invalid_os_arguments_keep_later_links_even_when_argv_zero_is_invalid() {
        use std::os::unix::ffi::OsStringExt;
        let invalid = OsString::from_vec(vec![0xff]);
        for input in [
            vec![invalid.clone(), OsString::from("codevalanche://new")],
            vec![OsString::from("program"), invalid.clone(), OsString::from("codevalanche://new")],
        ] {
            let arguments = collect_launch_arguments(input.clone());
            assert_eq!(arguments.len(), input.len(), "argv[0] must keep its position");
            assert_eq!(find_in_arguments(&arguments), Some("codevalanche://new"));
            let invalid_position = input.iter().position(|argument| argument == &invalid).expect("invalid argument");
            assert!(arguments[invalid_position].is_empty());
        }
        let arguments = collect_launch_arguments([OsString::from("codevalanche://new"), invalid]);
        assert_eq!(find_in_arguments(&arguments), None, "argv[0] is never a launch link");
    }
}
