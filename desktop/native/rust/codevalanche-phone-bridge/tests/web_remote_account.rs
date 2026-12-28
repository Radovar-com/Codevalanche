//! No admission of a browser reuses an earlier answer of the account service.
use codevalanche_phone_bridge::web_remote::account::{AccountHttp, AccountVerifierHttp, HttpAnswer};
use codevalanche_phone_bridge::web_remote::authority::{AccountError, AccountIdentity};
use codevalanche_phone_bridge::web_remote::codec::{b64, BoxFuture, Clock, Signal};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

const USER: &str = "11111111-1111-4111-8111-111111111111";
const SESSION: &str = "22222222-2222-4222-8222-222222222222";

struct Fixed;
impl Clock for Fixed {
    fn now_ms(&self) -> i64 {
        1_000_000
    }
}

struct Account {
    now: Mutex<(u16, Value)>,
    calls: Mutex<Vec<(String, Value)>>,
}
impl Account {
    fn answers(&self, status: u16, factors: Value) {
        *self.now.lock().unwrap() = (status, factors);
    }
}
struct Http(Arc<Account>);
impl AccountHttp for Http {
    fn post<'a>(&'a self, _: &'a str, headers: &'a [(&'static str, String)], body: &'a str, _: usize, _: Signal) -> BoxFuture<'a, Result<HttpAnswer, ()>> {
        let asked: Value = serde_json::from_str(body).unwrap();
        let bearer = headers.iter().find(|(name, _)| *name == "Authorization").unwrap().1.clone();
        self.0.calls.lock().unwrap().push((bearer, asked.clone()));
        let (status, factors) = self.0.now.lock().unwrap().clone();
        let reply = json!({"apiVersion":2,"requestId":asked["requestId"],"ok":status == 200,"data":{
            "userId":USER,"sessionId":SESSION,"policyVersion":1,"verifiedFactorCount":factors,
            "credentialChangedAt":null,"qualified":true,"sessionActive":true,"recoveryOnly":false}});
        Box::pin(async move { Ok(HttpAnswer { status, content_type: Some("application/json".into()), body: Ok(reply.to_string().into_bytes()) }) })
    }
}

fn setup() -> (AccountVerifierHttp, Arc<Account>) {
    let account = Arc::new(Account { now: Mutex::new((200, json!(0))), calls: Mutex::default() });
    let verify = AccountVerifierHttp::new("https://account.invalid/functions/v1/codevalanche-account", "public", Arc::new(Http(account.clone())), Arc::new(Fixed));
    (verify.unwrap_or_else(|_| panic!("the endpoint is accepted")), account)
}
fn mint(aal: &str) -> String {
    let claims = json!({"iss":"https://account.invalid/auth/v1","sub":USER,"session_id":SESSION,"exp":2000,"aal":aal});
    format!("e30.{}.fixture", b64(claims.to_string().as_bytes()))
}

#[tokio::test]
async fn every_admission_checks_the_current_factors_of_this_bearer() {
    let (verify, account) = setup();
    let (password, second_factor) = (mint("aal1"), mint("aal2"));
    assert_eq!(verify.check(&password, Signal::new()).await.unwrap().mfa_required, Some(false));
    account.answers(200, json!(1));
    assert_eq!(verify.check(&password, Signal::new()).await, Err(AccountError::Required), "a factor added since then counts");
    assert_eq!(verify.check(&second_factor, Signal::new()).await, Ok(AccountIdentity {
        user_id: USER.into(), session_id: SESSION.into(), expires_at: 1_060_000, mfa_required: Some(true), aal: "aal2".into(),
    }));
    let calls = account.calls.lock().unwrap();
    assert_eq!(calls.iter().map(|(bearer, _)| bearer.clone()).collect::<Vec<_>>(), [&password, &password, &second_factor].map(|t| format!("Bearer {t}")));
    assert!(calls.iter().all(|(_, asked)| asked["action"] == "remote.policy.evidence"));
    let ids: std::collections::BTreeSet<_> = calls.iter().map(|(_, asked)| asked["requestId"].to_string()).collect();
    assert_eq!(ids.len(), 3);
}

#[tokio::test]
async fn a_revoked_account_or_an_outage_never_reuses_a_previous_admission() {
    let (verify, account) = setup();
    let token = mint("aal2");
    assert_eq!(verify.check(&token, Signal::new()).await.unwrap().user_id, USER);
    for (status, refusal) in [(401, AccountError::Required), (403, AccountError::Required), (429, AccountError::Unavailable), (503, AccountError::Unavailable)] {
        account.answers(status, json!(0));
        assert_eq!(verify.check(&token, Signal::new()).await, Err(refusal), "{status}");
    }
    account.answers(200, Value::Null);
    assert_eq!(verify.check(&token, Signal::new()).await, Err(AccountError::Required), "missing factors");
    assert_eq!(account.calls.lock().unwrap().len(), 6);
}
