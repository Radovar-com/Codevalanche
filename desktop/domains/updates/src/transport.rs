use crate::{HttpRequest, HttpResponse, HttpTransport};
use std::{
    collections::BTreeMap,
    net::{IpAddr, ToSocketAddrs},
    sync::Arc,
    time::Duration,
};
pub struct NativeHttpsTransport;
impl NativeHttpsTransport {
    #[cfg(any(test, feature = "test-support"))]
    pub fn for_test_loopback(certificate_pem: &[u8]) -> Result<Arc<dyn HttpTransport>, String> {
        let certificate = native_tls::Certificate::from_pem(certificate_pem)
            .map_err(|_| "update_transport_failed")?;
        let connector = native_tls::TlsConnector::builder()
            .add_root_certificate(certificate)
            .build()
            .map_err(|_| "update_transport_failed")?;
        Ok(Arc::new(TestLoopbackHttpsTransport(connector)))
    }
}
#[cfg(any(test, feature = "test-support"))]
struct TestLoopbackHttpsTransport(native_tls::TlsConnector);
#[cfg(any(test, feature = "test-support"))]
impl HttpTransport for TestLoopbackHttpsTransport {
    fn get(&self, request: HttpRequest) -> Result<HttpResponse, String> {
        fetch(request, self.0.clone(), true)
    }
}
fn public_address(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !(a == 0
                || a == 10
                || a == 127
                || a >= 224
                || (a == 100 && (64..=127).contains(&b))
                || (a == 169 && b == 254)
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192 && b == 168)
                || (a == 192 && b == 0)
                || (a == 192 && b == 88 && c == 99)
                || (a == 198 && (b == 18 || b == 19))
                || (a == 198 && b == 51 && c == 100)
                || (a == 203 && b == 0 && c == 113))
        }
        IpAddr::V6(ip) => {
            let s = ip.segments();
            // NAT64 (RFC 6052): the IPv4 host an IPv6-only network reaches here.
            if s[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
                let [.., a, b, c, d] = ip.octets();
                return public_address(&IpAddr::V4([a, b, c, d].into()));
            }
            s[0] & 0xe000 == 0x2000
                && s[0] != 0x2002
                && !(s[0] == 0x2001 && (s[1] < 0x200 || s[1] == 0xdb8))
                && !(s[0] == 0x3fff && s[1] & 0xf000 == 0)
        }
    }
}
pub fn authorize_https_destination(url: &str, addresses: &[IpAddr]) -> Result<(), String> {
    let url = url::Url::parse(url).map_err(|_| "update_artifact_url_invalid")?;
    let host = url
        .host_str()
        .ok_or("update_artifact_url_invalid")?
        .trim_end_matches('.')
        .to_lowercase();
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || addresses.is_empty()
        || addresses.iter().any(|ip| !public_address(ip))
    {
        return Err("update_artifact_url_invalid".into());
    }
    Ok(())
}
impl HttpTransport for NativeHttpsTransport {
    fn get(&self, request: HttpRequest) -> Result<HttpResponse, String> {
        let connector = native_tls::TlsConnector::new().map_err(|_| "update_transport_failed")?;
        fetch(request, connector, false)
    }
}
fn fetch(
    request: HttpRequest,
    connector: native_tls::TlsConnector,
    fixture_loopback: bool,
) -> Result<HttpResponse, String> {
    let mut current = url::Url::parse(&request.url).map_err(|_| "update_artifact_url_invalid")?;
    let mut headers = request.headers;
    for hop in 0..=5 {
        // Resolve, authorize every answer, then pin exactly that address set.
        let host = current.host_str().ok_or("update_artifact_url_invalid")?;
        let port = current
            .port_or_known_default()
            .ok_or("update_artifact_url_invalid")?;
        if current.scheme() != "https"
            || !current.username().is_empty()
            || current.password().is_some()
        {
            return Err("update_artifact_url_invalid".into());
        }
        let addresses: Vec<_> = (host, port)
            .to_socket_addrs()
            .map_err(|_| "update_transport_failed")?
            .collect();
        let ips = addresses.iter().map(|a| a.ip()).collect::<Vec<_>>();
        #[cfg(any(test, feature = "test-support"))]
        let fixture_authorized =
            fixture_loopback && !ips.is_empty() && ips.iter().all(IpAddr::is_loopback);
        #[cfg(not(any(test, feature = "test-support")))]
        let fixture_authorized = {
            let _ = fixture_loopback;
            false
        };
        if !fixture_authorized {
            authorize_https_destination(current.as_str(), &ips)?;
        }
        let pinned = addresses.clone();
        let expected = format!("{host}:{port}");
        let agent = ureq::AgentBuilder::new()
            .tls_connector(Arc::new(connector.clone()))
            .redirects(0)
            .timeout_connect(Duration::from_secs(6))
            .timeout_read(Duration::from_secs(6))
            .timeout_write(Duration::from_secs(6))
            .resolver(move |netloc: &str| {
                if netloc == expected {
                    Ok(pinned.clone())
                } else {
                    Err(std::io::Error::other("unapproved DNS name"))
                }
            })
            .build();
        let mut call = agent.get(current.as_str());
        for (name, value) in &headers {
            call = call.set(name, value);
        }
        let response = match call.call() {
            Ok(r) => r,
            Err(ureq::Error::Status(_, r)) => r,
            Err(_) => return Err("update_transport_failed".into()),
        };
        let status = response.status();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            if hop == 5 {
                return Err("update_redirect_limit".into());
            }
            let next = current
                .join(
                    response
                        .header("location")
                        .ok_or("update_redirect_invalid")?,
                )
                .map_err(|_| "update_redirect_invalid")?;
            if next.origin() != current.origin() {
                headers.retain(|key, _| {
                    !matches!(
                        key.to_ascii_lowercase().as_str(),
                        "authorization" | "cookie" | "proxy-authorization"
                    )
                });
            }
            current = next;
            continue;
        }
        let mut out = BTreeMap::new();
        for name in response.headers_names() {
            if let Some(value) = response.header(&name) {
                out.insert(name.to_ascii_lowercase(), value.to_string());
            }
        }
        return Ok(HttpResponse {
            status,
            headers: out,
            body: Box::new(response.into_reader()),
        });
    }
    Err("update_redirect_limit".into())
}
