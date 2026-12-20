//! CV-016 (security audit, 17 Oct 2026): the updater verifier is admitted only
//! with the exact bytes whose SHA-256 is compiled into the shell.

use tempfile::tempdir;

use super::fixtures::{manifest_for, sha256_hex, write_verifier, INSTALLER_NAME};
use super::tests::{lifecycle_config, staged_with_trusted_pins};
use super::*;

/// CV-016 (audit 17 Oct 2026): replacing the verifier AND rewriting its
/// sibling manifest to agree is exactly the attack the manifest cannot see.
/// The hash compiled into the shell refuses it, before the satellite runs
/// (resolve) and again under the lock (the production runner).
#[test]
fn cv016_a_replaced_verifier_with_a_matching_rewritten_manifest_is_refused() {
    let directory = tempdir().expect("tempdir");
    let genuine = b"MZ genuine verifier\n";
    let compiled = sha256_hex(genuine);
    let exe = write_verifier(directory.path(), genuine, Some(manifest_for(genuine)));
    assert_eq!(
        resolve_packaged_verifier(Some(directory.path()), Some(&compiled)).as_deref(),
        Ok(exe.as_path())
    );
    assert!(lock_packaged_verifier(&exe, Some(&compiled)).is_some());

    // The coordinated replacement: new bytes, and a manifest that agrees.
    let hostile = b"MZ attacker verifier\n";
    write_verifier(directory.path(), hostile, Some(manifest_for(hostile)));
    assert!(
        verifier_matches_sibling_manifest(&exe),
        "the sibling proof alone is satisfied"
    );
    assert_eq!(
        resolve_packaged_verifier(Some(directory.path()), Some(&compiled)),
        Err(VERIFIER_INTEGRITY_INVALID)
    );
    assert!(lock_packaged_verifier(&exe, Some(&compiled)).is_none());
    let runner =
        production_handoff_runner(std::time::Duration::from_secs(5), Some(compiled.clone()));
    let output = runner(&HandoffInvocation {
        executable_path: exe.clone(),
        arguments: Vec::new(),
        stdin_frame: Vec::new(),
        receipt_path: directory.path().join("receipt.json"),
        operation_id: "cv016".to_owned(),
        reconcile: false,
    });
    assert_eq!(output.exit_code, None, "the replaced verifier never ran");
    assert!(output.stdout.is_empty());

    // A shell that was built with no pin refuses every verifier.
    write_verifier(directory.path(), genuine, Some(manifest_for(genuine)));
    assert_eq!(
        resolve_packaged_verifier(Some(directory.path()), None),
        Err(VERIFIER_PIN_MISSING)
    );
    assert!(lock_packaged_verifier(&exe, None).is_none());
}

/// CV-016 through the authority: a coordinated replacement is refused
/// before authorization, so nothing is quiesced, exited or run.
#[test]
fn cv016_the_handoff_refuses_a_replaced_verifier_before_it_runs() {
    let directory = tempdir().expect("tempdir");
    staged_with_trusted_pins(directory.path(), "0.2.0", INSTALLER_NAME);
    let config = lifecycle_config(
        directory.path(),
        std::sync::Arc::new(|_| panic!("a replaced verifier must never be invoked")),
        std::sync::Arc::new(|_, _| Ok(())),
        std::sync::Arc::new(|| panic!("never quiesce for an unproven verifier")),
        std::sync::Arc::new(|| panic!("never exit for an unproven verifier")),
    );
    let native = config.packaged_native_dir.clone().expect("native");
    let hostile = b"MZ attacker verifier\n";
    write_verifier(&native, hostile, Some(manifest_for(hostile)));
    let authority = UpdateHandoffAuthority::new(config);
    assert_eq!(
        authority.open("0.2.0"),
        json!({ "ok": false, "error": VERIFIER_INTEGRITY_INVALID })
    );
    assert_eq!(
        authority.install("0.2.0", false),
        json!({ "ok": false, "error": VERIFIER_INTEGRITY_INVALID })
    );
}
