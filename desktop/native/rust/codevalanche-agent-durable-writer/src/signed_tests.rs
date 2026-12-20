use super::*;

fn entry() -> Value {
    let mut row = json!({"line":347033,"seq":47,"v":1,"algorithm":"hmac-sha256",
        "eventHash":format!("sha256:{}","a".repeat(64)),"previousMac":"e".repeat(64),
        "runId":"run_2900_00000000-0000-4000-8000-000000000000","keyId":"fixture"});
    row["mac"] = json!(mac("fixture", &row));
    row
}

#[test]
fn signed_rows_keep_exact_json_order_and_reject_any_changed_field() {
    let bytes: Vec<u8> = (0..=255).collect();
    let expected: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(encoding::hex(&bytes), expected);
    for mut row in [
        json!({}),
        json!({"n": 0.0000000002,"value":null,"macNested":{"mac":"keep","🙂":["\\\"","a\nb"]}}),
        json!({"𐀀":42, "\u{e000}":"\t","2":2,"10":0.0, "key":-0.0, "unicode":"a\u{001f}Ж"}),
        json!({"n": 9_007_199_254_740_993_u64,"v":true, "literal":"&<>\n"}),
    ] {
        let baseline = mac("key", &row);
        assert!(signed(&row, "key").is_err());
        row["mac"] = json!(baseline);
        assert!(signed(&row, "key").is_ok());
        row["unexpected"] = json!(null);
        assert!(signed(&row, "key").is_err());
    }
    let row = entry();
    assert!(signed(&row, "fixture").is_ok());
    for name in row.as_object().unwrap().keys() {
        let mut changed = row.clone();
        changed[name] = Value::Null;
        assert!(signed(&changed, "fixture").is_err(), "{name}");
    }
}

#[test]
#[ignore = "release microbenchmark; no CI scheduling assumptions"]
fn signed_audit_cost() {
    use std::{hint::black_box, time::Instant};
    let row = entry();
    let baseline = |v: &Value| {
        let mut unsigned = v.clone();
        let m = unsigned
            .as_object_mut()
            .unwrap()
            .shift_remove("mac")
            .unwrap();
        let bytes = encoding::hmac(b"fixture", stringify(&unsigned, true).as_bytes());
        m == bytes.iter().map(|b| format!("{b:02x}")).collect::<String>()
    };
    let measure = |f: &dyn Fn(&Value) -> bool| {
        let start = Instant::now();
        for _ in 0..30_000 {
            assert!(f(black_box(&row)));
        }
        start.elapsed().as_micros()
    };
    let mut previous = Vec::new();
    let mut measured = Vec::new();
    for i in 0..5 {
        let candidate = |row: &Value| signed(row, "fixture").is_ok();
        if i % 2 == 0 {
            previous.push(measure(&baseline));
        }
        measured.push(measure(&candidate));
        if i % 2 != 0 {
            previous.push(measure(&baseline));
        }
    }
    eprintln!("30000 audit entries us: previous={previous:?}, measured={measured:?}");
    previous.sort();
    measured.sort();
    assert!(
        measured[2] * 100 < previous[2] * 85,
        "insufficient repeatable improvement"
    );
}
