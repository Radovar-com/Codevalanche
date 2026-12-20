//! Authenticode probing via WinVerifyTrust — the same identity surface the
//! shipped PowerShell leaf (`lib/desktop/codevalancheDesktopAuthenticodeIdentity.cjs`)
//! reads, without spawning PowerShell.
//!
//! Outcome mapping, mirror-aligned with the leaf:
//! - `Unsigned` corresponds to the leaf's `NotSigned` / `unsigned_ci` shape:
//!   the file carries no embedded signature at all (`TRUST_E_NOSIGNATURE`), or
//!   is not something Authenticode can even hang a signature on
//!   (`TRUST_E_SUBJECT_FORM_UNKNOWN` / `TRUST_E_PROVIDER_UNKNOWN`).
//! - `Valid` corresponds to the leaf's `Valid`: WinVerifyTrust returned
//!   success AND the verified chain's leaf certificate could be read. The
//!   subject is rendered as an X.500 string with
//!   `CERT_X500_NAME_STR | CERT_NAME_STR_REVERSE_FLAG` — the exact rendering
//!   .NET uses for `X509Certificate2.Subject`, which is what the PowerShell
//!   probe reports — and the thumbprint is uppercase SHA-1 hex, .NET's
//!   `Thumbprint` rendering.
//! - Everything else is `Invalid`, carrying the raw trust status. A signature
//!   that is expired, tampered, or chained to an untrusted root all land here,
//!   exactly as the leaf collapses them into `signature_invalid`.
//!
//! FAIL-CLOSED: any extraction failure after a successful trust call is an
//! `Err`, which the caller turns into a refusal — never into permission.
//!
//! Unsafe code is isolated in the Win32 boundary modules; the crate root
//! denies it elsewhere. The idiom (windows-sys, zero-initialised structs, every
//! pointer checked before dereference) follows the repo's other Win32 crates.

#![allow(unsafe_code)]

#[cfg(not(windows))]
use std::path::Path;

/// What a probe can conclude about one file's Authenticode state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthenticodeOutcome {
    /// No embedded signature (or nothing a signature could be embedded in).
    Unsigned,
    /// A signature exists but did not verify. `status` is the raw
    /// WinVerifyTrust result, formatted into the verdict detail.
    Invalid { status: u32, detail: String },
    /// A verified signature from `subject` with SHA-1 `thumbprint`.
    Valid { subject: String, thumbprint: String },
}

#[cfg(not(windows))]
pub fn probe_authenticode(_path: &Path) -> Result<AuthenticodeOutcome, String> {
    // Mirrors the leaf's `signature_platform_invalid`: off Windows there is no
    // Authenticode, and pretending otherwise would be a permissive default.
    Err("authenticode verification is only implemented on Windows".to_string())
}

#[cfg(windows)]
pub use windows_impl::probe_authenticode;

#[cfg(windows)]
mod windows_impl {
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    use windows_sys::core::GUID;
    use windows_sys::Win32::Security::Cryptography::{
        CertGetCertificateContextProperty, CertNameToStrW, CERT_CONTEXT,
        CERT_NAME_STR_REVERSE_FLAG, CERT_SHA1_HASH_PROP_ID, CERT_X500_NAME_STR, X509_ASN_ENCODING,
    };
    use windows_sys::Win32::Security::WinTrust::{
        WTHelperGetProvSignerFromChain, WTHelperProvDataFromStateData, WinVerifyTrust,
        WINTRUST_DATA, WINTRUST_FILE_INFO, WTD_CACHE_ONLY_URL_RETRIEVAL, WTD_CHOICE_FILE,
        WTD_REVOKE_NONE, WTD_STATEACTION_CLOSE, WTD_STATEACTION_VERIFY, WTD_UI_NONE,
    };

    use super::AuthenticodeOutcome;

    /// `WINTRUST_ACTION_GENERIC_VERIFY_V2` — the standard Authenticode policy
    /// provider. Defined locally because the SDK ships it as a macro
    /// initialiser; the value is the documented
    /// `{00AAC56B-CD44-11d0-8CC2-00C04FC295EE}`.
    const WINTRUST_ACTION_GENERIC_VERIFY_V2: GUID = GUID {
        data1: 0x00AA_C56B,
        data2: 0xCD44,
        data3: 0x11D0,
        data4: [0x8C, 0xC2, 0x00, 0xC0, 0x4F, 0xC2, 0x95, 0xEE],
    };

