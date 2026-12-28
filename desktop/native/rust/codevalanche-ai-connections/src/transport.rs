//! Governed native outbound transport: all-answer DNS validation and socket pinning.
use crate::{
    Cancellation, HttpRequest, HttpResponse, HttpStreamResponse, HttpTransport, TransportError,
};
use std::{
    collections::BTreeMap,
    io::Read,
    net::{IpAddr, SocketAddr, ToSocketAddrs},
    sync::{mpsc, Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};
mod cancellable;
mod finite_reads;
pub use finite_reads::FiniteReads;
mod gemini;
#[cfg(test)]
mod deadline_tests;
#[cfg(test)]
mod shared_cases_tests;

fn limits(purpose: &str) -> Result<(u64, u64, usize, u64), TransportError> {
    Ok(match purpose {
        "identity_admin" | "loopback_identity" => (8_000, 8_000, 2_000_000, 2_000_000),
        "remote_api" => (310_000, 35_000, 4 * 1024 * 1024, 64 * 1024 * 1024),
        "speech_upload" => (120_000, 30_000, 10 * 1024 * 1024 + 64 * 1024, 1024 * 1024),
        "loopback_runtime" => (3_600_000, 130_000, 8 * 1024 * 1024, 64 * 1024 * 1024),
        "loopback_inference" => (3_600_000, 310_000, 8 * 1024 * 1024, 64 * 1024 * 1024),
        "loopback_download" => (3_600_000, 2_760_000, 1024 * 1024, 64 * 1024 * 1024),
        "artifact_download" => (86_400_000, 60_000, 1024 * 1024, 512 * 1024 * 1024 * 1024),
        _ => return Err(TransportError::Upstream),
    })
}
#[cfg(test)]
mod cancellation_tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/plugins/fn2-transport-cancel.rs"
    ));

    #[test]
    fn artifact_download_limit_allows_models_above_32_gib() {
        let (_, _, _, max_response) =
            limits("artifact_download").expect("artifact_download limits");
        assert!(
            max_response >= 512 * 1024 * 1024 * 1024,
            "artifact_download cap must accommodate >32 GiB GGUF models, got {max_response}"
        );
    }
}

fn subnet4(address: u32, network: [u8; 4], prefix: u32) -> bool {
    let mask = u32::MAX << (32 - prefix);
    address & mask == u32::from_be_bytes(network) & mask
}
fn subnet6(address: u128, network: &str, prefix: u32) -> bool {
    let mask = u128::MAX << (128 - prefix);
    network
        .parse::<std::net::Ipv6Addr>()
        .is_ok_and(|network| address & mask == u128::from(network) & mask)
}
pub fn is_public_address(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => {
            let number = u32::from(address);
            ![
                ([0, 0, 0, 0], 8),
                ([10, 0, 0, 0], 8),
                ([100, 64, 0, 0], 10),
                ([127, 0, 0, 0], 8),
                ([168, 63, 129, 16], 32),
                ([169, 254, 0, 0], 16),
                ([172, 16, 0, 0], 12),
                ([192, 0, 0, 0], 24),
                ([192, 0, 2, 0], 24),
                ([192, 88, 99, 0], 24),
                ([192, 168, 0, 0], 16),
                ([198, 18, 0, 0], 15),
                ([198, 51, 100, 0], 24),
                ([203, 0, 113, 0], 24),
                ([224, 0, 0, 0], 4),
                ([240, 0, 0, 0], 4),
            ]
            .iter()
            .any(|(network, prefix)| subnet4(number, *network, *prefix))
        }
        IpAddr::V6(address) => {
            let number = u128::from(address);
            subnet6(number, "2000::", 3)
                && ![
                    ("::", 128),
                    ("::1", 128),
                    ("::ffff:0:0", 96),
                    ("64:ff9b::", 96),
                    ("64:ff9b:1::", 48),
                    ("100::", 64),
                    ("2001::", 23),
                    ("2001:db8::", 32),
                    ("2002::", 16),
                    ("3fff::", 20),
                    ("fc00::", 7),
                    ("fe80::", 10),
                    ("ff00::", 8),
                ]
                .iter()
                .any(|(network, prefix)| subnet6(number, network, *prefix))
        }
    }
}

