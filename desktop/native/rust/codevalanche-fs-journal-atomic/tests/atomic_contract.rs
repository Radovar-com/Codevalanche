use codevalanche_fs_atomic::{
    atomic::{AtomicWrite, AtomicWriteOptions},
    FsErrorCode, FsLimits,
};
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

type TestResult = Result<(), Box<dyn std::error::Error>>;

#[test]
fn a_failed_append_at_the_limit_cannot_publish_the_staged_prefix() -> TestResult {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
    let dir = std::env::temp_dir().join(format!("atomic-contract-{}-{nonce}", std::process::id()));
    fs::create_dir(&dir)?;
    let target = dir.join("document");
    let options = AtomicWriteOptions::durable();
    let limits = FsLimits {
        max_file_bytes: 4,
        ..FsLimits::DEFAULT
    };

    let mut original = AtomicWrite::begin(&target, &options, &limits)?;
    original.write_all(b"ke")?;
    original.write_all(b"ep")?;
    assert!(!target.try_exists()?);
    original.commit()?;
    assert_eq!(fs::read(&target)?, b"keep");

    let mut replacement = AtomicWrite::begin(&target, &options, &limits)?;
    let stage = replacement.temp_path().to_path_buf();
    replacement.write_all(b"new!")?;
    let error = replacement.write_all(b"?").expect_err("one byte over the limit");
    assert_eq!(error.code, FsErrorCode::LimitExceeded);
    assert_eq!(replacement.written(), 4);
    let error = replacement.commit().expect_err("incomplete content must not publish");
    assert_eq!(error.code, FsErrorCode::TransactionState);
    assert!(!stage.try_exists()?);
    assert_eq!(fs::read(&target)?, b"keep");

    fs::remove_file(target)?;
    fs::remove_dir(dir)?;
    Ok(())
}
