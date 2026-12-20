use super::*;
#[test]
fn surrogate_and_js_key_order_are_preserved() {
    let j: Json = serde_json::from_str(r#"{"z":"\ud800","2":2,"1":1,"\udfff":"x"}"#).unwrap();
    assert_eq!(j.get("z").string().unwrap().units(), &[0xd800]);
    assert_eq!(
        j.stringify(true),
        "{\n  \"1\": 1,\n  \"2\": 2,\n  \"z\": \"\\ud800\",\n  \"\\udfff\": \"x\"\n}"
    );
}