type DnsReply = mpsc::SyncSender<std::io::Result<Vec<SocketAddr>>>;
struct DnsJob {
    host: String,
    port: u16,
    reply: DnsReply,
}
struct DnsPool {
    sender: mpsc::SyncSender<DnsJob>,
}
impl DnsPool {
    fn global() -> &'static Self {
        static POOL: OnceLock<DnsPool> = OnceLock::new();
        POOL.get_or_init(|| {
            let (sender, receiver) = mpsc::sync_channel::<DnsJob>(64);
            let receiver = Arc::new(Mutex::new(receiver));
            for _ in 0..8 {
                let receiver = receiver.clone();
                std::thread::spawn(move || loop {
                    let job = match receiver
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .recv()
                    {
                        Ok(job) => job,
                        Err(_) => break,
                    };
                    let answer = (job.host.as_str(), job.port)
                        .to_socket_addrs()
                        .map(|addresses| addresses.collect());
                    let _ = job.reply.try_send(answer);
                });
            }
            DnsPool { sender }
        })
    }
    fn resolve(
        &self,
        host: String,
        port: u16,
        timeout: Duration,
    ) -> Result<Vec<SocketAddr>, TransportError> {
        if let Ok(address) = host.parse::<IpAddr>() {
            return Ok(vec![SocketAddr::new(address, port)]);
        }
        let (reply, receiver) = mpsc::sync_channel(1);
        self.sender
            .try_send(DnsJob { host, port, reply })
            .map_err(|_| TransportError::Busy)?;
        receiver
            .recv_timeout(timeout)
            .map_err(|_| TransportError::Timeout)?
            .map_err(|_| TransportError::Upstream)
    }
}

