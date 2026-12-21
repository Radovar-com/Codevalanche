//! Account verifier transport. Only the desktop's configured origin receives
//! the short-lived browser credential. Do not retain response or request data.
use super::account::{AccountHttp, HttpAnswer};
use super::codec::{BoxFuture, Signal};
use reqwest::{header, redirect::Policy, Client};
use std::time::Duration;

pub struct NativeAccountHttp(Client);

impl NativeAccountHttp {
    pub fn new() -> Result<Self, reqwest::Error> {
        Client::builder()
            .https_only(true)
            .redirect(Policy::none())
            .referer(false)
            .timeout(Duration::from_secs(8))
            .build()
            .map(Self)
    }
}

impl AccountHttp for NativeAccountHttp {
    fn post<'a>(
        &'a self,
        url: &'a str,
        headers: &'a [(&'static str, String)],
        body: &'a str,
        max_body: usize,
        signal: Signal,
    ) -> BoxFuture<'a, Result<HttpAnswer, ()>> {
        Box::pin(async move {
            let post = async {
                let mut request = self.0.post(url).header(header::CACHE_CONTROL, "no-store");
                for (name, value) in headers {
                    let mut field = header::HeaderValue::from_str(value).map_err(|_| ())?;
                    field.set_sensitive(true);
                    request = request.header(*name, field);
                }
                let mut reply = request.body(body.to_owned()).send().await.map_err(|_| ())?;
                let status = reply.status().as_u16();
                let content_type = reply.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(str::to_owned);
                let mut bytes = Vec::new();
                while let Some(chunk) = reply.chunk().await.map_err(|_| ())? {
                    let remaining = max_body.saturating_sub(bytes.len());
                    if chunk.len() > remaining {
                        return Ok(HttpAnswer { status, content_type, body: Err(()) });
                    }
                    bytes.extend_from_slice(&chunk);
                }
                Ok(HttpAnswer { status, content_type, body: Ok(bytes) })
            };
            tokio::select! {
                biased;
                _ = signal.cancelled() => Err(()),
                answer = post => answer,
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn refuses_plaintext_and_already_cancelled_requests() -> Result<(), reqwest::Error> {
        let http = NativeAccountHttp::new()?;
        let url = "http://127.0.0.1:1/functions/v1/codevalanche-account";
        assert!(http.post(url, &[], "{}", 128, Signal::new()).await.is_err());
        let signal = Signal::new();
        signal.abort();
        assert!(http.post("https://127.0.0.1:1/", &[], "{}", 128, signal).await.is_err());
        Ok(())
    }
}
