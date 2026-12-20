//! One signed release asset from the rolling `harness-manifest` release (model catalog,
//! harness manifest): HTTPS only, at most five redirects, one 15 s budget for the pair.
use crate::Context;
use std::collections::BTreeMap;
pub(crate) fn fetch(
    ctx: &Context,
    url: &str,
    max_bytes: usize,
    started: std::time::Instant,
    failure: &'static str,
) -> Result<Vec<u8>, String> {
    let mut url = url.to_string();
    for _ in 0..=5 {
        let remaining = 15_000_u64
            .saturating_sub(started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64);
        if remaining == 0 {
            return Err(failure.into());
        }
        let parsed = url::Url::parse(&url).map_err(|_| failure)?;
        if parsed.scheme() != "https"
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err(failure.into());
        }
        let response = ctx
            .transport
            .execute(crate::HttpRequest {
                method: "GET".into(),
                url: url.clone(),
                headers: BTreeMap::from([("accept".into(), "application/octet-stream".into())]),
                body: Vec::new(),
                timeout_ms: remaining,
                max_bytes,
                purpose: "artifact_download",
            })
            .map_err(|_| failure)?;
        if [301, 302, 303, 307, 308].contains(&response.status) {
            let location = response
                .headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("location"))
                .map(|(_, v)| v)
                .ok_or(failure)?;
            url = parsed.join(location).map_err(|_| failure)?.to_string();
            continue;
        }
        if response.status != 200 || response.body.len() > max_bytes {
            return Err(failure.into());
        }
        return Ok(response.body);
    }
    Err(failure.into())
}
