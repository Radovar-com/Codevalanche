'use strict';

// Contract reader for the codevalanche-bridge-tls Rust satellite
// (desktop/native/rust/codevalanche-bridge-tls). One command, one envelope:
//
//   ensure-certificate --state-root <absolute>   one JSON line on stdin,
//   one JSON envelope line on stdout:
//     {"type":"result","result":{"kind":"certificate_ensured",
//       "certPemPath":...,"keyPemPath":...,"spkiSha256Base64":...,"created":bool}}
//   | {"type":"refusal","code":...}
//   exit 0 result / 2 typed refusal / 1 internal.
//
// This module is the grading authority the Rust satellite registry names
// (tests/helpers/rustSatelliteRegistry.mts). It was also the validator the
// Electron runner (`bridge-tls.cjs`, deleted with the shell) consumed; the Tauri
// shell now resolves and runs the satellite in Rust
// (desktop/src-tauri/src/commands/authorities/mobile_bridge.rs).
//
// Custody note: the envelope carries absolute PEM paths. They are HOST-ONLY
// (the desktop shell hands them to the bridge's https server); nothing here may be
// forwarded to a renderer. The one renderer/phone-visible value is the SPKI
// fingerprint, which deliberately contains no path.

const path = require('node:path');

const CODEVALANCHE_DESKTOP_BRIDGE_TLS_RESULT_KINDS = Object.freeze(['certificate_ensured']);

const CODEVALANCHE_DESKTOP_BRIDGE_TLS_REFUSAL_CODES = Object.freeze([
  'root_not_absolute',
  'store_io',
  'identity_unreadable',
  'certificate_generate_failed',
  'usage_invalid',
  'frame_malformed',
  'frame_oversize',
  'frame_read_failed',
]);

// SHA-256 (32 bytes) in standard base64 with padding: 43 payload chars + '='.
// This is the HPKP pin-sha256 shape iOS and OkHttp pin against.
const CODEVALANCHE_DESKTOP_BRIDGE_TLS_SPKI_SHA256_PATTERN = /^[A-Za-z0-9+/]{43}=$/;

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse and validate one host response line. Throws with a typed message on
 * every malformed shape; returns a frozen envelope otherwise.
 */
function readCodevalancheDesktopBridgeTlsResponse(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('bridge_tls_response_not_json');
  }
  if (!isRecord(parsed)) throw new Error('bridge_tls_response_not_object');

  if (parsed.type === 'refusal') {
    const code = parsed.code;
    if (typeof code !== 'string' || !code.trim()) {
      throw new Error('bridge_tls_refusal_without_code');
    }
    if (!CODEVALANCHE_DESKTOP_BRIDGE_TLS_REFUSAL_CODES.includes(code)) {
      throw new Error(`bridge_tls_refusal_code_unknown:${code}`);
    }
    return Object.freeze({ type: 'refusal', code });
  }

  if (parsed.type !== 'result' || !isRecord(parsed.result)) {
    throw new Error('bridge_tls_response_type_unknown');
  }
  const result = parsed.result;
  if (typeof result.kind !== 'string'
      || !CODEVALANCHE_DESKTOP_BRIDGE_TLS_RESULT_KINDS.includes(result.kind)) {
    throw new Error('bridge_tls_result_kind_unknown');
  }
  const { certPemPath, keyPemPath, spkiSha256Base64, created } = result;
  if (typeof certPemPath !== 'string' || !path.isAbsolute(certPemPath)) {
    throw new Error('bridge_tls_cert_path_invalid');
  }
  if (typeof keyPemPath !== 'string' || !path.isAbsolute(keyPemPath)) {
    throw new Error('bridge_tls_key_path_invalid');
  }
  if (typeof spkiSha256Base64 !== 'string'
      || !CODEVALANCHE_DESKTOP_BRIDGE_TLS_SPKI_SHA256_PATTERN.test(spkiSha256Base64)) {
    throw new Error('bridge_tls_fingerprint_invalid');
  }
  if (typeof created !== 'boolean') {
    throw new Error('bridge_tls_created_flag_invalid');
  }
  return Object.freeze({
    type: 'result',
    kind: result.kind,
    certPemPath,
    keyPemPath,
    spkiSha256Base64,
    created,
  });
}

module.exports = {
  CODEVALANCHE_DESKTOP_BRIDGE_TLS_RESULT_KINDS,
  CODEVALANCHE_DESKTOP_BRIDGE_TLS_REFUSAL_CODES,
  CODEVALANCHE_DESKTOP_BRIDGE_TLS_SPKI_SHA256_PATTERN,
  readCodevalancheDesktopBridgeTlsResponse,
};