    // winerror.h values, spelled out because they define the Unsigned/Invalid
    // boundary and must be reviewable at a glance.
    const TRUST_E_PROVIDER_UNKNOWN: u32 = 0x800B_0001;
    const TRUST_E_SUBJECT_FORM_UNKNOWN: u32 = 0x800B_0003;
    const TRUST_E_SUBJECT_NOT_TRUSTED: u32 = 0x800B_0004;
    const TRUST_E_NOSIGNATURE: u32 = 0x800B_0100;
    const CERT_E_EXPIRED: u32 = 0x800B_0101;
    const CERT_E_UNTRUSTEDROOT: u32 = 0x800B_0109;
    const TRUST_E_EXPLICIT_DISTRUST: u32 = 0x800B_0111;
    const TRUST_E_BAD_DIGEST: u32 = 0x8009_6010;

    fn describe_trust_status(status: u32) -> &'static str {
        match status {
            TRUST_E_SUBJECT_NOT_TRUSTED => "the subject failed the trust policy",
            CERT_E_EXPIRED => "the signing certificate is expired",
            CERT_E_UNTRUSTEDROOT => "the certificate chain ends in an untrusted root",
            TRUST_E_EXPLICIT_DISTRUST => "the certificate is explicitly distrusted",
            TRUST_E_BAD_DIGEST => "the file bytes do not match the signature",
            _ => "the signature did not verify",
        }
    }

    pub fn probe_authenticode(path: &Path) -> Result<AuthenticodeOutcome, String> {
        // Wide, null-terminated path for the Win32 surface.
        let mut wide_path: Vec<u16> = path.as_os_str().encode_wide().collect();
        if wide_path.contains(&0) {
            return Err("package path contains an embedded NUL".to_string());
        }
        wide_path.push(0);

        let mut file_info = WINTRUST_FILE_INFO {
            cbStruct: u32::try_from(std::mem::size_of::<WINTRUST_FILE_INFO>())
                .map_err(|_| "WinTrust file structure size exceeds the ABI")?,
            pcwszFilePath: wide_path.as_ptr(),
            ..WINTRUST_FILE_INFO::default()
        };
        let mut trust_data = WINTRUST_DATA {
            cbStruct: u32::try_from(std::mem::size_of::<WINTRUST_DATA>())
                .map_err(|_| "WinTrust data structure size exceeds the ABI")?,
            ..WINTRUST_DATA::default()
        };
        // SAFETY: initialized WinTrust structs have correct cbStruct values;
        // file_info and its NUL-terminated path outlive both synchronous calls.
        // Provider chain pointers are checked before dereference and remain
        // borrowed only until CLOSE, which runs even after extraction fails.
        // The selected union points to file_info; no chain pointer escapes.
        unsafe {
            trust_data.dwUIChoice = WTD_UI_NONE;
            trust_data.fdwRevocationChecks = WTD_REVOKE_NONE;
            trust_data.dwUnionChoice = WTD_CHOICE_FILE;
            trust_data.Anonymous.pFile = &mut file_info;
            trust_data.dwStateAction = WTD_STATEACTION_VERIFY;
            // No network fetches during verification: a verifier that stalls on
            // an unreachable CRL endpoint is a verifier that hangs the update.
            trust_data.dwProvFlags = WTD_CACHE_ONLY_URL_RETRIEVAL;

            let action = &WINTRUST_ACTION_GENERIC_VERIFY_V2 as *const GUID;
            let status = WinVerifyTrust(
                std::ptr::null_mut(),
                action.cast_mut(),
                (&mut trust_data as *mut WINTRUST_DATA).cast(),
            ) as u32;

            let outcome = match status {
                0 => extract_verified_signer(trust_data.hWVTStateData.cast()),
                TRUST_E_NOSIGNATURE | TRUST_E_SUBJECT_FORM_UNKNOWN | TRUST_E_PROVIDER_UNKNOWN => {
                    Ok(AuthenticodeOutcome::Unsigned)
                }
                other => Ok(AuthenticodeOutcome::Invalid {
                    status: other,
                    detail: describe_trust_status(other).to_string(),
                }),
            };

            // Release the verification state on every path.
            trust_data.dwStateAction = WTD_STATEACTION_CLOSE;
            WinVerifyTrust(
                std::ptr::null_mut(),
                action.cast_mut(),
                (&mut trust_data as *mut WINTRUST_DATA).cast(),
            );

            outcome
        }
    }

    /// Reads the leaf certificate out of the verified provider chain. Any
    /// missing link is an `Err`, never a permissive default: a trust success
    /// whose signer cannot be named is not a signer the policy can be checked
    /// against.
    // SAFETY contract: state_data is the provider state from a successful
    // WinVerifyTrust VERIFY and remains open for the entire extraction.
    unsafe fn extract_verified_signer(
        state_data: *mut core::ffi::c_void,
    ) -> Result<AuthenticodeOutcome, String> {
        let provider_data = WTHelperProvDataFromStateData(state_data);
        if provider_data.is_null() {
            return Err("trust succeeded but no provider data was available".to_string());
        }
        let signer = WTHelperGetProvSignerFromChain(provider_data, 0, 0, 0);
        if signer.is_null() {
            return Err("trust succeeded but the signer chain was absent".to_string());
        }
        let signer = &*signer;
        if signer.csCertChain == 0 || signer.pasCertChain.is_null() {
            return Err("trust succeeded but the signer chain holds no certificate".to_string());
        }
        // Index 0 of the signer chain is the signing (leaf) certificate.
        let cert = (*signer.pasCertChain).pCert;
        if cert.is_null() {
            return Err("trust succeeded but the leaf certificate was null".to_string());
        }
        let subject = read_subject_x500(cert)?;
        let thumbprint = read_sha1_thumbprint(cert)?;
        Ok(AuthenticodeOutcome::Valid {
            subject,
            thumbprint,
        })
    }

    // SAFETY contract: cert is the non-null leaf from the open verified chain;
    // the provider retains both its context and CERT_INFO during this call.
    unsafe fn read_subject_x500(cert: *const CERT_CONTEXT) -> Result<String, String> {
        let cert_info = (*cert).pCertInfo;
        if cert_info.is_null() {
            return Err("certificate context carries no certificate info".to_string());
        }
        let subject_blob = std::ptr::addr_of!((*cert_info).Subject);
        // .NET's X509Certificate2.Subject rendering: X.500 with RDNs reversed
        // (CN first), which is what the PowerShell leaf reports and hashes.
        let string_type = CERT_X500_NAME_STR | CERT_NAME_STR_REVERSE_FLAG;
        let needed = CertNameToStrW(
            X509_ASN_ENCODING,
            subject_blob,
            string_type,
            std::ptr::null_mut(),
            0,
        );
        if needed <= 1 {
            return Err("certificate subject could not be rendered".to_string());
        }
        let mut buffer = vec![0u16; needed as usize];
        let written = CertNameToStrW(
            X509_ASN_ENCODING,
            subject_blob,
            string_type,
            buffer.as_mut_ptr(),
            needed,
        );
        if written == 0 {
            return Err("certificate subject rendering failed".to_string());
        }
        let subject_units = buffer
            .get(..(written as usize).saturating_sub(1))
            .ok_or_else(|| "certificate subject length exceeds its buffer".to_string())?;
        let subject = String::from_utf16_lossy(subject_units);
        if subject.trim().is_empty() {
            return Err("certificate subject rendered empty".to_string());
        }
        Ok(subject)
    }

    // SAFETY contract: cert is the non-null leaf from the still-open provider
    // chain; the writable 20-byte output and length live through the call.
    unsafe fn read_sha1_thumbprint(cert: *const CERT_CONTEXT) -> Result<String, String> {
        let mut hash = [0u8; 20];
        let mut length: u32 = 20;
        let ok = CertGetCertificateContextProperty(
            cert,
            CERT_SHA1_HASH_PROP_ID,
            hash.as_mut_ptr().cast(),
            &mut length,
        );
        if ok == 0 || length != 20 {
            return Err("certificate SHA-1 thumbprint could not be read".to_string());
        }
        let mut rendered = String::with_capacity(40);
        for byte in hash {
            use std::fmt::Write as _;
            let _ = write!(rendered, "{byte:02X}");
        }
        Ok(rendered)
    }
}