pub struct NativeTransport {
    tls: Arc<native_tls::TlsConnector>,
    gemini_client: reqwest::Client,
}
impl NativeTransport {
    pub fn new() -> Result<Self, String> {
        Self::from_environment(&BTreeMap::new())
    }
    pub fn from_environment(env: &BTreeMap<String, String>) -> Result<Self, String> {
        let tls =
            Arc::new(native_tls::TlsConnector::new().map_err(|_| "outbound_tls_unavailable")?);
        let gemini_client = gemini::client(tls.as_ref(), env)?;
        Ok(Self { tls, gemini_client })
    }
}
impl NativeTransport {
    fn open(&self, input: HttpRequest) -> Result<HttpStreamResponse, TransportError> {
        let started = Instant::now();
        let (total_ms, idle_ms, request_max, response_max) = limits(input.purpose)?;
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
        let max_bytes = input
            .max_bytes
            .min(usize::try_from(response_max).unwrap_or(usize::MAX));
        let timeout = Duration::from_millis(input.timeout_ms.min(total_ms));
        let url = url::Url::parse(&input.url).map_err(|_| TransportError::Upstream)?;
        let loopback = matches!(
            input.purpose,
            "loopback_runtime" | "loopback_inference" | "loopback_download" | "loopback_identity"
        );
        if !matches!(
            input.purpose,
            "remote_api"
                | "identity_admin"
                | "artifact_download"
                | "speech_upload"
                | "loopback_runtime"
                | "loopback_inference"
                | "loopback_download"
                | "loopback_identity"
        ) {
            return Err(TransportError::Upstream);
        }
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
        let addresses = DnsPool::global().resolve(
            host,
            url.port_or_known_default()
                .ok_or(TransportError::AddressForbidden)?,
            timeout.min(Duration::from_secs(5)),
        )?;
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
        let pinned = addresses.clone();
        let agent = ureq::AgentBuilder::new()
            .redirects(0)
            .try_proxy_from_env(false)
            .timeout(remaining)
            .timeout_read(Duration::from_millis(idle_ms).min(remaining))
            .tls_connector(self.tls.clone())
            .resolver(move |_: &str| Ok(pinned.clone()))
            .build();
        let mut request = agent
            .request(&input.method, url.as_str())
            .set("Accept-Encoding", "identity");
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
            if key.contains(['\r', '\n']) || value.contains(['\r', '\n']) {
                return Err(TransportError::Upstream);
            }
            request = request.set(&key, &value);
        }
        let response = match request.send_bytes(&input.body) {
            Ok(response) => response,
            Err(ureq::Error::Status(_, response)) => response,
            Err(ureq::Error::Transport(error)) => {
                return Err(
                    if started.elapsed() >= timeout
                        || error.kind() == ureq::ErrorKind::Io
                            && error.to_string().to_ascii_lowercase().contains("timed out")
                    {
                        TransportError::Timeout
                    } else {
                        TransportError::Upstream
                    },
                );
            }
        };
        let status = response.status();
        let headers: BTreeMap<String, String> = response
            .headers_names()
            .into_iter()
            .filter_map(|name| {
                response
                    .header(&name)
                    .map(|value| (name.to_ascii_lowercase(), value.into()))
            })
            .collect();
        let redirect =
            matches!(status, 301 | 302 | 303 | 307 | 308) && headers.contains_key("location");
        if !redirect
            && headers.get("content-encoding").is_some_and(|value| {
                !value.trim().is_empty() && !value.trim().eq_ignore_ascii_case("identity")
            })
        {
            // Do not enter a decoder for a compressed, untrusted image/body.
            return Err(TransportError::Upstream);
        }
        if !redirect
            && headers
                .get("content-length")
                .and_then(|value| value.parse::<u64>().ok())
                .is_some_and(|length| length > max_bytes as u64)
        {
            return Err(TransportError::TooLarge);
        }
        Ok(HttpStreamResponse {
            status,
            headers,
            reader: Box::new(BoundedReader {
                inner: response.into_reader(),
                remaining: max_bytes,
                deadline: started + timeout,
            }),
        })
    }
}
struct BoundedReader {
    inner: Box<dyn Read + Send + Sync>,
    remaining: usize,
    deadline: Instant,
}
impl Read for BoundedReader {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }
        if Instant::now() >= self.deadline {
            return Err(std::io::Error::from(std::io::ErrorKind::TimedOut));
        }
        let capacity = buffer.len().min(self.remaining.saturating_add(1));
        let count = self.inner.read(&mut buffer[..capacity])?;
        if count > self.remaining {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "response_body_too_large",
            ));
        }
        if Instant::now() > self.deadline {
            return Err(std::io::Error::from(std::io::ErrorKind::TimedOut));
        }
        self.remaining -= count;
        Ok(count)
    }
}
impl HttpTransport for NativeTransport {
    fn stream(&self, input: HttpRequest) -> Result<HttpStreamResponse, TransportError> {
        if input.purpose == "gemini_native" {
            gemini::open(&self.gemini_client, input, Cancellation::new())
        } else {
            self.open(input)
        }
    }
    fn stream_cancellable(
        &self,
        input: HttpRequest,
        cancel: Cancellation,
    ) -> Result<HttpStreamResponse, TransportError> {
        if cancel.is_cancelled() {
            return Err(TransportError::Cancelled);
        }
        if input.purpose == "gemini_native" {
            return gemini::open(&self.gemini_client, input, cancel);
        }
        cancellable::open(self.tls.as_ref(), input, cancel)
    }
    fn execute(&self, input: HttpRequest) -> Result<HttpResponse, TransportError> {
        let max_bytes = input.max_bytes;
        collect_response(self.stream(input)?, max_bytes)
    }
}

fn collect_response(
    mut response: HttpStreamResponse,
    max_bytes: usize,
) -> Result<HttpResponse, TransportError> {
    if response
        .headers
        .get("content-length")
        .and_then(|value| value.parse::<usize>().ok())
        .is_some_and(|size| size > max_bytes)
    {
        return Err(TransportError::TooLarge);
    }
    // Keep the EOF probe inside the allocation when the upstream supplied
    // a bounded length, avoiding repeated growth and a final doubling.
    let capacity = response
        .headers
        .get("content-length")
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(0)
        .min(8 * 1024 * 1024)
        .saturating_add(1);
    let mut body = Vec::with_capacity(capacity);
    response
        .reader
        .read_to_end(&mut body)
        .map_err(|error| match error.kind() {
            std::io::ErrorKind::TimedOut => TransportError::Timeout,
            std::io::ErrorKind::InvalidData if error.to_string() == "response_body_too_large" => {
                TransportError::TooLarge
            }
            _ => TransportError::Upstream,
        })?;
    Ok(HttpResponse {
        status: response.status,
        headers: response.headers,
        body,
    })
}
