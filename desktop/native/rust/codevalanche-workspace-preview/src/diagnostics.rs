use regex::Regex;
use serde_json::{json, Value};
pub fn report(id: &str, session: &Value, log: &str, now: &str) -> Value {
    let mut findings = vec![];
    let status = session["status"].as_str().unwrap_or("idle");
    if let Some(error) = session["error"].as_str() {
        findings
            .push(json!({"severity":"error","source":"session","lineNumber":null,"message":error}))
    }
    let message = match status {
        "idle" => Some(("info", "Preview has not been started yet.".into())),
        "installing" | "starting" => Some((
            "warning",
            format!("Preview is still {status}; runtime validation is not complete yet."),
        )),
        "stopped" => Some((
            "warning",
            "Preview is stopped; runtime validation is stale until it is started again.".into(),
        )),
        _ => None,
    };
    if let Some((severity, message)) = message {
        findings.push(
            json!({"severity":severity,"source":"session","lineNumber":null,"message":message}),
        )
    }
    let error=Regex::new(r"(?i)\b(error|failed|exception|syntaxerror|typeerror|referenceerror|module not found|command failed|enoent|eaddrinuse|client component|use client|event handlers cannot be passed)\b").unwrap();
    let warn = Regex::new(r"(?i)\b(warn|warning|deprecated|compiled with warnings)\b").unwrap();
    let success =
        Regex::new(r"(?i)^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\s+\S+\s+[1-3]\d{2}\b")
            .unwrap();
    let lines: Vec<_> = log.lines().collect();
    for (i, line) in lines.iter().enumerate() {
        let line = line.trim();
        if line.is_empty() || success.is_match(line) {
            continue;
        }
        let severity = if error.is_match(line) {
            "error"
        } else if warn.is_match(line) {
            "warning"
        } else {
            continue;
        };
        let message = lines[i..lines.len().min(i + 3)]
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" | ")
            .chars()
            .take(500)
            .collect::<String>();
        findings
            .push(json!({"severity":severity,"source":"log","lineNumber":i+1,"message":message}));
    }
    findings.sort_by_key(|v| match v["severity"].as_str() {
        Some("error") => 0,
        Some("warning") => 1,
        _ => 2,
    });
    findings.truncate(40);
    let errors = findings.iter().filter(|v| v["severity"] == "error").count();
    let warnings = findings
        .iter()
        .filter(|v| v["severity"] == "warning")
        .count();
    let outcome = if status == "failed" || errors > 0 {
        "blocked"
    } else if status == "running" && warnings == 0 {
        "pass"
    } else {
        "warn"
    };
    let summary=match outcome{"blocked"=>format!("Preview diagnostics are blocked: {errors} error(s), session {status}."),"warn"=>format!("Preview diagnostics are incomplete or warned: {warnings} warning(s), session {status}."),_=>format!("Preview diagnostics passed with running session {}.",session["url"].as_str().unwrap_or(""))};
    let fix_plan = fix_plan(&findings);
    json!({"workspaceId":id,"status":outcome,"sessionStatus":status,"url":session["url"],"errorCount":errors,"warningCount":warnings,"findings":findings,"logTail":log,"summary":summary,"generatedAt":now,"fixPlan":fix_plan})
}

fn fix_plan(findings: &[Value]) -> Value {
    let mut paths = vec![];
    let mut issues = vec![];
    for finding in findings.iter().filter(|v| v["severity"] != "info") {
        let message = finding["message"].as_str().unwrap_or("");
        let patterns = [
            (
                "module_resolution",
                r"module not found|can't resolve|cannot find module|failed to resolve import|not exported from|no exported member|was not found in|attempted import error",
            ),
            (
                "syntax",
                r"syntaxerror|unexpected token|unterminated|failed to compile|parsing error",
            ),
            (
                "runtime_exception",
                r"client component|server component|use client|react hook only works in a client component|event handlers cannot be passed",
            ),
            (
                "type",
                r"\btype error\b|type '.*' is not assignable|property .* does not exist|ts\d{4}",
            ),
            (
                "runtime_exception",
                r"referenceerror|typeerror|rangeerror|is not defined|cannot read properties",
            ),
            (
                "dependency",
                r"npm err|enoent|dependencies are not installed|package\.json|command failed",
            ),
            (
                "port",
                r"eaddrinuse|port .* already in use|no free preview port",
            ),
            (
                "process",
                r"process exited|spawn|timeout|preview did not become reachable",
            ),
        ];
        let category = patterns
            .iter()
            .find(|(_, p)| Regex::new(&format!("(?i){p}")).unwrap().is_match(message))
            .map(|(c, _)| *c)
            .unwrap_or("unknown");
        let normalized = message.replace('\\', "/");
        let path_re=Regex::new(r"\b(?:src|app|components|lib|styles|public)/[A-Za-z0-9_./@()\[\]-]+\.(?:tsx?|jsx?|css|json|mjs|cjs|md)\b").unwrap();
        let mut candidates: Vec<String> = path_re
            .find_iter(&normalized)
            .map(|m| {
                m.as_str()
                    .trim_end_matches([')', ',', '.', ';', ']'])
                    .to_string()
            })
            .filter(|p| !codevalanche_projects::fs::climbs(p))
            .collect();
        candidates.sort();
        candidates.dedup();
        for path in &candidates {
            if !paths.contains(path) {
                paths.push(path.clone())
            }
        }
        let target = if candidates.is_empty() {
            " Identify the failing file before applying code changes.".to_string()
        } else {
            format!(" Inspect {} first.", candidates.join(", "))
        };
        let action=match category{"module_resolution"=>format!("Check imports, missing files, path aliases, and package dependencies.{target}"),"syntax"=>format!("Fix malformed TSX/TypeScript syntax before running preview again.{target}"),"type"=>format!("Align component props, exported types, and inferred data contracts.{target}"),"runtime_exception"=>format!("Find the undefined/null runtime value and add a bounded guard or corrected reference.{target}"),"dependency"=>"Inspect package.json, lockfile state, and dependency installation before changing source files.".into(),"port"=>"Stop the stale preview process or move to a free preview port before editing code.".into(),"process"=>"Inspect preview boot logs and rerun preview after checking scripts and dependency state.".into(),_=>format!("Use the log message to locate the failing source before applying changes.{target}")};
        let confidence = if category != "unknown" {
            if candidates.is_empty() {
                0.58
            } else {
                0.85
            }
        } else if candidates.is_empty() {
            0.25
        } else {
            0.45
        };
        let normalized_message = message
            .replace("\r\n", "\n")
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" | ")
            .chars()
            .take(700)
            .collect::<String>();
        issues.push(json!({"id":format!("preview:{category}:{}",issues.len()+1),"source":"preview","severity":finding["severity"],"category":category,"message":normalized_message,"candidatePaths":candidates,"suggestedAction":action,"confidence":confidence}));
    }
    let summary = if issues.is_empty() {
        "No runtime or build errors were detected in preview/check signals.".into()
    } else if paths.is_empty() {
        format!(
            "Runtime fix plan found {} issue(s), but no safe candidate file path was detected.",
            issues.len()
        )
    } else {
        format!(
            "Runtime fix plan found {} issue(s) and {} candidate file path(s).",
            issues.len(),
            paths.len()
        )
    };
    json!({"status":if issues.is_empty(){"clean"}else if paths.is_empty(){"insufficient_signal"}else{"needs_fix"},"issueCount":issues.len(),"candidatePaths":paths,"issues":issues,"summary":summary})
}