#[cfg(all(test, windows))]
#[expect(
    clippy::expect_used,
    reason = "fixed unsigned-file fixtures intentionally assert setup and probe results"
)]
mod tests {
    use super::*;
    use std::fs;

    /// A file of random-ish bytes is UNSIGNED, never valid and never an error:
    /// this is exactly the shape of today's unsigned dev installers as far as
    /// the trust surface is concerned (not a signable subject at all).
    #[test]
    fn an_unsigned_scratch_file_probes_as_unsigned() {
        let path = std::env::temp_dir().join(format!(
            "codevalanche-updater-verification-authenticode-{}.exe",
            std::process::id()
        ));
        let bytes: Vec<u8> = (0..4096u32)
            .map(|i| i.wrapping_mul(37).to_le_bytes()[0])
            .collect();
        fs::write(&path, bytes).expect("fixture written");
        let outcome = probe_authenticode(&path).expect("probe runs");
        fs::remove_file(&path).ok();
        assert_eq!(outcome, AuthenticodeOutcome::Unsigned);
    }

    /// A missing file must never probe as signed-valid. (In the full verifier
    /// it never reaches this probe — the size check refuses first.)
    #[test]
    fn a_missing_file_is_never_valid() {
        let path =
            std::env::temp_dir().join("codevalanche-updater-verification-definitely-absent.exe");
        if let Ok(AuthenticodeOutcome::Valid { .. }) = probe_authenticode(&path) {
            panic!("a missing file probed as carrying a valid signature")
        }
    }
}
