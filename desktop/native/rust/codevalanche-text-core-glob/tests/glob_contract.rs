use codevalanche_text_glob::{compile_glob, GlobOptions, TextErrorCode, TextLimits, TextResult};

#[test]
fn pattern_limits_and_error_offsets_count_utf8_bytes() -> TextResult<()> {
    let options = GlobOptions::default();
    let limits = TextLimits {
        max_pattern_bytes: 4,
        ..TextLimits::DEFAULT
    };

    let pattern = compile_glob("é/?", &options, &limits)?;
    assert!(pattern.is_match("é/ș"));
    assert!(!pattern.is_match("é/."));
    assert!(!pattern.is_match("é/ab"));

    let long = compile_glob("é/??", &options, &limits).expect_err("five bytes");
    assert_eq!(long.code, TextErrorCode::LimitExceeded);
    let broken = compile_glob("é/[", &options, &limits).expect_err("unclosed class");
    assert_eq!(broken.code, TextErrorCode::MalformedPattern);
    assert_eq!(broken.offset, Some(3));
    Ok(())
}
