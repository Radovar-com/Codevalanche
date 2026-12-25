//! What one operation may hold.
use super::*;

pub(super) fn wire(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.len() <= 128
            && (s == "0"
                || s.as_bytes()
                    .first()
                    .is_some_and(|b| b.is_ascii_digit() && *b != b'0')
                    && s.bytes().all(|b| b.is_ascii_digit()))
    })
}

pub(super) fn canonical_time(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        chrono::DateTime::parse_from_rfc3339(s).is_ok_and(|t| {
            t.with_timezone(&chrono::Utc)
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
                == s
        })
    })
}

pub(super) fn valid_operation(o: &Value) -> bool {
    let p = &o["payload"];
    let a = &p["authority"];
    let b = &p["budget"];
    closed(
        o,
        &[
            "schemaVersion",
            "ownerId",
            "runtimeInstanceId",
            "generation",
            "seq",
            "occurredAt",
            "payload",
        ],
    ) && o["schemaVersion"] == 1
        && identifier(&o["ownerId"], 128)
        && instance_id(&o["runtimeInstanceId"])
        && wire(&o["generation"])
        && wire(&o["seq"])
        && canonical_time(&o["occurredAt"])
        && closed(
            p,
            &[
                "version",
                "operationId",
                "authority",
                "budget",
                "deadlineAt",
                "cancelEpoch",
                "outcome",
            ],
        )
        && p["version"] == 1
        && identifier(&p["operationId"], 256)
        && closed(a, &["state", "grantRef"])
        && ["not_required", "not_evaluated", "granted", "denied"].contains(&text(&a["state"]))
        && (a["grantRef"].is_null() || a["grantRef"].as_str().is_some_and(valid_ref))
        && ((a["state"] == "granted") == !a["grantRef"].is_null())
        && closed(b, &["snapshotEventSeq", "exhausted"])
        && b["exhausted"].is_boolean()
        && (b["snapshotEventSeq"].is_null() || wire(&b["snapshotEventSeq"]))
        && (p["deadlineAt"].is_null() || canonical_time(&p["deadlineAt"]))
        && wire(&p["cancelEpoch"])
        && [
            "pending",
            "success",
            "rejected",
            "cancelled",
            "timed_out",
            "failed",
            "interrupted",
        ]
        .contains(&text(&p["outcome"]))
}

pub(super) fn increment(s: &str) -> Result<String, ()> {
    let mut d = s.as_bytes().to_vec();
    let mut carry = true;
    for n in d.iter_mut().rev() {
        if !carry {
            break;
        }
        if *n == b'9' {
            *n = b'0';
        } else {
            *n += 1;
            carry = false;
        }
    }
    if carry {
        d.insert(0, b'1');
    }
    if d.len() > 128 {
        return Err(());
    }
    String::from_utf8(d).map_err(|_| ())
}
