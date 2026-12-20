//! The per-install TLS identity the listener serves.
//!
//! The certificate is minted and stored by `codevalanche-bridge-tls` (the shell
//! runs it through `tls_host.rs`); this module only LOADS what it produced:
//! `resolveTlsMaterial` in host.mjs plus the eager, fail-closed read in
//! `createBridge` (server.mjs). A bridge told to serve TLS either holds a
//! servable pair right now or refuses right now; it never quietly opens a
//! plaintext socket instead.

use std::sync::Arc;

use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::ServerConfig;
use serde_json::Value;

/// Largest PEM file accepted (the satellite's own `MAX_PEM_BYTES`).
const MAX_PEM_BYTES: u64 = codevalanche_bridge_tls::MAX_PEM_BYTES as u64;

/// The triple the shell hands over in the `start` frame. Paths are HOST-ONLY:
/// they never appear in a state envelope, an error, or a log line.
#[derive(Clone, PartialEq, Eq)]
pub struct TlsMaterial {
    pub cert_pem_path: String,
    pub key_pem_path: String,
    /// SHA-256 of the SubjectPublicKeyInfo, standard base64: the pin.
    pub spki_sha256: String,
}

impl std::fmt::Debug for TlsMaterial {
    // Paths stay out of any Debug output that might reach a log.
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("TlsMaterial")
            .field("spki_sha256", &self.spki_sha256)
            .finish_non_exhaustive()
    }
}

/// Closed failure codes; they are the `errorDetail` values host.mjs reports.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TlsLoadError {
    /// A field is blank once trimmed.
    OptionsInvalid,
    /// A file could not be read (missing, too large, a directory).
    MaterialUnreadable,
    /// The files were read but do not form a servable pair. Node reported this
    /// class as the generic start failure, so this does too.
    MaterialInvalid,
}

impl TlsLoadError {
    pub fn detail(self) -> &'static str {
        match self {
            Self::OptionsInvalid => "bridge_tls_options_invalid",
            Self::MaterialUnreadable => "bridge_tls_material_unreadable",
            Self::MaterialInvalid => "bridge_start_failed",
        }
    }
}

/// `resolveTlsMaterial`: anything short of the full triple of non-empty
/// strings is no TLS at all, and the bridge then stays on loopback.
pub fn resolve_tls_material(tls: Option<&Value>) -> Option<TlsMaterial> {
    let tls = tls?.as_object()?;
    let field = |name: &str| {
        tls.get(name)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    Some(TlsMaterial {
        cert_pem_path: field("certPemPath")?,
        key_pem_path: field("keyPemPath")?,
        spki_sha256: field("spkiSha256")?,
    })
}

/// A loaded identity, ready to serve.
#[derive(Clone)]
pub struct LoadedTls {
    pub config: Arc<ServerConfig>,
    pub spki_sha256: String,
    /// The served certificate, DER (the relay pins it as its local CA).
    pub certificate_der: Vec<u8>,
}

impl std::fmt::Debug for LoadedTls {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("LoadedTls")
            .field("spki_sha256", &self.spki_sha256)
            .finish_non_exhaustive()
    }
}

fn read_bounded(path: &str) -> Result<Vec<u8>, TlsLoadError> {
    let metadata = std::fs::metadata(path).map_err(|_| TlsLoadError::MaterialUnreadable)?;
    if !metadata.is_file() || metadata.len() > MAX_PEM_BYTES {
        return Err(TlsLoadError::MaterialUnreadable);
    }
    std::fs::read(path).map_err(|_| TlsLoadError::MaterialUnreadable)
}

/// Read and parse the pair, eagerly. The ring provider, TLS 1.2 and 1.3,
/// HTTP/1.1 only (what the phone and the relay speak).
pub fn load_tls(material: &TlsMaterial) -> Result<LoadedTls, TlsLoadError> {
    if material.cert_pem_path.trim().is_empty()
        || material.key_pem_path.trim().is_empty()
        || material.spki_sha256.trim().is_empty()
    {
        return Err(TlsLoadError::OptionsInvalid);
    }
    let cert_pem = read_bounded(&material.cert_pem_path)?;
    let key_pem = read_bounded(&material.key_pem_path)?;
    let certificates: Vec<CertificateDer<'static>> = CertificateDer::pem_slice_iter(&cert_pem)
        .collect::<Result<_, _>>()
        .map_err(|_| TlsLoadError::MaterialInvalid)?;
    let Some(first) = certificates.first() else {
        return Err(TlsLoadError::MaterialInvalid);
    };
    let certificate_der = first.as_ref().to_vec();
    let key = PrivateKeyDer::from_pem_slice(&key_pem).map_err(|_| TlsLoadError::MaterialInvalid)?;
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut config = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|_| TlsLoadError::MaterialInvalid)?
        .with_no_client_auth()
        .with_single_cert(certificates, key)
        .map_err(|_| TlsLoadError::MaterialInvalid)?;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(LoadedTls {
        config: Arc::new(config),
        spki_sha256: material.spki_sha256.clone(),
        certificate_der,
    })
}
