use crate::{GithubError, Result};
use serde_json::{json, Value};

pub const LIST_FIELDS: &str =
    "number,title,state,isDraft,url,author,headRefName,baseRefName,createdAt,updatedAt,labels";
pub const VIEW_FIELDS: &str = "number,title,state,isDraft,url,author,headRefName,baseRefName,createdAt,updatedAt,labels,body,mergeable,reviewDecision,additions,deletions,changedFiles,commits,statusCheckRollup,baseRefOid,headRefOid";
pub fn list_args(filter: &Value) -> Result<Vec<String>> {
    let mut out = vec![
        "pr".into(),
        "list".into(),
        "--json".into(),
        LIST_FIELDS.into(),
    ];
    for (key, flag) in [("state", "--state"), ("headRefName", "--head")] {
        if let Some(s) = filter[key].as_str().filter(|s| !s.is_empty()) {
            out.extend([flag.into(), s.into()]);
        }
    }
    if let Some(limit) = filter.get("limit") {
        if !integer(limit) || limit.as_f64().unwrap_or(0.0) <= 0.0 {
            return Err(GithubError::request(format!(
                "limit={}",
                crate::error::js_string(limit)
            )));
        }
        out.extend(["--limit".into(), number_string(limit)]);
    }
    Ok(out)
}
/// f30 (approve / request changes): `gh pr review` for one pull request. Approve
/// may carry a note; requesting changes and a plain comment need the words.
pub fn review_args(number: u64, event: &str, body: &str) -> Result<Vec<String>> {
    let body = crate::error::js_trim(body);
    let flag = match event {
        "approve" => "--approve",
        "request_changes" if !body.is_empty() => "--request-changes",
        "comment" if !body.is_empty() => "--comment",
        _ => return Err(GithubError::request("pull_request_review_invalid")),
    };
    if number == 0 || crate::error::utf16_len(body) > 20000 || body.contains('\0') {
        return Err(GithubError::request("pull_request_review_invalid"));
    }
    let mut args = vec!["pr".into(), "review".into(), number.to_string(), flag.into()];
    if !body.is_empty() {
        args.extend(["--body".into(), body.to_owned()]);
    }
    Ok(args)
}
pub fn view_args(number: &Value) -> Result<Vec<String>> {
    if !integer(number) || number.as_f64().unwrap_or(0.0) <= 0.0 {
        return Err(GithubError::request(format!(
            "number={}",
            crate::error::js_string(number)
        )));
    }
    Ok(vec![
        "pr".into(),
        "view".into(),
        number_string(number),
        "--json".into(),
        VIEW_FIELDS.into(),
    ])
}
fn number_string(v: &Value) -> String {
    if let Some(n) = v.as_i64() {
        n.to_string()
    } else {
        format!("{:.0}", v.as_f64().unwrap_or_default())
    }
}
fn integer(v: &Value) -> bool {
    v.as_f64()
        .is_some_and(|n| n.is_finite() && n.fract() == 0.0)
}
fn object<'a>(v: &'a Value, at: &str) -> Result<&'a Value> {
    if v.is_object() {
        Ok(v)
    } else {
        Err(GithubError::payload(format!(
            "{} is not an object",
            if at.is_empty() { "payload" } else { at }
        )))
    }
}
fn array<'a>(v: &'a Value, at: &str) -> Result<&'a Vec<Value>> {
    v.as_array()
        .ok_or_else(|| GithubError::payload(format!("{at} is not an array")))
}
fn string<'a>(v: &'a Value, key: &str, at: &str) -> Result<&'a str> {
    v[key]
        .as_str()
        .ok_or_else(|| GithubError::payload(format!("{at}.{key} is not a string")))
}
fn int(v: &Value, key: &str, at: &str) -> Result<Value> {
    if integer(&v[key]) {
        Ok(v[key].clone())
    } else {
        Err(GithubError::payload(format!(
            "{at}.{key} is not an integer"
        )))
    }
}
/// `readCount`: a nonnegative safe integer.
fn count(v: &Value, key: &str) -> Result<Value> {
    match v[key].as_f64() {
        Some(n) if v[key].is_number() && n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0 && n >= 0.0 => Ok(v[key].clone()),
        _ => Err(GithubError::payload(format!(
            "{key} is not a nonnegative safe integer"
        ))),
    }
}
/// `normalizeCodevalanchePullRequestOid`: a full 40 or 64 character
/// hexadecimal object ID, in lower case.
pub fn normalize_oid(v: &Value) -> Option<String> {
    let text = v.as_str()?;
    ((text.len() == 40 || text.len() == 64) && text.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| text.to_ascii_lowercase())
}
fn oid(v: &Value, key: &str) -> Result<String> {
    normalize_oid(&v[key])
        .ok_or_else(|| GithubError::payload(format!("{key} is not a full object ID")))
}
fn optional(v: &Value) -> Result<Value> {
    if v.is_null() || v.as_str() == Some("") {
        Ok(Value::Null)
    } else if v.is_string() {
        Ok(v.clone())
    } else {
        Err(GithubError::payload("expected a string or null"))
    }
}
fn mapped(value: &str, at: &str, key: &str, values: &[(&str, &str)]) -> Result<String> {
    values
        .iter()
        .find(|(k, _)| *k == value)
        .map(|(_, v)| (*v).into())
        .ok_or_else(|| GithubError::payload(format!("{at}.{key}={}", json!(value))))
}
pub fn summary(v: &Value, at: &str) -> Result<Value> {
    object(v, at)?;
    let number = int(v, "number", at)?;
    let title = string(v, "title", at)?;
    let state = mapped(
        string(v, "state", at)?,
        at,
        "state",
        &[("OPEN", "open"), ("CLOSED", "closed"), ("MERGED", "merged")],
    )?;
    let draft = v["isDraft"]
        .as_bool()
        .ok_or_else(|| GithubError::payload(format!("{at}.isDraft is not a boolean")))?;
    let url = string(v, "url", at)?;
    let author = if v["author"].is_null() {
        Value::Null
    } else {
        object(&v["author"], &format!("{at}.author"))?;
        match v["author"]["login"].as_str() {
            Some(s) if !s.is_empty() => json!(s),
            _ => {
                return Err(GithubError::payload(format!(
                    "{at}.author.login is not a non-empty string"
                )))
            }
        }
    };
    let head = string(v, "headRefName", at)?;
    let base = string(v, "baseRefName", at)?;
    let created = string(v, "createdAt", at)?;
    let updated = string(v, "updatedAt", at)?;
    let labels = if v["labels"].is_null() {
        vec![]
    } else {
        array(&v["labels"], &format!("{at}.labels"))?
            .iter()
            .enumerate()
            .map(|(i, label)| {
                let at = format!("{at}.labels[{i}]");
                object(label, &at)?;
                Ok(json!(string(label, "name", &at)?))
            })
            .collect::<Result<Vec<_>>>()?
    };
    Ok(
        json!({"number":number,"title":title,"state":state,"draft":draft,"url":url,"authorLogin":author,"headRefName":head,"baseRefName":base,"createdAtIso":created,"updatedAtIso":updated,"labels":labels}),
    )
}
pub fn list(v: &Value) -> Result<Value> {
    let rows = v
        .as_array()
        .ok_or_else(|| GithubError::payload("gh pr list did not return an array"))?;
    Ok(Value::Array(
        rows.iter()
            .enumerate()
            .map(|(i, v)| summary(v, &format!("[{i}]")))
            .collect::<Result<_>>()?,
    ))
}
pub fn detail(v: &Value) -> Result<Value> {
    object(v, "")?;
    let mut out = summary(v, "")?;
    // `mapCodevalancheGhPullRequestDetail`: the two full object IDs follow the
    // summary and come before the body.
    out["baseSha"] = json!(oid(v, "baseRefOid")?);
    out["headSha"] = json!(oid(v, "headRefOid")?);
    out["body"] = json!(string(v, "body", "")?);
    out["mergeability"] = json!(mapped(
        string(v, "mergeable", "")?,
        "",
        "mergeable",
        &[
            ("MERGEABLE", "mergeable"),
            ("CONFLICTING", "conflicting"),
            ("UNKNOWN", "unknown")
        ]
    )?);
    out["reviewDecision"] =
        if v["reviewDecision"].is_null() || v["reviewDecision"].as_str() == Some("") {
            json!("none")
        } else {
            let key = &v["reviewDecision"];
            json!(mapped(
                key.as_str().unwrap_or(""),
                "",
                "reviewDecision",
                &[
                    ("APPROVED", "approved"),
                    ("CHANGES_REQUESTED", "changes_requested"),
                    ("REVIEW_REQUIRED", "review_required")
                ]
            )
            .map_err(|_| GithubError::payload(format!(".reviewDecision={key}")))?)
        };
    for key in ["additions", "deletions", "changedFiles"] {
        out[key] = count(v, key)?;
    }
    out["commitCount"] = json!(array(&v["commits"], ".commits")?.len());
    out["checks"] = summarize(&checks(&v["statusCheckRollup"])?);
    Ok(out)
}
pub fn checks(v: &Value) -> Result<Value> {
    if v.is_null() {
        return Ok(json!([]));
    }
    let mut out = vec![];
    for (i, row) in array(v, ".statusCheckRollup")?.iter().enumerate() {
        let at = format!(".statusCheckRollup[{i}]");
        object(row, &at)?;
        let context = row["__typename"].as_str() == Some("StatusContext");
        let state = if context {
            check_state(string(row, "state", &at)?, &at)?
        } else {
            let status = string(row, "status", &at)?;
            let conclusion = optional(&row["conclusion"])?;
            check_state(
                if status == "COMPLETED" {
                    conclusion.as_str().unwrap_or("EXPECTED")
                } else {
                    status
                },
                &at,
            )?
        };
        let name = string(row, if context { "context" } else { "name" }, &at)?;
        out.push(json!({"name":name,"state":state,"bucket":bucket(&state),"detailsUrl":optional(&row[if context{"targetUrl"}else{"detailsUrl"}])?,"startedAtIso":optional(&row[if context{"createdAt"}else{"startedAt"}])?,"completedAtIso":if context{Value::Null}else{optional(&row["completedAt"])?},"workflowName":if context{Value::Null}else{optional(&row["workflowName"])?}}));
    }
    Ok(json!(out))
}
pub fn check_state(s: &str, at: &str) -> Result<String> {
    mapped(
        s,
        at,
        "checkState",
        &[
            ("QUEUED", "queued"),
            ("PENDING", "queued"),
            ("WAITING", "queued"),
            ("REQUESTED", "queued"),
            ("IN_PROGRESS", "in_progress"),
            ("EXPECTED", "expected"),
            ("SUCCESS", "success"),
            ("FAILURE", "failure"),
            ("ERROR", "error"),
            ("CANCELLED", "cancelled"),
            ("TIMED_OUT", "timed_out"),
            ("ACTION_REQUIRED", "action_required"),
            ("NEUTRAL", "neutral"),
            ("SKIPPED", "skipped"),
            ("STALE", "stale"),
            ("STARTUP_FAILURE", "failure"),
            ("COMPLETED", "expected"),
        ],
    )
}
pub fn bucket(s: &str) -> &'static str {
    match s {
        "queued" | "in_progress" | "expected" => "pending",
        "success" => "passing",
        "neutral" => "neutral",
        "skipped" | "stale" => "skipped",
        _ => "failing",
    }
}
pub fn summarize(v: &Value) -> Value {
    let rows = v.as_array().map(Vec::as_slice).unwrap_or(&[]);
    let count = |b: &str| {
        rows.iter()
            .filter(|c| c["bucket"].as_str() == Some(b))
            .count()
    };
    let failing = count("failing");
    let pending = count("pending");
    let passing = count("passing");
    let rollup = if failing > 0 {
        "failing"
    } else if pending > 0 {
        "pending"
    } else if passing > 0 {
        "passing"
    } else {
        "none"
    };
    json!({"rollup":rollup,"total":rows.len(),"passing":passing,"failing":failing,
        "pending":pending,"skipped":count("skipped"),"neutral":count("neutral"),"checks":v})
}
