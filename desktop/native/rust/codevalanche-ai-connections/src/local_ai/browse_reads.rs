use super::*;
use crate::{transport::FiniteReads, HttpTransport};

const SEARCH_LIMIT: i64 = 50;
const SORT_DEFAULT: &str = "best";
const SORT_POPULAR: &str = "downloads";
const SORT_UPDATED: &str = "updated";
const QUERY_TEXT: &str = "q";
const QUERY_SORT: &str = "sort";
const QUERY_LIMIT: &str = "limit";
const QUERY_OP: &str = "op";
const QUERY_REPO: &str = "repo";
const QUERY_FRESH: &str = "fresh";
const QUERY_README: &str = "readme";

struct Browse<'a> {
    profile: &'a Context,
    transport: FiniteReads,
}
use std::sync::OnceLock;
type Cache = BTreeMap<(PathBuf, String), (i64, Value)>;
fn cached(
    ctx: &Browse<'_>,
    key: String,
    ttl: i64,
    force: bool,
    read: impl FnOnce() -> Result<Value, LocalError>,
) -> Result<Value, LocalError> {
    static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    let key = (ctx.profile.user_data.clone(), key);
    let hit = cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .cloned();
    if let Some((at, value)) = &hit {
        if !force && ctx.profile.now_ms - *at < ttl {
            return Ok(value.clone());
        }
        // The last good result is already available. Return it on failure
        // without delaying the user or retrying the same network read.
        ctx.transport.skip_retry();
    }
    match read() {
        Ok(value) => {
            cache
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(key, (ctx.profile.now_ms, value.clone()));
            Ok(value)
        }
        Err(e) => hit.map(|(_, v)| v).ok_or(e),
    }
}
fn unavailable() -> LocalError {
    LocalError::new(
        502,
        "local_models_unavailable",
        "The model catalog could not be reached.",
    )
}
fn get(ctx: &Browse<'_>, path: &str, json: bool) -> Result<Value, LocalError> {
    let response = ctx
        .transport
        .execute(HttpRequest {
            method: "GET".into(),
            url: format!("https://huggingface.co{path}"),
            headers: if json {
                BTreeMap::from([("accept".into(), "application/json".into())])
            } else {
                BTreeMap::new()
            },
            body: vec![],
            timeout_ms: 20000,
            max_bytes: 8 * 1024 * 1024,
            purpose: "remote_api",
        })
        .map_err(|_| unavailable())?;
    if !(200..300).contains(&response.status) {
        return Err(unavailable());
    }
    if json {
        crate::json_compat::from_slice(&response.body).map_err(|_| unavailable())
    } else {
        Ok(json!(String::from_utf8_lossy(&response.body)))
    }
}
fn parse_integer(s: &str) -> Option<i64> {
    let s = crate::trim_ecma(s);
    let (negative, s) = if let Some(s) = s.strip_prefix('-') {
        (true, s)
    } else {
        (false, s.strip_prefix('+').unwrap_or(s))
    };
    let digits = s.bytes().take_while(u8::is_ascii_digit).count();
    if digits == 0 {
        return None;
    }
    let parsed = s[..digits].parse::<i64>().unwrap_or(i64::MAX);
    Some(if negative { -parsed } else { parsed })
}
fn search(ctx: &Browse<'_>, req: &Request) -> Result<Value, LocalError> {
    let query = req
        .query
        .get(QUERY_TEXT)
        .map(|s| crate::trim_ecma(s))
        .unwrap_or("");
    let sort = req.query.get(QUERY_SORT).map(String::as_str).unwrap_or(SORT_DEFAULT);
    let limit = req
        .query
        .get(QUERY_LIMIT)
        .and_then(|s| parse_integer(s))
        .unwrap_or(25)
        .clamp(1, SEARCH_LIMIT);
    let mut url = url::Url::parse("https://huggingface.co/api/models").unwrap();
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("filter", "gguf")
            .append_pair("limit", &limit.to_string());
        if !query.is_empty() {
            q.append_pair("search", query);
        }
        q.append_pair(
            "sort",
            if sort == SORT_UPDATED {
                "lastModified"
            } else if sort != SORT_POPULAR && !query.is_empty() {
                "trendingScore"
            } else {
                "downloads"
            },
        )
        .append_pair("direction", "-1");
    }
    let path = format!("{}?{}", url.path(), url.query().unwrap());
    cached(
        ctx,
        format!("search:{}", url.query().unwrap()),
        60000,
        false,
        || Ok(projection::normalize_search(&get(ctx, &path, true)?)),
    )
}
fn fresh(ctx: &Browse<'_>) -> Result<Vec<Value>, LocalError> {
    let payload = get(
        ctx,
        "/api/models?author=lmstudio-community&filter=gguf&sort=createdAt&direction=-1&limit=20",
        true,
    )?;
    let all = projection::normalize_search(&payload);
    let rows = all.as_array().unwrap();
    let pins = projection::picks();
    let stem = |s: &str| {
        let s = s.to_ascii_lowercase();
        s.strip_suffix("-gguf").unwrap_or(&s).to_owned()
    };
    let stems = rows
        .iter()
        .map(|r| stem(r["repoId"].as_str().unwrap()))
        .chain(pins.iter().map(|r| stem(r["repoId"].as_str().unwrap())))
        .collect::<Vec<_>>();
    let mut selected = vec![];
    for row in rows {
        if selected.len() >= 6 {
            break;
        }
        if row["staffPick"] == true {
            continue;
        }
        let Some(date) = row["updatedAt"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        else {
            continue;
        };
        if ctx.profile.now_ms - date.timestamp_millis() > 60 * 24 * 60 * 60 * 1000 {
            continue;
        }
        let own = stem(row["repoId"].as_str().unwrap());
        if stems
            .iter()
            .any(|other| other != &own && own.starts_with(&format!("{other}-")))
        {
            continue;
        }
        let mut row = row.clone();
        row["staffPick"] = json!(false);
        row["fresh"] = json!(true);
        selected.push(row)
    }
    Ok(std::thread::scope(|scope| {
        let handles = selected
            .into_iter()
            .map(|mut row| {
                scope.spawn(move || {
                    if let Ok(payload) = get(
                        ctx,
                        &format!("/api/models/{}", row["repoId"].as_str().unwrap()),
                        true,
                    ) {
                        row["capabilities"] = projection::record_capabilities(&payload)
                    }
                    row
                })
            })
            .collect::<Vec<_>>();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    }))
}
fn staff(ctx: &Browse<'_>, force: bool) -> Result<Value, LocalError> {
    cached(ctx, "staff-picks".into(), 600000, force, || {
        let pins = projection::picks();
        let mut rows = std::thread::scope(|scope| {
            let handles=pins.into_iter().map(|pin|scope.spawn(move||{let id=pin["repoId"].as_str().unwrap();let record=get(ctx,&format!("/api/models/{id}"),true).ok()?;let (publisher,name)=id.split_once('/').unwrap();Some(json!({"repoId":id,"publisher":publisher,"name":name,"downloads":if record["downloads"].is_number(){record["downloads"].clone()}else{json!(0)},"likes":if record["likes"].is_number(){record["likes"].clone()}else{json!(0)},"updatedAt":record["lastModified"].as_str(),"staffPick":true,"capabilities":projection::record_capabilities(&record),"blurb":pin["blurb"]}))})).collect::<Vec<_>>();
            handles
                .into_iter()
                .filter_map(|h| h.join().ok().flatten())
                .collect::<Vec<_>>()
        });
        if rows.is_empty() {
            return Err(unavailable());
        }
        rows.extend(fresh(ctx).unwrap_or_default());
        Ok(json!(rows))
    })
}
fn readme_body(text: &str) -> String {
    let mut body = text;
    if let Some(after) = text
        .strip_prefix("---\r\n")
        .or_else(|| text.strip_prefix("---\n"))
    {
        let end = after
            .find("\n---\r\n")
            .map(|i| (i, 6))
            .into_iter()
            .chain(after.find("\n---\n").map(|i| (i, 5)))
            .min_by_key(|p| p.0);
        if let Some((i, n)) = end {
            body = &after[i + n..]
        }
    }
    if body.encode_utf16().count() > 200000 {
        let mut out = char::decode_utf16(body.encode_utf16().take(200000))
            .map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER))
            .collect::<String>();
        out.push_str("\n\n…");
        out
    } else {
        body.into()
    }
}
pub fn handle(
    profile: &Context,
    req: &Request,
    cancel: crate::Cancellation,
    loaded_model_vram: impl Fn() -> u64,
) -> Response {
    let ctx = &Browse {
        profile,
        transport: FiniteReads::new(profile.transport.clone(), std::time::Duration::from_secs(20), cancel),
    };
    let op = req
        .query
        .get(QUERY_OP)
        .map(String::as_str)
        .unwrap_or("staff-picks");
    if !["staff-picks", "search", "detail"].contains(&op) {
        return local_error(
            LocalError::new(
                400,
                "browse_op_unsupported",
                "Unsupported browse operation.",
            ),
            None,
        );
    }
    let result = (|| {
        crate::local_ai::runtime_packs::channel::refresh(ctx.profile);
        if op == "search" {
            return Ok(json!({"ok":true,"op":op,"rows":search(ctx,req)?}));
        }
        if op == "staff-picks" {
            return Ok(
                json!({"ok":true,"op":op,"rows":staff(ctx,req.query.get(QUERY_FRESH).is_some_and(|s|s=="1"))?}),
            );
        }
        let repo = req.query.get(QUERY_REPO).map(String::as_str).unwrap_or("");
        if !projection::repo_valid(repo) {
            return Err(LocalError::new(
                404,
                "browse_model_not_found",
                "The model repository was not found.",
            ));
        }
        let raw = cached(ctx, format!("detail:{repo}"), 300000, false, || {
            get(ctx, &format!("/api/models/{repo}?blobs=true"), true)
        })?;
        let fingerprint = status::browse_fingerprint(loaded_model_vram());
        let mut detail = projection::detail_for(Some(ctx.profile), &raw, &fingerprint);
        if detail.is_null() {
            return Err(LocalError::new(
                404,
                "browse_model_not_found",
                "The model repository was not found.",
            ));
        }
        if !req.query.get(QUERY_README).is_some_and(|s| s == "0") {
            let revision = detail["revision"].as_str().unwrap_or("main");
            detail["readmeMarkdown"] = cached(
                ctx,
                format!("readme:{repo}:{revision}"),
                300000,
                false,
                || {
                    Ok(
                        get(ctx, &format!("/{repo}/raw/{revision}/README.md"), false)
                            .ok()
                            .and_then(|v| v.as_str().map(readme_body))
                            .map(Value::String)
                            .unwrap_or(Value::Null),
                    )
                },
            )
            .unwrap_or(Value::Null)
        }
        let installed = status::targets(profile);
        let jobs = engine::EngineRuntime::shared().jobs(profile);
        let register = if installed.is_empty() && jobs.is_empty() {
            None
        } else {
            storage::read_json(&browse_installs::path(&profile.user_data))
                .ok().flatten().filter(|v| v["format"] == browse_installs::FORMAT)
        };
        let specs = register.as_ref().and_then(|v| v["installs"].as_array());
        let by_id = specs.into_iter().flatten()
            .filter_map(|s| Some((s["modelId"].as_str()?, s)))
            .collect::<BTreeMap<_, _>>();
        let mut saved = BTreeMap::new();
        for (&id, spec) in &by_id {
            if spec["repoId"] != repo { continue; }
            let (Some(file), Some(label)) = (spec["file"].as_str(), spec["quant"].as_str()) else { continue };
            if format!("creator-local:{}", super::tag(repo, label)) != id { continue; }
            if installed.iter().any(|r| r["modelId"] == id && r["sha256"] == spec["sha256"])
                || jobs.iter().any(|j| j["modelId"] == id)
            {
                saved.insert(file, label);
            }
        }
        let previous = |q: &Value| {
            if let Some(label) = saved.get(q["file"].as_str()?) {
                return Some((*label).to_owned());
            }
            // An older installation may have just a receipt, no register.
            let label = q["quant"].as_str()?;
            let old = super::tag(repo, label);
            (!by_id.contains_key(format!("creator-local:{old}").as_str())
                && q["sha256"].is_string()
                && installed.iter().any(|r| r["tag"] == old && r["sha256"] == q["sha256"]))
                .then(|| label.to_owned())
        };
        super::assign_variants(&mut detail, previous);
        let states = detail["quants"].as_array().unwrap().iter().map(|q| {
            let tag = super::tag(repo, q["quant"].as_str().unwrap());
            let model_id = format!("creator-local:{tag}");
            let matches_file = by_id.get(model_id.as_str())
                .is_none_or(|s| s["repoId"] == repo && s["file"] == q["file"]);
            let present = matches_file && q["sha256"].is_string()
                && installed.iter().any(|r| r["tag"] == tag && r["sha256"] == q["sha256"]);
            let job = jobs.iter().find(|j| matches_file && j["modelId"] == model_id);
            json!({"file":q["file"],"tag":tag,"modelId":model_id,"installed":present,"job":job})
        }).collect::<Vec<_>>();
        Ok(json!({"ok":true,"op":op,"detail":detail,"quantStates":states}))
    })();
    match result {
        Ok(value) => Response::json(200, value),
        Err(e) => {
            let mut response = local_error(e, None);
            let mut value: Value = crate::json_compat::from_slice(&response.body).unwrap();
            value["op"] = json!(op);
            response.body = serde_json::to_vec(&value).unwrap();
            response
        }
    }
}
