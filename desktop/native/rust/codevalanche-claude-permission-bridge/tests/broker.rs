//! Native broker JSON number and key serialization.
use serde_json::Value;

#[test]
fn javascript_number_and_key_order() {
    use codevalanche_claude_permission_bridge::broker::js_stringify;
    let parsed: Value = serde_json::from_str(r#"{"b":1.0,"10":1e21,"9":1.5e-7,"x":[-0.0,123456789012345678901234,0.000001,1e-7,100,2.5e+300]}"#).unwrap();
    assert_eq!(js_stringify(&parsed), r#"{"9":1.5e-7,"10":1e+21,"b":1,"x":[0,1.2345678901234569e+23,0.000001,1e-7,100,2.5e+300]}"#);
}
