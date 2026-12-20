//! The legacy Gemini SDK's HTTP behavior, with native abort ownership.
use crate::{Cancellation, HttpRequest, HttpStreamResponse, TransportError};
use bytes::Bytes;
use futures_util::{Stream, StreamExt};
use std::{collections::BTreeMap, io::Read, pin::Pin, sync::OnceLock, time::Duration};

pub(super) fn runtime() -> Result<&'static tokio::runtime::Runtime, TransportError> {
    static RUNTIME: OnceLock<Result<tokio::runtime::Runtime, String>> = OnceLock::new();
    RUNTIME
        .get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .thread_name("connection-http")
                .enable_all()
                .build()
                .map_err(|_| "native_http_runtime_unavailable".into())
        })
        .as_ref()
        .map_err(|_| TransportError::Upstream)
}

pub(super) fn client(
    tls: &native_tls::TlsConnector,
    env: &BTreeMap<String, String>,
) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .use_preconfigured_tls(tls.clone());
    // Node's fetch adopts environment proxies only under its explicit opt-in.
    if env
        .get("NODE_USE_ENV_PROXY")
        .is_some_and(|value| value == "1")
    {
        let no_proxy = env
            .get("NO_PROXY")
            .or_else(|| env.get("no_proxy"))
            .and_then(|value| reqwest::NoProxy::from_string(value));
        let http = env.get("HTTP_PROXY").or_else(|| env.get("http_proxy"));
        let https = env
            .get("HTTPS_PROXY")
            .or_else(|| env.get("https_proxy"))
            .or(http);
        if let Some(value) = http.filter(|value| !value.is_empty()) {
            builder = builder.proxy(
                reqwest::Proxy::http(value)
                    .map_err(|_| "native_http_proxy_invalid")?
                    .no_proxy(no_proxy.clone()),
            );
        }
        if let Some(value) = https.filter(|value| !value.is_empty()) {
            builder = builder.proxy(
                reqwest::Proxy::https(value)
                    .map_err(|_| "native_http_proxy_invalid")?
                    .no_proxy(no_proxy),
            );
        }
    }
    builder
        .build()
        .map_err(|_| "native_http_client_unavailable".into())
}

pub(super) fn open(
    client: &reqwest::Client,
    input: HttpRequest,
    cancel: Cancellation,
) -> Result<HttpStreamResponse, TransportError> {
    if cancel.is_cancelled() {
        return Err(TransportError::Cancelled);
    }
    let url = url::Url::parse(&input.url).map_err(|_| TransportError::Upstream)?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(TransportError::AddressForbidden);
    }
    let method = reqwest::Method::from_bytes(input.method.as_bytes())
        .map_err(|_| TransportError::Upstream)?;
    let mut request = client.request(method, url.as_str());
    for (key, value) in input.headers {
        if key.eq_ignore_ascii_case("content-length") {
            if value.parse::<usize>().ok() != Some(input.body.len()) {
                return Err(TransportError::Upstream);
            }
            continue;
        }
        request = request.header(&key, &value);
    }
    if input.timeout_ms > 0 {
        request = request.timeout(Duration::from_millis(input.timeout_ms));
    }
    request = request.body(input.body);
    let response=runtime()?.block_on(async{
        tokio::select!{
            biased;
            _=cancel.cancelled()=>Err(TransportError::Cancelled),
            response=request.send()=>response.map_err(|error|if error.is_timeout(){TransportError::Timeout}else{TransportError::Upstream}),
        }
    })?;
    Ok(into_response(response, cancel, input.max_bytes))
}
pub(super) fn into_response(
    response: reqwest::Response,
    cancel: Cancellation,
    max_bytes: usize,
) -> HttpStreamResponse {
    let status = response.status().as_u16();
    let headers = response
        .headers()
        .iter()
        .map(|(name, value)| {
            (
                name.as_str().into(),
                String::from_utf8_lossy(value.as_bytes()).into_owned(),
            )
        })
        .collect();
    let reader = AsyncReader {
        stream: Box::pin(response.bytes_stream()),
        pending: Bytes::new(),
        offset: 0,
        cancel,
        remaining: max_bytes,
    };
    HttpStreamResponse {
        status,
        headers,
        reader: Box::new(reader),
    }
}

struct AsyncReader {
    stream: Pin<Box<dyn Stream<Item = Result<Bytes, reqwest::Error>> + Send>>,
    pending: Bytes,
    offset: usize,
    cancel: Cancellation,
    remaining: usize,
}
impl Read for AsyncReader {
    fn read(&mut self, output: &mut [u8]) -> std::io::Result<usize> {
        if output.is_empty() {
            return Ok(0);
        }
        if self.cancel.is_cancelled() {
            return Err(std::io::Error::from(std::io::ErrorKind::ConnectionAborted));
        }
        while self.offset >= self.pending.len() {
            let cancel = self.cancel.clone();
            let next=runtime().map_err(|_|std::io::Error::other("native_http_runtime_unavailable"))?.block_on(async{
                tokio::select!{
                    biased;
                    _=cancel.cancelled()=>Err(std::io::Error::from(std::io::ErrorKind::ConnectionAborted)),
                    chunk=self.stream.next()=>match chunk{
                        Some(Ok(chunk))=>Ok(Some(chunk)),
                        Some(Err(error))=>Err(std::io::Error::new(if error.is_timeout(){std::io::ErrorKind::TimedOut}else{std::io::ErrorKind::Other},"native_http_body_failed")),
                        None=>Ok(None),
                    },
                }
            })?;
            let Some(chunk) = next else { return Ok(0) };
            self.pending = chunk;
            self.offset = 0;
        }
        let count = output.len().min(self.pending.len() - self.offset);
        if count > self.remaining {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "response_body_too_large",
            ));
        }
        output[..count].copy_from_slice(&self.pending[self.offset..self.offset + count]);
        self.offset += count;
        self.remaining -= count;
        Ok(count)
    }
}
