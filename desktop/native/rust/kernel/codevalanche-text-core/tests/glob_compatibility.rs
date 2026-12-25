use codevalanche_text_core::{search, TextError, TextErrorCode, TextLimits};
use codevalanche_text_glob as matcher;

#[test]
fn both_interfaces_use_one_glob_program_and_one_error_type() {
    let limits: matcher::TextLimits = TextLimits::DEFAULT;
    let options: search::glob::GlobOptions = matcher::GlobOptions::default();
    let glob: search::Glob = matcher::compile_glob("src/**/a?.rs", &options, &limits).unwrap();
    assert!(glob.is_match("src/lib/ab.rs"));
    assert!(!glob.is_match("src/lib/a.rs"));

    let error: TextError = matcher::compile_glob("[", &options, &limits).unwrap_err();
    assert_eq!(error.code, TextErrorCode::MalformedPattern);
    assert_eq!(error, search::compile_glob("[", &options, &limits).unwrap_err());

    let short = TextLimits { max_pattern_bytes: 1, ..limits };
    let error: matcher::TextError = search::compile_glob("**", &options, &short).unwrap_err();
    assert_eq!(error.code, matcher::TextErrorCode::LimitExceeded);
}
