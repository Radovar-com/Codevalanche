//! The Vercel REST transport: one bounded, cancellable HTTPS request at a time.
//!
//! The token is sent only as a bearer header to the configured API base, never
//! in a URL, never followed across a redirect, and never logged.
use crate::{err, Result};
use codevalanche_workspace_web_core::Context;
use std::{
    io::Read,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

pub const API_BASE: &str = "https://api.vercel.com";
/// The largest answer body read from the API (project and team pages).
const MAX_BODY: u64 = 8 * 1024 * 1024;
const MAX_CERTIFICATE_FILE: u64 = 4 * 1024 * 1024;

pub(crate) struct Reply {
    pub status: u16,
    pub body: Vec<u8>,
}
impl Reply {
    pub fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body).unwrap_or(serde_json::Value::Null)
    }
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

#[derive(Clone, Debug)]
pub struct Timing {
    /// Ceiling for one small JSON request.
    pub request: Duration,
    /// Ceiling for one file upload.
    pub upload: Duration,
    /// Pause between two deployment status reads.
    pub poll: Duration,
    /// Ceiling for the whole upload, create and wait.
    pub deploy: Duration,
}
impl Default for Timing {
    fn default() -> Self {
        Self {
            request: Duration::from_secs(30),
            upload: Duration::from_secs(5 * 60),
            poll: Duration::from_secs(2),
            deploy: Duration::from_secs(20 * 60),
        }
    }
}

pub(crate) struct Api {
    base: String,
}
pub(crate) struct Call<'a> {
    pub method: &'static str,
    /// Path and query, starting with `/`.
    pub target: &'a str,
    pub headers: &'a [(&'static str, String)],
    pub body: Option<Vec<u8>>,
    pub timeout: Duration,
}

fn environment<'a>(ctx: &'a Context, names: &[&str]) -> Option<&'a str> {
    names
        .iter()
        .find_map(|name| ctx.environment.get(*name))
        .map(String::as_str)
        .filter(|value| !value.is_empty())
}

impl Api {
    pub fn new(base: impl Into<String>) -> Self {
        Self {
            base: base.into().trim_end_matches('/').to_owned(),
        }
    }
    fn client(&self, ctx: &Context, timeout: Duration) -> Result<reqwest::blocking::Client> {
        let mut builder = reqwest::blocking::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .timeout(timeout)
            .connect_timeout(timeout.min(Duration::from_secs(10)))
            .user_agent("codevalanche-desktop");
        // The host's own proxy and trust settings, as the app passes them on.
        if self.base.starts_with("https://") {
            if let Some(url) = environment(ctx, &["HTTPS_PROXY", "https_proxy"]) {
                let proxy = reqwest::Proxy::https(url).map_err(|_| err("vercel_request_failed"))?;
                builder = builder.proxy(proxy);
            }
            if let Some(file) = environment(ctx, &["SSL_CERT_FILE"]) {
                if let Ok(file) = std::fs::File::open(file) {
                    let mut pem = vec![];
                    if file.take(MAX_CERTIFICATE_FILE).read_to_end(&mut pem).is_ok() {
                        if let Ok(certificates) = reqwest::Certificate::from_pem_bundle(&pem) {
                            for certificate in certificates {
                                builder = builder.add_root_certificate(certificate);
                            }
                        }
                    }
                }
            }
        }
        builder.build().map_err(|_| err("vercel_request_failed"))
    }
    /// One request. `vercel_cancelled` as soon as the caller stops, `vercel_timeout` when the
    /// ceiling passes, `vercel_request_failed` for any other transport failure.
    pub fn call(
        &self,
        ctx: &Context,
        token: &str,
        call: Call<'_>,
        cancelled: &AtomicBool,
    ) -> Result<Reply> {
        if cancelled.load(Ordering::Acquire) {
            return Err(err("vercel_cancelled"));
        }
        let client = self.client(ctx, call.timeout)?;
        let method = reqwest::Method::from_bytes(call.method.as_bytes())
            .map_err(|_| err("vercel_request_failed"))?;
        let mut request = client
            .request(method, format!("{}{}", self.base, call.target))
            .bearer_auth(token);
        for (name, value) in call.headers {
            request = request.header(*name, value);
        }
        if let Some(body) = call.body {
            request = request.body(body);
        }
        let (sender, receiver) = mpsc::sync_channel(1);
        std::thread::spawn(move || {
            let outcome = request.send().map_err(|error| error.is_timeout()).and_then(|response| {
                let status = response.status().as_u16();
                let mut body = vec![];
                response
                    .take(MAX_BODY)
                    .read_to_end(&mut body)
                    .map(|_| Reply { status, body })
                    .map_err(|error| error.kind() == std::io::ErrorKind::TimedOut)
            });
            let _ = sender.send(outcome);
        });
        let started = Instant::now();
        loop {
            match receiver.recv_timeout(Duration::from_millis(25)) {
                Ok(Ok(reply)) => {
                    return if cancelled.load(Ordering::Acquire) {
                        Err(err("vercel_cancelled"))
                    } else {
                        Ok(reply)
                    }
                }
                Ok(Err(true)) => return Err(err("vercel_timeout")),
                Ok(Err(false)) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(err("vercel_request_failed"))
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if cancelled.load(Ordering::Acquire) {
                        return Err(err("vercel_cancelled"));
                    }
                    // The client's own ceiling ends the worker; this one ends the wait.
                    if started.elapsed() > call.timeout + Duration::from_secs(5) {
                        return Err(err("vercel_timeout"));
                    }
                }
            }
        }
    }
}
