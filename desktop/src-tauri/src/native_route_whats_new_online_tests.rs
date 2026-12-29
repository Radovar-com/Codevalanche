//! The What's new route: one plain GET of the fixed site file with no
//! credential, and only a closed plain-text shape comes back to the page.
use super::*;
use crate::fn7_auth::custody::ServiceResponse;
use std::sync::Mutex;

struct Site {
    status: u16,
    body: Vec<u8>,
    asked: Mutex<Vec<(String, String, String, String, usize, Option<&'static str>)>>,
}
impl AccountService for Site {
    fn send(&self, request: &ServiceRequest<'_>) -> Result<ServiceResponse, ()> {
        self.asked.lock().unwrap().push((
            request.method.to_owned(),
            request.url.to_owned(),
            request.bearer.to_owned(),
            request.apikey.to_owned(),
            request.body.len(),
            request.content_type,
        ));
        if self.status == 0 {
            return Err(());
        }
        Ok(ServiceResponse { status: self.status, content_type: Some("application/json".into()), retry_after: None, body: self.body.clone() })
    }
}

fn route(status: u16, body: Value) -> (WhatsNewOnlineRoute, Arc<Site>) {
    let site = Arc::new(Site { status, body: serde_json::to_vec(&body).unwrap(), asked: Mutex::new(vec![]) });
    (WhatsNewOnlineRoute { service: site.clone(), url: SOURCE_URL }, site)
}

fn copy(headline: &str) -> Value {
    json!({"headline": headline, "summary": "Short line.", "sections": [{"title": "Faster", "body": "Answers appear sooner."}, {"title": "Stop", "body": "Stop stops.", "detail": "Also for agents."}]})
}

fn file(notes: Value) -> Value {
    json!({"schema": SCHEMA, "notes": notes})
}

fn answer(response: &ExtensionResponse) -> Value {
    serde_json::from_slice(&response.body).unwrap()
}

#[test]
fn asks_the_fixed_site_file_with_a_plain_get_and_no_credential() {
    let (route, site) = route(200, file(json!([{"version": "1.1.76", "copy": {"en": copy("New"), "ro": copy("Nou")}}])));
    let response = route.get();
    assert_eq!(response.status, 200);
    let asked = site.asked.lock().unwrap();
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0], ("GET".to_owned(), "https://codevalanche.com/desktop/whats-new.json".to_owned(), String::new(), String::new(), 0, None));
    let body = answer(&response);
    assert_eq!(body["notes"][0]["version"], "1.1.76");
    assert_eq!(body["notes"][0]["copy"]["ro"]["headline"], "Nou");
    assert_eq!(body["notes"][0]["copy"]["en"]["sections"][1]["detail"], "Also for agents.");
}

#[test]
fn the_source_is_https_on_the_product_site_with_no_query() {
    let url = url::Url::parse(SOURCE_URL).unwrap();
    assert_eq!((url.scheme(), url.host_str(), url.query(), url.fragment()), ("https", Some("codevalanche.com"), None, None));
}

#[test]
fn any_failure_answers_not_ok_so_the_page_keeps_its_bundled_text() {
    for (status, body) in [
        (0, file(json!([]))),
        (404, file(json!([]))),
        (500, file(json!([]))),
        (200, json!({"schema": "other@1", "notes": []})),
        (200, json!({"schema": SCHEMA, "notes": [], "extra": 1})),
        (200, json!("not an object")),
    ] {
        let (route, _) = route(status, body);
        let response = route.get();
        assert_eq!(response.status, 503);
        assert_eq!(answer(&response), json!({"ok": false}));
    }
}

/// The site is written for the newest version, so it may know a language this
/// one does not offer: that copy is left out and the rest is read.
#[test]
fn a_language_this_version_does_not_offer_is_left_out() {
    let body = file(json!([{"version": "1.1.76", "copy": {"en": copy("x"), "xx": copy("Unknown language")}}]));
    let notes = checked_notes(&serde_json::to_vec(&body).unwrap()).expect("the known languages are read");
    assert_eq!(notes[0]["copy"]["en"]["headline"], "x");
    assert!(notes[0]["copy"].get("xx").is_none());
}

