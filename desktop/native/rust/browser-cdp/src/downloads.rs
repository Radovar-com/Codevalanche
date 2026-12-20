//! Download transaction events are independent of diagnostic retention. Active
//! transfers and unconsumed lifecycle events are never dropped by the 200-row
//! settled-history readout bound.
use serde_json::{json, value::RawValue, Value};
use std::{
    collections::{HashMap, VecDeque},
    path::PathBuf,
};
pub(crate) struct DownloadLedger {
    rows: Vec<Value>,
    events: VecDeque<Value>,
    raw_events: VecDeque<Box<RawValue>>,
    grantors: HashMap<String, Box<RawValue>>,
    directory: Option<PathBuf>,
}
impl DownloadLedger {
    pub fn new(directory: Option<PathBuf>) -> Self {
        Self {
            rows: vec![],
            events: VecDeque::new(),
            raw_events: VecDeque::new(),
            grantors: HashMap::new(),
            directory,
        }
    }
    pub fn rows(&self) -> &[Value] {
        &self.rows
    }
    pub fn drain(&mut self) -> Vec<Value> {
        self.raw_events.clear();
        self.events.drain(..).collect()
    }
    pub fn drain_json(&mut self) -> Vec<Box<RawValue>> {
        self.events.clear();
        self.raw_events.drain(..).collect()
    }
    pub fn begin_raw(
        &mut self,
        params: &Value,
        allowed: bool,
        granted_by: Value,
        raw_granted_by: Box<RawValue>,
    ) {
        let row = json!({"guid":params["guid"],"url":params["url"],"suggestedFilename":params["suggestedFilename"],"receivedBytes":0,"totalBytes":0,"state":"inProgress","allowed":allowed,"grantedBy":granted_by});
        if let Some(guid) = params["guid"].as_str() {
            self.grantors.insert(guid.into(), raw_granted_by);
        }
        let raw_row = self.raw_row(&row);
        self.raw_events.push_back(raw_row);
        self.events.push_back(row.clone());
        self.rows.push(row);
    }
    fn raw_row(&self, row: &Value) -> Box<RawValue> {
        let mut fields = vec![];
        for (key, value) in row.as_object().expect("download row") {
            let value = if key == "grantedBy" {
                row["guid"]
                    .as_str()
                    .and_then(|guid| self.grantors.get(guid))
                    .map(|raw| raw.get().to_owned())
                    .unwrap_or_else(|| value.to_string())
            } else {
                value.to_string()
            };
            fields.push(format!("{}:{value}", json!(key)));
        }
        RawValue::from_string(format!("{{{}}}", fields.join(",")))
            .expect("lossless transaction JSON")
    }
    pub fn progress(&mut self, params: &Value) {
        let Some(index) = self.rows.iter().position(|r| r["guid"] == params["guid"]) else {
            return;
        };
        let terminal = matches!(params["state"].as_str(), Some("completed" | "canceled"));
        let was_terminal = matches!(
            self.rows[index]["state"].as_str(),
            Some("completed" | "canceled")
        );
        for key in ["receivedBytes", "totalBytes", "state"] {
            if let Some(value) = params.get(key) {
                self.rows[index][key] = value.clone();
            }
        }
        if self.rows[index]["state"] == "completed" {
            // Source acceptDownloads uses allowAndName. Its managed staging name is
            // the browser-generated GUID, never a page-supplied suggested filename.
            if let (Some(directory), Some(guid)) = (&self.directory, params["guid"].as_str()) {
                if !guid.is_empty()
                    && guid
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                {
                    let path = directory.join(guid);
                    self.rows[index]["filePath"] = json!(path.to_string_lossy());
                    self.rows[index]["filePresent"] = json!(path.is_file());
                }
            }
        }
        if terminal && !was_terminal {
            self.events.push_back(self.rows[index].clone());
            let raw_row = self.raw_row(&self.rows[index]);
            self.raw_events.push_back(raw_row);
        }
        let mut excess = self
            .rows
            .iter()
            .filter(|r| matches!(r["state"].as_str(), Some("completed" | "canceled")))
            .count()
            .saturating_sub(200);
        let mut removed = vec![];
        self.rows.retain(|row| {
            let settled = matches!(row["state"].as_str(), Some("completed" | "canceled"));
            if settled && excess > 0 {
                excess -= 1;
                if let Some(guid) = row["guid"].as_str() {
                    removed.push(guid.to_owned());
                }
                false
            } else {
                true
            }
        });
        // Terminal events already own complete raw rows. Keep provenance only
        // for rows still visible or active; retention never drops queued data.
        for guid in removed {
            self.grantors.remove(&guid);
        }
    }
}
