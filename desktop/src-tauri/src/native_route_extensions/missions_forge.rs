//! The pull requests shown beside the agents.
use super::*;

/// The pull requests the workspace's forge knows: one list, then up to four
/// direct reads for the ones it did not have. Any failure leaves the chips
/// with their numbers and links only.
pub(super) fn forge_summaries(ctx: &codevalanche_projects::ProjectsContext, session: &AdmittedSession, workspace: &str, mentions: &[codevalanche_missions::links::Mention]) -> Vec<Value> {
    let identity = codevalanche_workspace_web::ingress::AdmittedIdentity {
        tenant_id: session.tenant_id.clone(),
        user_id: session.user_id.clone(),
        provider: session.provider.clone(),
        source: session.source.name().into(),
        jti: session.jti.clone(),
        issued_at_ms: session.issued_at_ms,
        expires_at_ms: session.expires_at_ms,
    };
    let Ok((services, mut resolved)) = codevalanche_workspace_web::ingress::resolve_mounted(&ctx.profile_dir, &identity) else { return vec![] };
    resolved.context.projects.authorization = Some(resolved.host.workspace_authorization());
    let encoded = percent_encoding::utf8_percent_encode(workspace, percent_encoding::NON_ALPHANUMERIC).to_string();
    let read = |suffix: &str, number: Option<u64>| -> Option<Value> {
        let target = format!("http://creator.invalid/api/codevalanche/workspaces/{encoded}/pull-requests{suffix}");
        let request = codevalanche_workspace_web_core::Request::new("GET", &target, BTreeMap::new(), vec![]).ok()?;
        let params = codevalanche_workspace_web_core::Params { workspace_id: Some(workspace.to_owned()), number: number.map(|n| n.to_string()) };
        let response = services.github.handle(&resolved.context, &request, &params);
        (response.status == 200).then_some(response.body)
    };
    let mut summaries: Vec<Value> = read("?state=all&limit=100", None)
        .and_then(|body| body["pullRequests"].as_array().cloned())
        .unwrap_or_default();
    let known = |summaries: &[Value], m: &codevalanche_missions::links::Mention| {
        summaries.iter().any(|s| {
            s["number"].as_u64() == Some(m.number)
                && s["url"].as_str().and_then(codevalanche_missions::links::repository_of).is_some_and(|r| r == m.repository.to_lowercase())
        })
    };
    let missing: Vec<u64> = mentions.iter().filter(|m| !known(&summaries, m)).map(|m| m.number).take(codevalanche_missions::links::DIRECT_READS).collect();
    for number in missing {
        if let Some(summary) = read(&format!("/{number}"), Some(number)).map(|body| body["pullRequest"].clone()).filter(Value::is_object) {
            summaries.push(summary);
        }
    }
    summaries
}
