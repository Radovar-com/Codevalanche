//! Child of the source-owned round_rpc module. Reuses its sole custody map.
use super::*;
use crate::{catalog::CatalogEntry,runtime::{RequestLease,RuntimeRefusal}};
use std::sync::atomic::AtomicBool;

pub(crate) struct Headers {pub acquisition:String,pub token:String,pub binding:String}
pub(crate) fn read_headers(request:&tiny_http::Request)->Result<Option<Headers>,RuntimeRefusal>{
    let one=|name:&'static str|->Result<Option<String>,RuntimeRefusal>{
        let mut values=request.headers().iter().filter(|header|header.field.equiv(name));
        let value=values.next().map(|header|header.value.as_str().to_owned());
        if values.next().is_some(){return Err(refusal(400,"invalid_round_request","Duplicate round authority header."));}Ok(value)
    };
    let version=one("X-Codevalanche-Round-Contract")?;let acquisition=one("X-Codevalanche-Round-Acquisition-Id")?;let token=one("X-Codevalanche-Round-Lease-Token")?;
    if version.is_none()&&acquisition.is_none()&&token.is_none(){return Ok(None)}
    if version.as_deref()!=Some("v1"){return Err(refusal(400,"invalid_round_request","Unsupported round request contract."));}
    let required=|value:Option<String>|value.filter(|s|!s.is_empty()&&s.len()<=512)
        .ok_or_else(||refusal(400,"invalid_round_request","Round acquisition, token and instance binding are required."));
    Ok(Some(Headers{acquisition:required(acquisition)?,token:required(token)?,binding:required(one(crate::instance_binding::HEADER)?)?}))
}

/// Fail closed on other inference routes until their source-owned adapters
/// consume this contract. Lifecycle/status RPCs are not inference routes.
pub(crate) fn has_headers(request:&tiny_http::Request)->bool{
    request.headers().iter().any(|header|["X-Codevalanche-Round-Contract",
        "X-Codevalanche-Round-Acquisition-Id","X-Codevalanche-Round-Lease-Token"].iter().any(|name|header.field.equiv(name)))
}
pub(crate) fn unsupported_inference_route(request:&tiny_http::Request)->bool{
    let present=has_headers(request);
    let path=request.url().split('?').next().unwrap_or("");
    // The Round-only raw hook runs BEFORE this guard. Keep raw paths denied
    // here so omitting the owner glue cannot silently enter a legacy handler.
    present && !crate::facade_anthropic::round_authority::supports_path(path)
        && matches!(path,"/v1/messages"|"/v1/messages/count_tokens"|"/v1/chat/completions"|"/api/chat"|"/api/generate")
}

pub(crate) fn claim(state:&Arc<AppState>,entry:&CatalogEntry,binding:&str,acquisition:&str,token:&str,
    cancel:Arc<AtomicBool>)->Result<RequestLease,RuntimeRefusal>{
    let body=json!({"acquisitionId":acquisition});let id=acquisition_id(&body)?;
    crate::instance_binding::parse(binding).map_err(|code|refusal(400,code,"Invalid round instance binding."))?;
    let binding:Value=serde_json::from_str(binding).map_err(|_|refusal(400,"invalid_round_request","Invalid round binding."))?;
    let scope=json!({"modelId":entry.model_id,"artifactSha256":entry.sha256,"instanceBinding":binding}).to_string();
    let registry=state.round_claims.lock().expect("round RPC lock");
    let record=registry.records.get(id).ok_or_else(cancelled)?;
    let (guard,reply)=match &record.claim {
        Claim::Terminal=>return Err(cancelled()),
        Claim::Pending=>return Err(refusal(429,"round_acquisition_pending","The round is not admitted yet.")),
        Claim::Active{guard,reply}=>(guard,reply),
    };
    if record.scope.as_deref()!=Some(scope.as_str()) {
        return Err(refusal(409,"round_request_scope_mismatch","The request does not match the acquired model and instance."));
    }
    if token!=reply.token {return Err(refusal(403,"round_lease_token_mismatch","The token does not belong to this round."));}
    // Short ledger transition only: no start, reload, drain or network under
    // the sole transport registry mutex.
    guard.request_lease(cancel)
}

#[cfg(test)]
#[path="round_request_authority_tests.rs"]
mod tests;
