//! Product catalog definitions, ported from the existing static catalog.
use super::*;
pub(crate) fn entries() -> Vec<Value> {
    match crate::json_compat::from_str(include_str!("catalog.json")).expect("compiled catalog") {
        Value::Array(values) => values,
        _ => panic!("compiled catalog must be an array"),
    }
}
pub(crate) fn find(id: &str) -> Option<Value> {
    entries().into_iter().find(|e| e["id"] == id)
}
pub(crate) fn command(cat: &Value) -> Value {
    let i = &cat["install"];
    match text(&i["kind"]) {
        "claude-plugin" => json!(format!(
            "claude plugin marketplace add {} && claude plugin install {}@{}",
            text(&i["marketplaceRepo"]).trim_start_matches("https://github.com/"),
            text(&i["plugin"]),
            text(&i["marketplace"])
        )),
        "codex-plugin" => json!(format!(
            "codex plugin add {}@{}",
            text(&i["plugin"]),
            text(&i["marketplace"])
        )),
        _ => Value::Null,
    }
}
pub(crate) fn snapshot(doc: &Value) -> Value {
    entries().into_iter().map(|cat|{
    let i=&cat["install"];let k=text(&i["kind"]);let id=text(&cat["id"]);let matches=doc["entries"].as_array().unwrap().iter().filter(|e|match k{
        "builtin"=>e["kind"]=="builtin"&&e["id"]==i["entryId"],
        "mcp-http"=>e["kind"]=="mcp"&&e["mcp"]["type"]=="http"&&url::Url::parse(text(&e["mcp"]["url"])).ok().zip(url::Url::parse(text(&i["url"])).ok()).is_some_and(|(a,b)|a==b),
        "claude-plugin"|"codex-plugin"=>{let harness=if k=="claude-plugin"{"claude-code"}else{"codex"};e["kind"]=="plugin"&&((e["origin"]==harness&&text(&e["id"])==format!("skill:{harness}:{}@{}",text(&i["plugin"]),text(&i["marketplace"])))||e["origin"]=="codex"&&cat["aliases"].as_array().unwrap().iter().any(|a|text(a).contains('@')&&text(&e["id"])==format!("skill:codex:{}",text(a))))},_=>false
    }).map(|e|e["id"].clone()).collect::<Vec<_>>();
    let availability=if k=="coming-soon"{"coming_soon"}else if cfg!(windows)&&cat["windows"]=="unsupported"{"not_available_on_windows"}else if !matches.is_empty(){"installed"}else if k=="mcp-http"&&i["auth"]!="none"{"needs_auth"}else{"available"};
    let connect=if k!="mcp-http"{Value::Null}else if id=="lovable"{json!({"state":"available"})}else{json!({"state":"hidden","reason":match id{"github"|"google-drive"|"gmail"=>"no_dynamic_registration","figma"|"vercel"=>"approved_clients_only","notion"|"cloudflare"=>"native_oauth_unverified",_=>"not_checked"}})};
    json!({"id":cat["id"],"kind":cat["kind"],"name":cat["name"],"descriptionKey":cat["descriptionKey"],"iconId":cat["iconId"],"sourceLabel":cat["sourceLabel"],"sourceUrl":cat["sourceUrl"],"installKind":k,"requiresDiscovery":i["requiresDiscovery"]==true,"installUrl":if k=="mcp-http"{i["url"].clone()}else{Value::Null},"installCommand":command(&cat),"availability":availability,"matchedEntryIds":matches,"verifiedAt":cat["verifiedAt"],"sources":cat["sources"],"connect":connect})
}).collect::<Vec<_>>().into()
}
