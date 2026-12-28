//! Strip only the four explicitly confirmed routing fields. The remaining
//! three keys must still pass the ordinary text-only job parser.
use serde_json::{json, Value};

pub struct PostRoute {
    pub driver: String,
    model: String,
    connection: String,
}

fn instance(id: &str) -> bool {
    let Some(uuid) = id.strip_prefix("cvconn_") else {
        return false;
    };
    uuid.len() == 36
        && uuid.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            14 => b == b'4',
            19 => matches!(b, b'8' | b'9' | b'a' | b'b'),
            _ => b.is_ascii_hexdigit() && !b.is_ascii_uppercase(),
        })
}

pub fn take(request: &mut Value) -> Option<PostRoute> {
    let fields = request.as_object_mut()?;
    if fields.len() != 7 || fields.remove("textOnlyConfirmed")? != true {
        return None;
    }
    let driver = fields.remove("driverId")?.as_str()?.to_owned();
    let model = fields.remove("modelId")?.as_str()?.to_owned();
    let connection = fields.remove("connectionId")?.as_str()?.to_owned();
    if !matches!(driver.as_str(), "anthropic" | "gemini")
        || !instance(&connection)
        || !(1..=192).contains(&model.len())
        || matches!(
            model.to_ascii_lowercase().as_str(),
            "auto" | "codevalanche-auto"
        )
        || !model
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return None;
    }
    Some(PostRoute {
        driver,
        model,
        connection,
    })
}

impl PostRoute {
    // This native public inventory contains the API entries only. Studio adds
    // CLI accounts separately in feed/projection.rs, even for the same driver.
    pub fn allows_api(&self, state: &str, inventory: &Value) -> bool {
        if state != "current" {
            return false;
        }
        let Some(rows) = inventory["connections"].as_array() else {
            return false;
        };
        let mut matches = rows
            .iter()
            .filter(|row| row["connectionId"] == self.connection.as_str());
        let Some(row) = matches.next() else {
            return false;
        };
        matches.next().is_none()
            && row["providerId"] == self.driver.as_str()
            && row["mutationState"] == "idle"
            && row["pendingMutationId"].is_null()
            && row["configurationState"].is_null()
            && row["credentialRef"].is_object()
            && row["activation"]["connectionId"] == self.connection.as_str()
            && row["activation"]["policyId"] == "codevalanche-api-key"
            && row["activation"]["enabledForNewRuns"] == true
    }

    pub fn options(&self, prompt: &str) -> Value {
        json!({
            "modelId": format!("{}:{}", self.driver, self.model),
            "connectionId": self.connection,
            "prompt": prompt,
            "maxOutputTokens": 2048,
            "billingMode": "metered_api",
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::text;
    use super::*;

    fn approved() -> Value {
        json!({"jobId":"a","kind":"montage","prompt":"edit","textOnlyConfirmed":true,
            "driverId":"gemini","modelId":"gemini-test",
            "connectionId":"cvconn_00000000-0000-4000-8000-000000000000"})
    }

    #[test]
    fn exact_route_options_without_workspace_or_history() {
        let mut request = approved();
        let selection = take(&mut request).unwrap();
        let (_, _, prompt) = text::parse(&request).unwrap();
        assert_eq!(selection.driver, "gemini");
        assert_eq!(
            selection.options(prompt),
            json!({"connectionId":approved()["connectionId"],
            "modelId":"gemini:gemini-test","prompt":"edit","maxOutputTokens":2048,"billingMode":"metered_api"})
        );
    }

    #[test]
    fn only_a_current_active_api_entry_with_the_exact_binding_is_eligible() {
        for driver in ["anthropic", "gemini"] {
            let mut request = approved();
            request["driverId"] = json!(driver);
            let selection = take(&mut request).unwrap();
            let id = &selection.connection;
            let row = json!({"connectionId":id, "providerId":driver, "mutationState":"idle",
                "credentialRef":{}, "activation":{"connectionId":id, "policyId":"codevalanche-api-key", "enabledForNewRuns":true}});
            let inventory = json!({"connections":[row]});
            assert!(selection.allows_api("current", &inventory));
            let mut cli = inventory.clone();
            cli["connections"][0]["activation"]["policyId"] = json!("official_login");
            assert!(!selection.allows_api("current", &cli));
            for state in ["cold", "stale"] {
                assert!(!selection.allows_api(state, &inventory));
            }
            for other in [
                json!({"connections":[],"accounts":[row],"slots":[row]}),
                json!({"connections":[row,row]}),
                json!({"connections":[{"connectionId":id,"driverId":driver,"kind":"native_account","method":"official_login"}]}),
            ] {
                assert!(!selection.allows_api("current", &other));
            }
            for (key, bad) in [
                ("providerId", json!("anthropic-cli")),
                ("connectionId", json!("other")),
                ("mutationState", json!("prepared")),
                ("credentialRef", Value::Null),
                (
                    "activation",
                    json!({"connectionId":id,"enabledForNewRuns":false}),
                ),
                ("configurationState", json!("unsupported_version")),
            ] {
                let mut other = inventory.clone();
                other["connections"][0][key] = bad;
                assert!(!selection.allows_api("current", &other));
            }
        }
    }

    #[test]
    fn no_implicit_route_or_unapproved_connection() {
        for (key, bad) in [
            ("textOnlyConfirmed", json!(false)),
            ("textOnlyConfirmed", json!("true")),
            ("driverId", json!("codex")),
            ("driverId", json!("anthropic-cli")),
            ("modelId", json!("anthropic:other")),
            ("modelId", json!("auto")),
            ("connectionId", json!("default")),
            ("connectionId", json!("cvconn_bad")),
            ("files", json!([])),
            ("tools", json!([])),
        ] {
            let mut request = approved();
            request[key] = bad;
            assert!(take(&mut request).is_none());
        }
    }
}
