mod support;

use codevalanche_contained_fs::{ContainedFs, FsGrant, GrantMode, PARTIAL_PREFIX};
use support::{make_junction, Sandbox};

#[test]
fn component_verification_refuses_a_missing_absolute_path_outside_the_root() {
    let sandbox = Sandbox::new("absolute-component");
    let outside_target = sandbox.outside.join("not-created.txt");
    let root = std::fs::canonicalize(&sandbox.root).expect("canonical root");
    let result = codevalanche_contained_fs::path_guard::verify_contained(
        &root,
        &[outside_target.to_str().expect("fixture path").to_owned()],
    );

    assert!(
        result.is_err(),
        "a missing absolute component must not be certified as contained: {result:?}"
    );
}

#[test]
fn component_verification_refuses_traversal_after_a_missing_directory() {
    let sandbox = Sandbox::new("traversal-component");
    let root = std::fs::canonicalize(&sandbox.root).expect("canonical root");
    let result = codevalanche_contained_fs::path_guard::verify_contained(
        &root,
        &["missing".into(), "..".into(), "..".into(), "outside".into()],
    );

    assert!(
        result.is_err(),
        "a traversal component must not be certified as contained: {result:?}"
    );
}

#[test]
fn list_root_refuses_a_granted_root_replaced_with_an_outside_junction() {
    let sandbox = Sandbox::new("list-root-swap");
    let contained =
        ContainedFs::open(FsGrant::new(&sandbox.root, GrantMode::ReadOnly).expect("grant"));
    std::fs::rename(&sandbox.root, sandbox.root.with_file_name("original-root"))
        .expect("move granted root");
    assert!(make_junction(&sandbox.root, &sandbox.outside));

    assert!(
        contained.list_root().is_err(),
        "listing must not expose entries from outside the granted root"
    );
}

#[test]
fn sweep_root_refuses_a_granted_root_replaced_with_an_outside_junction() {
    let sandbox = Sandbox::new("sweep-root-swap");
    let contained =
        ContainedFs::open(FsGrant::new(&sandbox.root, GrantMode::ReadWrite).expect("grant"));
    let outside_file = sandbox.outside.join(format!("{PARTIAL_PREFIX}outside.tmp"));
    std::fs::write(&outside_file, b"OUTSIDE-DATA").expect("outside file");
    std::fs::rename(&sandbox.root, sandbox.root.with_file_name("original-root"))
        .expect("move granted root");
    assert!(make_junction(&sandbox.root, &sandbox.outside));

    let result = contained.sweep_root();
    assert!(result.is_err(), "sweeping outside the grant must refuse");
    assert_eq!(
        std::fs::read(outside_file).expect("outside file must remain"),
        b"OUTSIDE-DATA"
    );
}
