//! Verify each browser credential against the existing account authority.
//! The service authenticates the bearer and checks its active session. Bind
//! that fresh reply to this request before reading the matching token's
//! assurance level. No cached identity can authorize another admission.
use super::authority::{AccountError, AccountIdentity, AccountVerifier};
use super::codec::{exact, is_safe_integer, random_uuid, unb64, BoxFuture, Clock, Fail, Signal};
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
    issuer: String,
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
        let issuer = format!("{}/auth/v1", href.origin().ascii_serialization());
        Ok(Self { url: href.to_string(), issuer, publishable_key: publishable_key.into(), http, clock })
    }

    fn identity(&self, bytes: &[u8], signal: &Signal, request_id: &str, token: &str) -> Option<AccountIdentity> {
        let reply: Value = serde_json::from_slice(bytes).ok()?;
        let data = &reply["data"];
        if !exact(&reply, &["apiVersion", "requestId", "ok", "data"])
            || reply["apiVersion"] != 2 || reply["requestId"] != request_id || reply["ok"] != true
            || !exact(data, &["userId", "sessionId", "policyVersion", "qualified", "verifiedFactorCount",
                "credentialChangedAt", "recoveryOnly", "sessionActive"])
            || data["qualified"] != true || data["sessionActive"] != true || data["recoveryOnly"] != false
            || !(data["credentialChangedAt"].is_null() || data["credentialChangedAt"].is_string())
            || is_safe_integer(&data["policyVersion"])? <= 0
            || !uuid(&data["userId"]) || !uuid(&data["sessionId"])
        {
            return None;
        }
        let factors = is_safe_integer(&data["verifiedFactorCount"])?;
        let mut parts = token.split('.');
        let segments = [parts.next()?, parts.next()?, parts.next()?];
        if parts.next().is_some() || segments.iter().any(|part| {
            part.is_empty() || !part.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        }) {
            return None;
        }
        let claims: Value = serde_json::from_slice(&unb64(segments[1])?).ok()?;
        let aal = claims["aal"].as_str()?;
        let now = self.clock.now_ms();
        let expiry = is_safe_integer(&claims["exp"])?.checked_mul(1000)?;
        if claims["iss"] != self.issuer || claims["sub"] != data["userId"] || claims["session_id"] != data["sessionId"]
            || factors < 0 || !matches!(aal, "aal1" | "aal2") || (factors > 0 && aal != "aal2")
            || now <= 0 || expiry <= now || expiry > 9_007_199_254_740_991 || signal.is_aborted()
        {
            return None;
        }
        Some(AccountIdentity {
            user_id: data["userId"].as_str()?.into(),
            session_id: data["sessionId"].as_str()?.into(),
            expires_at: expiry.min(now.checked_add(60_000)?),
            mfa_required: Some(factors > 0),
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
        let request_id = random_uuid();
        let body = serde_json::json!({"apiVersion":2, "action":"remote.policy.evidence", "requestId":request_id}).to_string();
        let answer = tokio::time::timeout(TIMEOUT, self.http.post(&self.url, &headers, &body, MAX_BODY, signal.clone()))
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
        self.identity(&bytes, &signal, &request_id, token).ok_or(AccountError::Required)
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
            Box::pin(async move {
                let mut reply = (self.answer)()?;
                if let Ok(bytes) = &mut reply.body {
                    let mut value: Value = serde_json::from_slice(bytes).unwrap_or_default();
                    if value["requestId"] == "echo" {
                        let request: Value = serde_json::from_str(body).map_err(|_| ())?;
                        value["requestId"] = request["requestId"].clone();
                        *bytes = value.to_string().into_bytes();
                    }
                }
                Ok(reply)
            })
        }
    }

    fn json_answer(status: u16, value: Value) -> std::result::Result<HttpAnswer, ()> {
        Ok(HttpAnswer { status, content_type: Some("application/json".into()), body: Ok(value.to_string().into_bytes()) })
    }
    fn valid() -> Value {
        json!({"apiVersion":2,"requestId":"echo","ok":true,"data":{
            "userId":USER,"sessionId":SESSION,"policyVersion":1,"qualified":true,
            "verifiedFactorCount":1,"credentialChangedAt":null,"recoveryOnly":false,"sessionActive":true
        }})
    }

    fn token(overrides: Value) -> String {
        let mut claims = json!({"iss":"https://account.invalid/auth/v1","sub":USER,"session_id":SESSION,"exp":2000,"aal":"aal2"});
        if let Some(fields) = overrides.as_object() {
            for (name, value) in fields {
                claims[name] = value.clone();
            }
        }
        format!("e30.{}.fixture", super::super::codec::b64(claims.to_string().as_bytes()))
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
        let credential = token(json!({}));
        let identity = verify.check(&credential, Signal::new()).await.ok();
        assert_eq!(identity.as_ref().map(|i| i.user_id.as_str()), Some(USER));
        assert_eq!(identity.as_ref().map(|i| i.expires_at), Some(1_060_000));
        assert_eq!(identity.and_then(|i| i.mfa_required), Some(true));
        assert!(verify.check(&credential, Signal::new()).await.is_ok());
        let seen = seen.lock().map(|s| s.clone()).unwrap_or_default();
        assert_eq!(seen[0].0, "https://account.invalid/functions/v1/codevalanche-account");
        assert!(seen[0].1.contains(&("Authorization", format!("Bearer {credential}"))));
        let body = serde_json::from_str::<Value>(&seen[0].2).unwrap_or_default();
        assert!(uuid(&body["requestId"]));
        assert_eq!(body, json!({"action":"remote.policy.evidence","apiVersion":2,"requestId":body["requestId"]}));
        assert_ne!(seen[0].2, seen[1].2);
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
            assert_eq!(verify.check(&token(json!({})), Signal::new()).await.err(), Some(AccountError::Required));
        }
    }

    #[tokio::test]
    async fn only_server_attested_mfa_bounded_expiry_and_canonical_uuids_cross_the_boundary() {
        for (key, value) in [
            ("verifiedFactorCount", json!("1")), ("verifiedFactorCount", json!(-1)),
            ("verifiedFactorCount", Value::Null), ("sessionActive", json!(false)),
            ("qualified", json!(false)), ("policyVersion", json!(0)), ("recoveryOnly", json!(true)),
            ("userId", json!("spoofed")), ("sessionId", json!(USER)), ("extra", json!(true)),
        ] {
            let mut invalid = valid();
            invalid["data"][key] = value;
            let (verify, _) = verifier(move || json_answer(200, invalid.clone()));
            assert_eq!(verify.check(&token(json!({})), Signal::new()).await.err(), Some(AccountError::Required), "{key}");
        }
        for (key,value) in [("apiVersion",json!(1)), ("requestId",json!("old")), ("ok",json!(false))] {
            let mut invalid = valid();
            invalid[key] = value;
            let (verify, _) = verifier(move || json_answer(200, invalid.clone()));
            assert_eq!(verify.check(&token(json!({})), Signal::new()).await.err(), Some(AccountError::Required));
        }
        let (verify, _) = verifier(|| json_answer(200, valid()));
        for patch in [
            json!({"sub":SESSION}), json!({"session_id":USER}), json!({"exp":1000}), json!({"aal":"aal1"}),
            json!({"aal":"unexpected"}), json!({"exp":"2000"}), json!({"iss":"https://other.invalid/auth/v1"}),
        ] {
            assert_eq!(verify.check(&token(patch), Signal::new()).await.err(), Some(AccountError::Required));
        }
        let (verify, _) = verifier(|| {
            let mut none = valid();
            none["data"]["verifiedFactorCount"] = json!(0);
            json_answer(200, none)
        });
        let result = verify.check(&token(json!({"aal":"aal1","exp":1010})), Signal::new()).await;
        assert_eq!(result.map(|i| (i.mfa_required, i.expires_at)), Ok((Some(false),1_010_000)));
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
