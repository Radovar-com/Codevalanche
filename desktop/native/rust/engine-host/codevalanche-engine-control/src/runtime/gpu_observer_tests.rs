use super::*;

#[test]
fn accept_only_a_single_valid_backing_pid_from_the_host() {
    assert_eq!(backing_pid(&json!({"backingEnginePid":123,"backingEngines":[{"pid":123}]})), Some(123));
    assert_eq!(backing_pid(&json!({"backingEnginePid":123})), Some(123));
    for startup in [
        json!({"pid":123}), json!({"backingEnginePid":0}), json!({"backingEnginePid":-1}),
        json!({"backingEnginePid":4294967296u64}), json!({"backingEnginePid":"123"}),
        json!({"backingEnginePid":123, "backingEngines":[{"pid":124}]}),
        json!({"backingEnginePid":123, "backingEngines":[{"pid":123},{"pid":124}]}),
    ] {
        assert_eq!(backing_pid(&startup), None);
    }
}
