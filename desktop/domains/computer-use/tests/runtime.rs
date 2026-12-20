use codevalanche_computer_use_domain::*;
#[test]
fn disabled_status_does_not_advertise_native_access() {
    let status = disabled_status();
    assert_eq!(status["enabled"], false);
    assert_eq!(status["activeSession"], serde_json::Value::Null);
    assert_eq!(status["apps"], serde_json::json!([]));
    assert_eq!(status["capabilities"]["capture"], false);
}
