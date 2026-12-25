//! The TLS host executable and the certificate material it serves, checked without following links.

use super::*;

pub fn tls_host_executable_name() -> &'static str {
    codevalanche_platform::executable!("codevalanche-bridge-tls-host")
}

/// Where the certificate minter is, in a packaged install or a checkout.
///
/// The packaged copy is authoritative. The two cargo target directories exist so
/// a development run can prove the LAN path without an installer — the same two
/// candidates the Electron `bridge-tls.cjs` (deleted) resolved, in the same order.
pub fn resolve_tls_host(
    packaged_runtime_dir: Option<&Path>,
    app_root: Option<&Path>,
) -> Option<PathBuf> {
    let executable = tls_host_executable_name();
    let mut candidates = Vec::new();
    if let Some(runtime) = packaged_runtime_dir {
        candidates.push(runtime.join("bridge-tls").join(executable));
    }
    if let Some(root) = app_root {
        let target = root
            .join("desktop")
            .join("native")
            .join("rust")
            .join("target");
        candidates.push(target.join("release").join(executable));
        candidates.push(target.join("debug").join(executable));
    }
    candidates.into_iter().find(|candidate| candidate.is_file())
}

/// The per-installation TLS material, as the satellite reports it.
#[derive(Debug, Clone)]
pub(super) struct TlsMaterial {
    pub(super) cert_pem_path: String,
    pub(super) key_pem_path: String,
    pub(super) spki_sha256: String,
}

/// The stored identity is there and could not be read this time. Paired phones
/// pin it, so this start fails and the supervisor tries again.
#[derive(Debug)]
pub(super) struct TlsIdentityUnreadable;

use codevalanche_platform::paths::is_link_or_reparse;

/// Validate both the lexical name the satellite returned and the physical file
/// it identifies. No link, junction or reparse point is accepted below the
/// requested state root, even when it resolves back inside that root.
pub(super) fn validate_tls_material_paths(
    state_root: &Path,
    cert_path: &Path,
    key_path: &Path,
) -> Option<(PathBuf, PathBuf)> {
    let lexical_root = dunce::simplified(state_root);
    let canonical_root = dunce::canonicalize(lexical_root).ok()?;
    let root_metadata = std::fs::symlink_metadata(lexical_root).ok()?;
    if !root_metadata.is_dir() || is_link_or_reparse(&root_metadata) {
        return None;
    }

    let validate = |candidate: &Path| -> Option<PathBuf> {
        let candidate = dunce::simplified(candidate);
        if !candidate.is_absolute() {
            return None;
        }
        let relative = candidate.strip_prefix(lexical_root).ok()?;
        let mut walked = lexical_root.to_path_buf();
        for component in relative.components() {
            let std::path::Component::Normal(segment) = component else {
                return None;
            };
            walked.push(segment);
            let metadata = std::fs::symlink_metadata(&walked).ok()?;
            if is_link_or_reparse(&metadata) {
                return None;
            }
        }
        let metadata = std::fs::symlink_metadata(candidate).ok()?;
        if !metadata.is_file() || is_link_or_reparse(&metadata) {
            return None;
        }
        let canonical = dunce::canonicalize(candidate).ok()?;
        canonical.starts_with(&canonical_root).then_some(canonical)
    };

    Some((validate(cert_path)?, validate(key_path)?))
}

/// SHA-256 in standard base64 with padding — the pin shape iOS and OkHttp
/// compare against, and the one `codevalancheDesktopBridgeTlsContract.cjs`
/// grades the satellite by.
pub(super) fn is_spki_pin(value: &str) -> bool {
    value.len() == 44
        && value.ends_with('=')
        && value[..43]
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'+' || byte == b'/')
}

/// Mint (or reuse) this installation's bridge certificate.
///
/// The envelope carries absolute PEM paths. They are HOST-ONLY: they reach the
/// bridge's https server through the start frame and never cross into the
/// renderer. The one value that travels further — into the pairing QR — is the
/// fingerprint, which deliberately contains no path.
pub(super) fn ensure_certificate(
    executable: &Path,
    state_root: &Path,
    custody: &SpawnCustody<'_>,
    hooks: TlsHooks<'_>,
) -> Option<Result<TlsMaterial, TlsIdentityUnreadable>> {
    if std::fs::create_dir_all(state_root).is_err() {
        return None;
    }
    let args = vec![
        "ensure-certificate".to_owned(),
        "--state-root".to_owned(),
        state_root.to_string_lossy().into_owned(),
    ];
    let environment = child_environment();
    let mut published =
        match spawn_and_publish(executable, &args, &environment, custody, hooks.spawn) {
            Ok(Some(host)) => host,
            Ok(None) | Err(_) => return None,
        };
    if let Some(hook) = hooks.after_publish {
        hook();
    }
    if custody.cancel.cancelled() {
        published.host.shutdown();
        custody.clear_owned(published.lease);
        return None;
    }
    // The satellite reads its one line through `read_to_end`, so EOF is part of
    // the request protocol rather than merely process teardown.
    if published.host.send_then_close_stdin(&json!({})).is_err() {
        published.host.shutdown();
        custody.clear_owned(published.lease);
        return None;
    }
    let envelope = match published.host.recv(TLS_TIMEOUT) {
        Ok(envelope) => envelope,
        Err(_) => {
            published.host.shutdown();
            custody.clear_owned(published.lease);
            return None;
        }
    };
    published.host.shutdown();
    custody.clear_owned(published.lease);
    if envelope.get("code").and_then(Value::as_str) == Some("identity_unreadable") {
        return Some(Err(TlsIdentityUnreadable));
    }
    if envelope.get("type").and_then(Value::as_str) != Some("result") {
        return None;
    }
    let result = envelope.get("result")?;
    if result.get("kind").and_then(Value::as_str) != Some("certificate_ensured") {
        return None;
    }
    let cert_pem_path = PathBuf::from(result.get("certPemPath")?.as_str()?);
    let key_pem_path = PathBuf::from(result.get("keyPemPath")?.as_str()?);
    let spki_sha256 = result.get("spkiSha256Base64")?.as_str()?.to_owned();
    let (cert_pem_path, key_pem_path) =
        validate_tls_material_paths(state_root, &cert_pem_path, &key_pem_path)?;
    if !is_spki_pin(&spki_sha256) {
        return None;
    }
    if let Some(hook) = hooks.after_result {
        hook();
    }
    Some(Ok(TlsMaterial {
        cert_pem_path: cert_pem_path.to_string_lossy().into_owned(),
        key_pem_path: key_pem_path.to_string_lossy().into_owned(),
        spki_sha256,
    }))
}
