use codevalanche_agent_runtime::runtime::receipts::{receipt_mac, ReceiptKey};
use serde_json::Value;

#[test]
fn existing_signed_node_receipt_reopens_and_tampering_is_not_empty_state() {
    use codevalanche_agent_control::steer::ReceiptAuthority;
    use codevalanche_agent_runtime::runtime::receipts::ReceiptStore;
    let f: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/run-domain-node.json"
    ))
    .unwrap();
    let r = &f["receipts"];
    let tmp =
        tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required"))
            .unwrap();
    let dir = tmp
        .path()
        .join("steer-receipts-v1")
        .join(r["runKey"].as_str().unwrap());
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join(r["filename"].as_str().unwrap());
    std::fs::write(&file, serde_json::to_vec(&r["envelope"]).unwrap()).unwrap();
    let mut authority = ReceiptAuthority {
        persistence: ReceiptStore::open(
            tmp.path(),
            ReceiptKey::new(r["secret"].as_str().unwrap().into()).unwrap(),
        )
        .unwrap(),
    };
    assert_eq!(
        authority
            .read(
                &r["intent"]["scope"],
                r["intent"]["message"].as_str().unwrap()
            )
            .unwrap(),
        r["complete"]
    );
    let mut bad = r["envelope"].clone();
    bad["receipt"]["phase"] = serde_json::json!("dispatching");
    std::fs::write(&file, serde_json::to_vec(&bad).unwrap()).unwrap();
    assert_eq!(
        authority
            .read(
                &r["intent"]["scope"],
                r["intent"]["message"].as_str().unwrap()
            )
            .unwrap_err(),
        "steer_receipt_invalid"
    );
}
