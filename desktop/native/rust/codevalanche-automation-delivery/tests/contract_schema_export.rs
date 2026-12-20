use codevalanche_automation_delivery::{DeliveryLeaseV1, DeliveryIdentityV1, AuthorityProjectionV1};
use serde_json::{json, Value};

#[test]
fn export_serialized_contract() {
    let mut generator = schemars::generate::SchemaSettings::draft07().for_serialize().into_generator();
    let _ = generator.subschema_for::<AuthorityProjectionV1>();
    let schema = generator.into_root_schema_for::<DeliveryLeaseV1>();
    let mut document = serde_json::to_value(schema).unwrap();
    let mut lease = document.as_object().unwrap().clone();
    lease.remove("definitions");
    lease.remove("$schema");
    document["definitions"]["DeliveryLeaseV1"] = Value::Object(lease);
    // Sorted keys whatever serde_json features the workspace unifies
    // (preserve_order keeps insertion order; the committed schema is sorted).
    let encoded = format!("{}\n", serde_json::to_string_pretty(&sorted(document)).unwrap());
    if let Ok(out) = std::env::var("ASTRA107_SCHEMA_OUT") {
        std::fs::write(out, encoded).unwrap();
    } else {
        assert_eq!(encoded, std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../lib/generated/contracts/automation-delivery/schema.json")).expect("missing schema: run npm run contracts:generate"),
            "Rust schema drift: run npm run contracts:generate");
    }
}

fn sorted(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut entries: Vec<_> = map.into_iter().collect();
            entries.sort_by(|a, b| a.0.cmp(&b.0));
            Value::Object(entries.into_iter().map(|(k, v)| (k, sorted(v))).collect())
        }
        Value::Array(items) => Value::Array(items.into_iter().map(sorted).collect()),
        other => other,
    }
}

#[test]
fn today_claim_and_all_identity_branches_keep_the_same_wire_data() {
    let claim: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/contracts/astra107-claim.json")).unwrap();
    let projection: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/contracts/astra107-projection.json")).unwrap();
    let decoded: AuthorityProjectionV1 = serde_json::from_value(projection.clone()).unwrap();
    assert_eq!(serde_json::to_value(decoded).unwrap(), projection);
    let lease = claim["result"]["lease"].clone();
    let decoded: DeliveryLeaseV1 = serde_json::from_value(lease.clone()).unwrap();
    assert_eq!(serde_json::to_value(decoded).unwrap(), lease);
    for identity in [
        json!({"type":"manual","authorityId":lease["authorityId"],"invocationSequence":1,"manualOfRunId":null}),
        json!({"type":"retry","authorityId":lease["authorityId"],"rootOccurrenceId":"occurrence","sourceDeliveryId":"delivery","sourceRunId":"run","attempt":2}),
        lease["identity"].clone(),
    ] {
        let decoded: DeliveryIdentityV1 = serde_json::from_value(identity.clone()).unwrap();
        assert_eq!(serde_json::to_value(decoded).unwrap(), identity);
    }
}
