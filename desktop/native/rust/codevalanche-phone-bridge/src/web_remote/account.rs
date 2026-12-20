//! Port of `createWebRemoteAccountVerifier` (web-remote/account.mjs): the
//! desktop asks the existing account Edge Function who a browser's token
//! belongs to, on every admission, with no cache. The HTTP client is the
//! host's ([`AccountHttp`]); this module owns the request shape and the
//! strict reading of the answer. `buildWebRemoteAccountIdentity` runs in the
//! Edge Function, not on the desktop, and is not ported.
use super::authority::{AccountError, AccountIdentity, AccountVerifier};
use super::codec::{exact, is_safe_integer, BoxFuture, Clock, Fail, Signal};
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;

/// The answer of one POST. `body` is `Err` when reading it failed midway.
pub struct HttpAnswer {
    pub status: u16,
    pub content_type: Option<String>,
    pub body: std::result::Result<Vec<u8>, ()>,
}

/// The host's HTTPS client. It must not follow redirects, send cookies or a
/// referrer, or cache; it must honour `signal`, and should stop reading past
/// `max_body` bytes (answering at least `max_body + 1` of them). `Err` is a
/// network failure.
pub trait AccountHttp: Send + Sync {
    fn post<'a>(
        &'a self,
        url: &'a str,
        headers: &'a [(&'static str, String)],
        body: &'a str,
        max_body: usize,
        signal: Signal,
    ) -> BoxFuture<'a, std::result::Result<HttpAnswer, ()>>;
}

const MAX_BODY: usize = 16_384;
const TIMEOUT: Duration = Duration::from_secs(5);

