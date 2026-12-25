use super::*;

#[test]
fn windows_file_notifications_keep_the_full_fingerprint_with_one_query() {
    if h3a_tests::passed_in_a_process_of_its_own() {
        return;
    }
    let fixture = tempfile::tempdir().unwrap();
    let path = fixture.path().join("signal.json");
    let spec = WatchSpec::file(path.clone(), vec![0]);
    let original = || fingerprint_into(&spec, &mut Vec::new()).unwrap();
    let absent = original();
    assert_eq!(fingerprint_one(&spec).unwrap(), absent);
    fs::write(&path, b"{}").unwrap();
    let present = original();
    assert_ne!(present, absent);
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileAttributesExW, GetFileExInfoStandard, WIN32_FILE_ATTRIBUTE_DATA,
    };
    let name: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
    let raw_start = h3a_tests::other_operations();
    for _ in 0..200 {
        let mut data = WIN32_FILE_ATTRIBUTE_DATA::default();
        // SAFETY: name is terminated and the output has the requested format.
        assert_ne!(unsafe { GetFileAttributesExW(name.as_ptr(), GetFileExInfoStandard, (&raw mut data).cast()) }, 0);
    }
    let raw = h3a_tests::other_operations() - raw_start;
    let legacy_start = h3a_tests::other_operations();
    for _ in 0..200 {
        assert_eq!(original(), present);
    }
    let legacy = h3a_tests::other_operations() - legacy_start;
    let before = h3a_tests::other_operations();
    for _ in 0..200 {
        assert_eq!(fingerprint_one(&spec).unwrap(), present);
    }
    let cost = h3a_tests::other_operations() - before;
    eprintln!("200 fingerprints, {cost} Windows OtherOps, direct {raw}, legacy {legacy}");
    assert!(cost < raw.min(400) + 100 && cost < legacy);
    fs::write(&path, b"{ }").unwrap();
    assert_ne!(fingerprint_one(&spec).unwrap(), present);
    assert_eq!(fingerprint_one(&spec).unwrap(), original());
}
