//! Per-request temporary transport. The source ledger is never written here.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use codevalanche_fs_journal::atomic::{open_scratch_file, write_scratch_file};
use std::fs::File;
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::Path;

fn read_snapshot(file: &Path) -> Result<Value, String> {
    let reader = BufReader::new(File::open(file).map_err(|e| e.to_string())?);
    let mut decoder = serde_json::Deserializer::from_reader(reader);
    decoder.disable_recursion_limit();
    Value::deserialize(&mut decoder).map_err(|e| e.to_string())
}
fn write_snapshot(file: &Path, value: &Value) -> Result<(), String> {
    let mut writer = BufWriter::new(open_scratch_file(file).map_err(|e| e.to_string())?);
    let mut serializer = serde_json::Serializer::new(&mut writer);
    value.serialize(&mut serializer).map_err(|e| e.to_string())?;
    writer.flush().map_err(|e| e.to_string())
}
fn execute(input: &Value, domain: fn(&Value) -> Value, directory: &Path) -> Result<Value, String> {
    let mut input = input.clone();
    if input["continuationFile"] == true {
        input["continuation"] = read_snapshot(&directory.join("continuation.json"))?;
        let file = File::open(directory.join("primitives.jsonl")).map_err(|e| e.to_string())?;
        let mut calendar = vec![];
        let mut collation = vec![];
        for line in BufReader::new(file).lines() {
            let row: Value = serde_json::from_str(&line.map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
            match row["kind"].as_str() {
                Some("calendar") => calendar.push(row["value"].clone()),
                Some("collation") => collation.push(row["value"].clone()),
                _ => return Err("Invalid usage runtime primitive.".into()),
            }
        }
        input["calendarPrimitives"] = Value::Array(calendar);
        input["collationPrimitives"] = Value::Array(collation);
    }
    let mut frame = domain(&input);
    if let Some(continuation) = frame.as_object_mut().and_then(|object| object.remove("continuation")) {
        write_snapshot(&directory.join("continuation.json"), &continuation)?;
        frame["continuationFile"] = Value::Bool(true);
        for (field, filename) in [("timestamps", "timestamps.jsonl"), ("collationValues", "collation.jsonl")] {
            if let Some(values) = frame.as_object_mut().and_then(|object| object.remove(field)) {
                let mut writer = BufWriter::new(open_scratch_file(&directory.join(filename)).map_err(|e| e.to_string())?);
                for value in values.as_array().ok_or("Invalid usage primitive array.")? {
                    serde_json::to_writer(&mut writer, value).map_err(|e| e.to_string())?;
                    writer.write_all(b"\n").map_err(|e| e.to_string())?;
                }
                writer.flush().map_err(|e| e.to_string())?;
                frame[format!("{field}File")] = Value::Bool(true);
            }
        }
    }
    if let Some(body) = frame.as_object_mut().and_then(|object| object.remove("bodyJson")) {
        write_scratch_file(&directory.join("body.json"), body.as_str().ok_or("Invalid usage response body.")?.as_bytes()).map_err(|e| e.to_string())?;
        frame["bodyFile"] = Value::Bool(true);
    }
    if let Some(diagnostic) = frame.as_object_mut().and_then(|object| object.remove("jsonParseDiagnostic")) {
        write_scratch_file(&directory.join("diagnostic.json"), diagnostic.as_str().ok_or("Invalid usage diagnostic.")?.as_bytes()).map_err(|e| e.to_string())?;
        frame["jsonParseDiagnosticFile"] = Value::Bool(true);
    }
    Ok(frame)
}
pub fn handle(input: &Value, domain: fn(&Value) -> Value) -> Value {
    let Some(directory) = input["transportDirectory"].as_str() else { return domain(input); };
    match execute(input, domain, Path::new(directory)) {
        Ok(frame) => frame,
        Err(message) => json!({"transportError": message}),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    fn directory() -> std::path::PathBuf {
        /// Two tests that start in the same tick of the clock must not share one folder.
        static FIXTURES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let suffix = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("usage-transport-{}-{suffix}-{}", std::process::id(), FIXTURES.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
        fs::create_dir(&dir).unwrap();
        dir
    }
    fn domain(input: &Value) -> Value {
        if input.get("continuation").is_some() {
            json!({"status": 200, "bodyJson": json!({"snapshot": input["continuation"], "calendar": input["calendarPrimitives"], "collation": input["collationPrimitives"]}).to_string()})
        } else {
            json!({"continuation": {"event": "unchanged"}, "timestamps": ["2026-10-27T00:00:00Z"], "collationValues": ["é", "é"]})
        }
    }
    #[test]
    fn continuation_and_runtime_values_travel_as_files_and_keep_the_same_snapshot() {
        let dir = directory();
        let first = handle(&json!({"transportDirectory": dir}), domain);
        assert_eq!(first, json!({"continuationFile": true, "timestampsFile": true, "collationValuesFile": true}));
        assert!(fs::read_to_string(dir.join("timestamps.jsonl")).unwrap().starts_with("\"2026"));
        fs::write(dir.join("primitives.jsonl"), "{\"kind\":\"calendar\",\"value\":[\"2026-10-27T00:00:00Z\",\"2026-10-27\"]}\n{\"kind\":\"collation\",\"value\":[\"é\",\"é\"]}\n").unwrap();
        let second = handle(&json!({"transportDirectory":dir, "continuationFile":true}), domain);
        assert_eq!(second, json!({"status": 200, "bodyFile": true}));
        let body: Value = serde_json::from_slice(&fs::read(dir.join("body.json")).unwrap()).unwrap();
        assert_eq!(body["snapshot"], json!({"event":"unchanged"}));
        assert_eq!(body["collation"], json!([["é", "é"]]));
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn snapshot_transport_does_not_add_the_serde_default_depth_limit() {
        let dir = directory();
        let mut snapshot = json!("leaf");
        for _ in 0..200 { snapshot = json!([snapshot]); }
        write_snapshot(&dir.join("snapshot.json"), &snapshot).unwrap();
        assert_eq!(read_snapshot(&dir.join("snapshot.json")).unwrap(), snapshot);
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn a_failed_transport_is_explicit_and_never_returns_a_success_body() {
        let dir = directory();
        fs::remove_dir(&dir).unwrap();
        let result = handle(&json!({"transportDirectory":dir}), domain);
        assert!(result["transportError"].is_string());
        assert!(result.get("bodyFile").is_none());
    }
}
