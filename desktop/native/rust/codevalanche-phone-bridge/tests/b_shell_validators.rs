//! The copies of the shell's validators used by the pairing tests must be the
//! shell's own code: every guarded function in b_support/shell_validators.rs
//! appears verbatim in desktop/src-tauri/src/commands/mobile_bridge.rs.
//!
//! The copies are pinned to mobile_bridge.rs at d1517b9d55 (the QR's optional
//! `hostName`, and the Devices screen's rename/revoke-all/deviceKind). On a
//! branch whose shell predates that contract (no `hostName` in the shell yet),
//! the byte-for-byte check runs once the branches meet; until then only the
//! unchanged functions are compared.
mod b_support;

const GUARDED: [&str; 13] = [
    "is_device_id",
    "has_exact_keys",
    "is_count",
    "is_https_endpoint",
    "is_https_endpoints",
    "validate_pairing_result",
    "is_relay_qr_descriptor",
    "is_device_rename",
    "validate_device_list_result",
    "is_closed_failure",
    "validate_rename_result",
    "validate_revoke_all_result",
    "validate_revocation_result",
];
/// Functions d1517b9d55 (and the Devices work merged with it) changed or added.
const NEWER_THAN_OLD_SHELLS: [&str; 6] = [
    "validate_pairing_result",
    "is_device_rename",
    "validate_device_list_result",
    "is_closed_failure",
    "validate_rename_result",
    "validate_revoke_all_result",
];

#[test]
fn the_guarded_validator_copies_are_verbatim_from_the_shell() {
    let shell = include_str!("../../../../src-tauri/src/commands/mobile_bridge.rs").replace("\r\n", "\n");
    let copy = include_str!("b_support/shell_validators.rs").replace("\r\n", "\n");
    let guarded = copy.split("// ---- guarded ----").nth(1).unwrap().split("// ---- end guarded ----").next().unwrap();
    let shell_has_contract = shell.contains("&[\"relay\", \"hostName\"]");
    // Each guarded function whole: from its `fn` line to the first closing `}`
    // at column 0.
    let function = |name: &str| -> &str {
        let start = guarded.find(&format!("\nfn {name}(")).unwrap_or_else(|| panic!("{name} missing from the copy")) + 1;
        let end = start + guarded[start..].find("\n}\n").unwrap() + 2;
        &guarded[start..end]
    };
    let mut names: Vec<&str> = guarded
        .lines()
        .filter_map(|line| line.strip_prefix("fn ")?.split('(').next())
        .collect();
    names.sort_unstable();
    let mut expected = GUARDED;
    expected.sort_unstable();
    assert_eq!(names, expected, "the guarded set");
    for name in GUARDED {
        if !shell_has_contract && NEWER_THAN_OLD_SHELLS.contains(&name) {
            continue;
        }
        assert!(shell.contains(function(name)), "drifted from the shell: {name}");
    }
    assert!(shell.contains("const JS_MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;"));
    // The copy itself carries the hostName contract either way.
    assert!(copy.contains("&[\"relay\", \"hostName\"]"));
}
