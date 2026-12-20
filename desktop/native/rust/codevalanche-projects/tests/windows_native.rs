#![cfg(windows)]
use std::path::PathBuf;

#[test]
fn credential_manager_round_trip_uses_only_a_unique_temporary_test_entry() {
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_SESSION,
        CRED_TYPE_GENERIC,
    };
    let target = format!("Codevalanche/FN1/tests/{}", uuid::Uuid::new_v4())
        .encode_utf16()
        .chain([0])
        .collect::<Vec<_>>();
    struct Cleanup(Vec<u16>);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            unsafe {
                CredDeleteW(self.0.as_ptr(), CRED_TYPE_GENERIC, 0);
            }
        }
    }
    let cleanup = Cleanup(target);
    let mut payload = b"FN1-temporary-native-test".to_vec();
    let mut credential: CREDENTIALW = unsafe { std::mem::zeroed() };
    credential.Type = CRED_TYPE_GENERIC;
    credential.TargetName = cleanup.0.as_ptr() as *mut u16;
    credential.CredentialBlob = payload.as_mut_ptr();
    credential.CredentialBlobSize = payload.len() as u32;
    credential.Persist = CRED_PERSIST_SESSION;
    // SAFETY: target is NUL terminated and every pointer references live owned
    // storage. The entry is unique to this test and removed by the guard.
    assert_ne!(
        unsafe { CredWriteW(&credential, 0) },
        0,
        "{}",
        std::io::Error::last_os_error()
    );
    let mut found = std::ptr::null_mut();
    assert_ne!(
        unsafe { CredReadW(cleanup.0.as_ptr(), CRED_TYPE_GENERIC, 0, &mut found) },
        0,
        "{}",
        std::io::Error::last_os_error()
    );
    let actual = unsafe {
        std::slice::from_raw_parts(
            (*found).CredentialBlob,
            (*found).CredentialBlobSize as usize,
        )
    }
    .to_vec();
    unsafe { CredFree(found.cast()) };
    assert_eq!(actual, payload);
}
