use codevalanche_safe_reset::{apply_shown_reset, preview_reset, ResetRequest, ShownFolder};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Read;
use std::path::PathBuf;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorEnvelope {
    ok: bool,
    code: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HostRequest {
    operation: String,
    request: ResetRequest,
    #[serde(default)]
    confirmed_plan_id: Option<String>,
    #[serde(default)]
    shown_folders: Vec<ShownFolder>,
}

fn main() {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    let outcome = if args.is_empty() {
        run_stdin()
    } else {
        run_args(&args)
    };
    match outcome {
        Ok(value) => {
            println!(
                "{}",
                serde_json::to_string(&value).expect("serialize response")
            );
        }
        Err(code) => {
            println!(
                "{}",
                serde_json::to_string(&ErrorEnvelope {
                    ok: false,
                    code: code.clone(),
                })
                .expect("serialize refusal")
            );
            std::process::exit(2);
        }
    }
}

fn run_stdin() -> Result<serde_json::Value, String> {
    let mut bytes = Vec::new();
    std::io::stdin()
        .take(1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "request_read_failed".to_string())?;
    if bytes.len() > 1024 * 1024 {
        return Err("request_invalid".to_string());
    }
    let input: HostRequest =
        serde_json::from_slice(&bytes).map_err(|_| "request_invalid".to_string())?;
    execute(
        &input.operation,
        &input.request,
        input.confirmed_plan_id.as_deref(),
        &input.shown_folders,
    )
}

fn run_args(args: &[String]) -> Result<serde_json::Value, String> {
    let operation = args
        .first()
        .map(String::as_str)
        .ok_or("missing_operation")?;
    let request_path = argument(args, "--request").ok_or("missing_request_path")?;
    let request_bytes = fs::read(PathBuf::from(request_path)).map_err(|_| "request_read_failed")?;
    let request: ResetRequest =
        serde_json::from_slice(&request_bytes).map_err(|_| "request_invalid")?;
    execute(operation, &request, argument(args, "--plan-id"), &[])
}

fn execute(
    operation: &str,
    request: &ResetRequest,
    confirmed_plan_id: Option<&str>,
    shown_folders: &[ShownFolder],
) -> Result<serde_json::Value, String> {
    match operation {
        "preview" => preview_reset(request)
            .map(|plan| serde_json::json!({ "ok": true, "plan": plan }))
            .map_err(|error| error.code().to_string()),
        "apply" => {
            let plan_id = confirmed_plan_id.ok_or("missing_plan_id")?;
            apply_shown_reset(request, plan_id, shown_folders)
                .map(|report| serde_json::json!({ "ok": true, "report": report }))
                .map_err(|error| error.code().to_string())
        }
        _ => Err("unsupported_operation".to_string()),
    }
}

fn argument<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
    args.windows(2)
        .find(|pair| pair[0] == name)
        .map(|pair| pair[1].as_str())
}
