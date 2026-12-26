//! Governed remote bytes for the existing native transfer writer.
use crate::{HttpRequest, HttpTransport};
use codevalanche_engine_control::transfer::{DownloadResponse, DownloadSource};
use std::{collections::BTreeMap, sync::Arc};
pub struct GovernedDownloadSource {
    transport: Arc<dyn HttpTransport>,
    timeout_ms: u64,
    inspect: Option<(String,crate::Context)>,
}
impl GovernedDownloadSource {
    pub fn new(transport: Arc<dyn HttpTransport>) -> Self {
        Self {
            transport,
            inspect: None,
            timeout_ms: 24 * 60 * 60 * 1000,
        }
    }
    pub fn for_model_job(transport: Arc<dyn HttpTransport>) -> Self {
        Self {
            transport,
            inspect: None,
            timeout_ms: 45 * 60 * 1000,
        }
    }
}
fn header<'a>(headers: &'a BTreeMap<String, String>, key: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v.as_str())
}
impl GovernedDownloadSource {
    /// The first bytes of `url`, when given, are checked against what the engine can load.
    pub fn inspecting(mut self, url: Option<&str>, ctx: &crate::Context) -> Self {
        self.inspect = url.map(|url| (url.to_owned(), ctx.clone()));
        self
    }
    pub fn open_stream(
        &self,
        url: &str,
        start: u64,
        total: u64,
    ) -> Result<crate::HttpStreamResponse, String> {
        if total == 0 || total > 1024u64.pow(4) || start >= total {
            return Err("download_size_invalid".into());
        }
        let mut url = url::Url::parse(url).map_err(|_| "download_url_invalid")?;
        let started = std::time::Instant::now();
        for _ in 0..6 {
            if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
                return Err("download_url_invalid".into());
            }
            let mut headers = BTreeMap::from([("accept-encoding".into(), "identity".into())]);
            if start > 0 {
                headers.insert("range".into(), format!("bytes={start}-"));
            }
            let response = self
                .transport
                .stream(HttpRequest {
                    method: "GET".into(),
                    url: url.to_string(),
                    headers,
                    body: vec![],
                    timeout_ms: self
                        .timeout_ms
                        .saturating_sub(started.elapsed().as_millis() as u64)
                        .max(1),
                    max_bytes: usize::try_from(total).map_err(|_| "download_size_invalid")?,
                    purpose: "artifact_download",
                })
                .map_err(|error| match error {
                    crate::TransportError::TooLarge => "download_size_exceeds_limit",
                    crate::TransportError::AddressForbidden => "download_address_forbidden",
                    crate::TransportError::Cancelled => "download_cancelled",
                    crate::TransportError::Timeout
                    | crate::TransportError::Busy
                    | crate::TransportError::Upstream => "fetch failed: download_transport_failed",
                })?;
            if [301, 302, 303, 307, 308].contains(&response.status) {
                let location =
                    header(&response.headers, "location").ok_or("download_redirect_invalid")?;
                url = url
                    .join(location)
                    .map_err(|_| "download_redirect_invalid")?;
                continue;
            }
            if response.status != 200 && response.status != 206 {
                return Err(format!("download_http_{}", response.status));
            }
            if header(&response.headers, "content-encoding")
                .is_some_and(|s| !s.is_empty() && !s.eq_ignore_ascii_case("identity"))
            {
                return Err("download_encoding_invalid".into());
            }
            return Ok(response);
        }
        Err("download_redirect_limit".into())
    }
}
impl DownloadSource for GovernedDownloadSource {
    fn open(&self, url: &str, start: u64, total: u64) -> Result<DownloadResponse, String> {
        let mut response = self.open_stream(url, start, total)?;
        if let Some((_,ctx))=self.inspect.as_ref().filter(|(u,_)|u==url && start==0) {
            response.reader=Box::new(super::gguf_prefix::Inspect::new(response.reader,ctx.clone()));
        }
        Ok(DownloadResponse {
            status: response.status,
            content_range: header(&response.headers, "content-range").map(str::to_owned),
            reader: response.reader,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{HttpResponse, TransportError};

    struct TooLargeTransport;
    impl HttpTransport for TooLargeTransport {
        fn execute(&self, _request: HttpRequest) -> Result<HttpResponse, TransportError> {
            Err(TransportError::TooLarge)
        }
    }

    #[test]
    fn too_large_transport_error_is_not_classified_as_transient_fetch_failed() {
        let source = GovernedDownloadSource::new(Arc::new(TooLargeTransport));
        let err = source
            .open("https://huggingface.co/org/model/resolve/main/a.gguf", 0, 1024)
            .err()
            .expect("must fail");
        assert!(
            !err.contains("fetch failed"),
            "TooLarge must not be retried as transient fetch failed, got: {err}"
        );
        assert_eq!(err, "download_size_exceeds_limit");
    }
}
