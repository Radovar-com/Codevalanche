//! Abortable governed HTTP, retaining the same address and byte policies.
use super::*;

pub(super) fn open(
    tls: &native_tls::TlsConnector,
    input: HttpRequest,
    cancel: Cancellation,
) -> Result<HttpStreamResponse, TransportError> {
    let budget = limits(input.purpose)?;
    open_within(tls, input, cancel, budget)
}

pub(super) fn open_within(
    tls: &native_tls::TlsConnector,
    input: HttpRequest,
    cancel: Cancellation,
    (total, idle, request_max, response_max): (u64, u64, usize, u64),
) -> Result<HttpStreamResponse, TransportError> {
    let started = Instant::now();
    let timeout = Duration::from_millis(input.timeout_ms.min(total));
    if timeout.is_zero() {
        return Err(TransportError::Timeout);
    }
    if input.url.len() > 16 * 1024
        || input.body.len() > request_max
        || input
            .headers
            .iter()
            .map(|(key, value)| key.len() + value.len() + 4)
            .sum::<usize>()
            > 64 * 1024
    {
        return Err(TransportError::TooLarge);
    }
    let url = url::Url::parse(&input.url).map_err(|_| TransportError::Upstream)?;
    let loopback = matches!(
        input.purpose,
        "loopback_runtime" | "loopback_inference" | "loopback_download" | "loopback_identity"
    );
    if (!loopback && url.scheme() != "https")
        || !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(TransportError::AddressForbidden);
    }
    let host = url
        .host_str()
        .ok_or(TransportError::AddressForbidden)?
        .trim_matches(['[', ']'])
        .to_owned();
    if host.contains('%') {
        return Err(TransportError::AddressForbidden);
    }
    let port = url
        .port_or_known_default()
        .ok_or(TransportError::AddressForbidden)?;
    let dns = Duration::from_millis(if loopback { 2000 } else { 5000 }).min(timeout);
    let addresses=gemini::runtime()?.block_on(async{
        tokio::select!{
            biased;
            _=cancel.cancelled()=>Err(TransportError::Cancelled),
            addresses=tokio::time::timeout(dns,tokio::net::lookup_host((host.as_str(),port)))=>addresses.map_err(|_|TransportError::Timeout)?.map(|addresses|addresses.collect::<Vec<_>>()).map_err(|_|TransportError::Upstream),
        }
    })?;
    if addresses.is_empty()
        || addresses.iter().any(|address| {
            if loopback {
                !address.ip().is_loopback()
            } else {
                !is_public_address(address.ip())
            }
        })
    {
        return Err(TransportError::AddressForbidden);
    }
    let remaining = timeout
        .checked_sub(started.elapsed())
        .ok_or(TransportError::Timeout)?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .use_preconfigured_tls(tls.clone())
        .gzip(false)
        .brotli(false)
        .deflate(false)
        .pool_max_idle_per_host(0)
        .resolve_to_addrs(&host, &addresses)
        .read_timeout(Duration::from_millis(idle).min(remaining))
        .build()
        .map_err(|_| TransportError::Upstream)?;
    let method = reqwest::Method::from_bytes(input.method.as_bytes())
        .map_err(|_| TransportError::Upstream)?;
    let mut request = client
        .request(method, url.as_str())
        .timeout(remaining)
        .header("accept-encoding", "identity");
    for (key, value) in input.headers {
        if [
            "connection",
            "content-length",
            "expect",
            "host",
            "proxy-authorization",
            "proxy-connection",
            "te",
            "trailer",
            "transfer-encoding",
            "upgrade",
            "accept-encoding",
        ]
        .iter()
        .any(|name| key.eq_ignore_ascii_case(name))
        {
            continue;
        }
        request = request.header(key, value);
    }
    request = request.body(input.body);
    let header_ms = match input.purpose {
        "remote_api" => 35_000,
        "speech_upload" => 90_000,
        "loopback_runtime" | "loopback_inference" => 310_000,
        "loopback_download" => 2_760_000,
        "artifact_download" => 30_000,
        _ => 8_000,
    };
    let response=gemini::runtime()?.block_on(async{
        tokio::select!{
            biased;
            _=cancel.cancelled()=>Err(TransportError::Cancelled),
            response=tokio::time::timeout(Duration::from_millis(header_ms).min(remaining),request.send())=>response.map_err(|_|TransportError::Timeout)?.map_err(|error|if error.is_timeout(){TransportError::Timeout}else{TransportError::Upstream}),
        }
    })?;
    if response
        .headers()
        .get("content-encoding")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            !value.trim().is_empty() && !value.trim().eq_ignore_ascii_case("identity")
        })
    {
        return Err(TransportError::Upstream);
    }
    Ok(gemini::into_response(
        response,
        cancel,
        input
            .max_bytes
            .min(usize::try_from(response_max).unwrap_or(usize::MAX)),
    ))
}