fn uuid(value: &Value) -> bool {
    let Some(text) = value.as_str() else { return false };
    let shape = [8usize, 4, 4, 4, 12];
    let parts: Vec<&str> = text.split('-').collect();
    parts.len() == 5
        && parts.iter().zip(shape).all(|(part, length)| part.len() == length && part.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
}

pub struct AccountVerifierHttp {
    url: String,
    publishable_key: String,
    http: Arc<dyn AccountHttp>,
    clock: Arc<dyn Clock>,
}

impl AccountVerifierHttp {
    /// The endpoint and key are private owner configuration, never browser input.
    pub fn new(endpoint: &str, publishable_key: &str, http: Arc<dyn AccountHttp>, clock: Arc<dyn Clock>) -> Result<Self, Fail> {
        let configuration = || Fail::web("account_configuration");
        let url = url::Url::parse(endpoint).map_err(|_| configuration())?;
        if url.scheme() != "https"
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some_and(|f| !f.is_empty())
            || url.query().is_some_and(|q| !q.is_empty())
            || url.path() != "/functions/v1/codevalanche-account"
            || publishable_key.is_empty()
            || publishable_key.len() > 4096
            || publishable_key.contains(['\r', '\n'])
        {
            return Err(configuration());
        }
        let mut href = url;
        href.set_query(None);
        href.set_fragment(None);
        Ok(Self { url: href.to_string(), publishable_key: publishable_key.into(), http, clock })
    }

    /// The strict reading of a 200 answer.
    fn identity(&self, bytes: &[u8], signal: &Signal) -> Option<AccountIdentity> {
        let text = std::str::from_utf8(bytes).ok()?;
        let identity: Value = serde_json::from_str(text).ok()?;
        let now = self.clock.now_ms();
        let expires_at = is_safe_integer(&identity["expiresAt"])?;
        let aal = identity["aal"].as_str()?;
        let mfa = identity["mfaRequired"].as_bool()?;
        let valid = exact(&identity, &["version", "scope", "userId", "sessionId", "aal", "mfaRequired", "expiresAt"])
            && identity["version"] == 1
            && identity["scope"] == "web-remote"
            && uuid(&identity["userId"])
            && uuid(&identity["sessionId"])
            && matches!(aal, "aal1" | "aal2")
            && !(mfa && aal != "aal2")
            && expires_at > 0
            && expires_at > now
            && expires_at <= now + 60_000
            && !signal.is_aborted();
        valid.then(|| AccountIdentity {
            user_id: identity["userId"].as_str().unwrap_or_default().into(),
            session_id: identity["sessionId"].as_str().unwrap_or_default().into(),
            expires_at,
            mfa_required: Some(mfa),
            aal: aal.into(),
        })
    }

    pub async fn check(&self, token: &str, signal: Signal) -> std::result::Result<AccountIdentity, AccountError> {
        if token.is_empty() || super::codec::js_len(token) > 12_000 || token.chars().any(char::is_whitespace) {
            return Err(AccountError::Required);
        }
        let headers = [
            ("Content-Type", "application/json".to_owned()),
            ("apikey", self.publishable_key.clone()),
            ("Authorization", format!("Bearer {token}")),
        ];
        let body = r#"{"action":"get-web-remote-identity"}"#;
        let answer = tokio::time::timeout(TIMEOUT, self.http.post(&self.url, &headers, body, MAX_BODY, signal.clone()))
            .await
            .map_err(|_| AccountError::Unavailable)?
            .map_err(|()| AccountError::Unavailable)?;
        if answer.status == 429 || answer.status >= 500 {
            return Err(AccountError::Unavailable);
        }
        if answer.status != 200 || !answer.content_type.as_deref().is_some_and(|t| t.starts_with("application/json")) {
            return Err(AccountError::Required);
        }
        let bytes = answer.body.map_err(|()| AccountError::Unavailable)?;
        if bytes.len() > MAX_BODY {
            return Err(AccountError::Required);
        }
        self.identity(&bytes, &signal).ok_or(AccountError::Required)
    }
}

impl AccountVerifier for AccountVerifierHttp {
    fn verify<'a>(&'a self, token: &'a str, signal: Signal) -> BoxFuture<'a, std::result::Result<Option<AccountIdentity>, AccountError>> {
        Box::pin(async move { self.check(token, signal).await.map(Some) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Mutex;

    const USER: &str = "11111111-1111-4111-8111-111111111111";
    const SESSION: &str = "22222222-2222-4222-8222-222222222222";

    struct Fixed(i64);
    impl Clock for Fixed {
        fn now_ms(&self) -> i64 {
            self.0
        }
    }

    type Seen = Arc<Mutex<Vec<(String, Vec<(&'static str, String)>, String)>>>;
    struct Fake {
        answer: Box<dyn Fn() -> std::result::Result<HttpAnswer, ()> + Send + Sync>,
        seen: Seen,
    }
    impl AccountHttp for Fake {
        fn post<'a>(
            &'a self,
            url: &'a str,
            headers: &'a [(&'static str, String)],
            body: &'a str,
            _: usize,
            _: Signal,
        ) -> BoxFuture<'a, std::result::Result<HttpAnswer, ()>> {
            if let Ok(mut seen) = self.seen.lock() {
                seen.push((url.into(), headers.to_vec(), body.into()));
            }
            Box::pin(async move { (self.answer)() })
        }
    }

    fn json_answer(status: u16, value: Value) -> std::result::Result<HttpAnswer, ()> {
        Ok(HttpAnswer { status, content_type: Some("application/json".into()), body: Ok(value.to_string().into_bytes()) })
    }
    fn valid() -> Value {
        json!({"version":1,"scope":"web-remote","userId":USER,"sessionId":SESSION,"aal":"aal2","mfaRequired":true,"expiresAt":1_060_000})
    }
    fn verifier(answer: impl Fn() -> std::result::Result<HttpAnswer, ()> + Send + Sync + 'static) -> (AccountVerifierHttp, Seen) {
        let seen: Seen = Arc::default();
        let http = Arc::new(Fake { answer: Box::new(answer), seen: Arc::clone(&seen) });
        let verifier = AccountVerifierHttp::new("https://account.invalid/functions/v1/codevalanche-account", "public", http, Arc::new(Fixed(1_000_000)));
        (verifier.unwrap_or_else(|_| unreachable!()), seen)
    }

    #[tokio::test]
    async fn desktop_checks_the_configured_existing_edge_function_not_browser_claims() {
        let (verify, seen) = verifier(|| json_answer(200, valid()));
        assert_eq!(verify.check("real-access-token", Signal::new()).await.map(|i| i.user_id).ok().as_deref(), Some(USER));
        let seen = seen.lock().map(|s| s.clone()).unwrap_or_default();
        assert_eq!(seen[0].0, "https://account.invalid/functions/v1/codevalanche-account");
        assert!(seen[0].1.contains(&("Authorization", "Bearer real-access-token".into())));
        assert_eq!(seen[0].2, r#"{"action":"get-web-remote-identity"}"#);
    }

    #[tokio::test]
    async fn unconfigured_endpoint_redirects_old_get_account_replies_and_errors_grant_nothing() {
        let http: Arc<dyn AccountHttp> = Arc::new(Fake { answer: Box::new(|| Err(())), seen: Arc::default() });
        assert!(AccountVerifierHttp::new("http://evil.invalid/identity", "public", http, Arc::new(Fixed(0))).is_err());
        let mut extra = valid();
        extra["extra"] = json!(true);
        for answer in [
            json_answer(200, json!({"userId":USER,"sessionId":SESSION})),
            json_answer(401, json!({"error":"revoked"})),
            json_answer(200, extra),
            Ok(HttpAnswer { status: 200, content_type: Some("text/plain".into()), body: Ok(vec![b'x'; 17_000]) }),
        ] {
            let cell = Mutex::new(Some(answer));
            let (verify, _) = verifier(move || cell.lock().ok().and_then(|mut a| a.take()).unwrap_or(Err(())));
            assert_eq!(verify.check("token", Signal::new()).await.err(), Some(AccountError::Required));
        }
    }

    #[tokio::test]
    async fn only_server_attested_mfa_bounded_expiry_and_canonical_uuids_cross_the_boundary() {
        for (key, value) in [
            ("mfaRequired", json!("false")),
            ("aal", json!("aal1")),
            ("userId", json!("spoofed")),
            ("expiresAt", json!(1_000_000)),
            ("expiresAt", json!(2_000_000)),
            ("scope", json!("account")),
        ] {
            let mut invalid = valid();
            invalid[key] = value;
            let (verify, _) = verifier(move || json_answer(200, invalid.clone()));
            assert_eq!(verify.check("token", Signal::new()).await.err(), Some(AccountError::Required), "{key}");
        }
    }

    #[tokio::test]
    async fn temporary_account_throttles_and_network_failures_deny_without_declaring_revocation() {
        let answers: Vec<Box<dyn Fn() -> std::result::Result<HttpAnswer, ()> + Send + Sync>> = vec![
            Box::new(|| json_answer(429, json!({"error":"limited"}))),
            Box::new(|| json_answer(503, json!({"error":"offline"}))),
            Box::new(|| Err(())),
            Box::new(|| Ok(HttpAnswer { status: 200, content_type: Some("application/json".into()), body: Err(()) })),
        ];
        for answer in answers {
            let seen: Seen = Arc::default();
            let http = Arc::new(Fake { answer, seen });
            let verify = AccountVerifierHttp::new("https://account.invalid/functions/v1/codevalanche-account", "public", http, Arc::new(Fixed(1_000_000)))
                .unwrap_or_else(|_| unreachable!());
            assert_eq!(verify.check("token", Signal::new()).await.err(), Some(AccountError::Unavailable));
        }
    }
}