#[test]
fn one_bad_field_refuses_the_whole_file() {
    let bad_notes = [
        json!([{"version": "1.1.76", "copy": {"ro": copy("No English")}}]),
        json!([{"version": "latest", "copy": {"en": copy("x")}}]),
        json!([{"version": "1.1.76", "copy": {"en": copy("<b>markup</b>")}}]),
        json!([{"version": "1.1.76", "copy": {"en": copy("line\nbreak")}}]),
        json!([{"version": "1.1.76", "copy": {"en": copy(&"x".repeat(121))}}]),
        json!([{"version": "1.1.76", "copy": {"en": copy("bidi \u{202e} trick")}}]),
        json!([{"version": "1.1.76", "copy": {"en": {"headline": "x", "summary": "y", "sections": []}}}]),
        json!([{"version": "1.1.76", "copy": {"en": {"headline": "x", "summary": "y", "sections": [{"title": "t", "body": "b", "href": "https://example.com"}]}}}]),
        json!([{"version": "1.1.76", "copy": {"en": {"headline": "x", "summary": "y", "link": "https://codevalanche.com", "sections": [{"title": "t", "body": "b"}]}}}]),
        json!([{"version": "1.1.76", "copy": {"en": copy("x")}, "extra": true}]),
    ];
    for notes in bad_notes {
        assert!(checked_notes(&serde_json::to_vec(&file(notes.clone())).unwrap()).is_none(), "accepted {notes}");
    }
    let too_many: Vec<Value> = (0..=MAX_NOTES).map(|i| json!({"version": format!("1.1.{i}"), "copy": {"en": copy("x")}})).collect();
    assert!(checked_notes(&serde_json::to_vec(&file(Value::Array(too_many))).unwrap()).is_none());
}

#[test]
fn every_ui_language_is_accepted() {
    let mut copies = Map::new();
    for tag in LOCALES {
        copies.insert((*tag).to_owned(), copy("Hello"));
    }
    assert!(LOCALES.len() >= 18, "a language was lost");
    let notes = checked_notes(&serde_json::to_vec(&file(json!([{"version": "1.1.75.3", "copy": copies}]))).unwrap()).unwrap();
    assert_eq!(notes[0]["copy"].as_object().unwrap().len(), LOCALES.len());
}

#[test]
fn only_get_and_only_its_path() {
    let (route, _) = route(200, file(json!([])));
    assert_eq!(route.methods(), &[("GET", "desktop.settings_read")]);
    assert!(route.matches(PATH));
    assert!(!route.matches("/api/codevalanche-desktop/whats-new-online/x"));
    assert_eq!(route.max_body(&http::Method::GET, "desktop.settings_read"), 0);
}

#[test]
fn the_row_exists_only_with_its_switch() {
    assert!(build(&HashMap::new()).is_none());
    assert!(build(&HashMap::from([(FLAG, "0")])).is_none());
    assert!(build(&HashMap::from([(FLAG, "1")])).is_some());
}

#[test]
fn information_online() {
    let sample = |file: Value| {
        let (handler, _) = route(200, file);
        let reply = handler.get();
        assert_eq!(reply.headers, vec![("content-type".to_owned(), "application/json".to_owned()),
            ("cache-control".to_owned(), "no-store".to_owned())]);
        (reply.status, answer(&reply))
    };
    let full = || sample(file(json!([{"version":"1.1.90.4","copy":{"en":copy("New"),"fr":copy("Notes")}}])));
    let ok = Notes::schema();
    let unavailable = Unavailable::schema();
    assert_eq!(full().1["notes"][0]["copy"]["fr"]["headline"], "Notes");
    let a = wire::verify_message("localized", 200, ok.clone(), 22, full);
    let b = wire::verify_message("empty", 200, ok.clone(), 2, || sample(file(json!([]))));
    let c = wire::verify_message("fallback", 503, unavailable.clone(), 1, || sample(file(json!([{}]))));
    assert_eq!(a + b + c, 78);
    assert!(plain(Some(&json!("🍂".repeat(TITLE))), TITLE).is_some());
    assert!(plain(Some(&json!("🍂".repeat(TITLE + 1))), TITLE).is_none());
    let (handler, _) = route(200, file(json!([])));
    let (method, action) = handler.methods()[0];
    println!("\nCV_INFO_ROUTE {}", json!({"id":"online","mutations":a+b+c,"method":method,"action":action,"path":PATH,
        "requestBytes":handler.max_body(&http::Method::GET,action),"responses":{"200":ok,"503":unavailable},
        "deadlines":{"sourceMs":TIMEOUT_MS},"limits":{"responseBytes":MAX_RESPONSE_BYTES,
            "notes":MAX_NOTES,"sections":MAX_SECTIONS,"scalars":{"title":TITLE,"body":BODY,
                "detail":DETAIL,"headline":HEADLINE,"summary":SUMMARY}}}));
}
