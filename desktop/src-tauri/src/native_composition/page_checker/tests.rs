//! Running a real browser proves the measurements and images reflect the four rendered documents.
use super::*;
#[test]
fn renderer_draws_two_widths_in_both_themes_and_returns_two_real_pngs() {
    assert!(
        browser_path().is_some(),
        "This real-rendering test requires an installed Chromium browser."
    );
    let source = r#"<!doctype html><html><head><title>Comparație locală</title><style>@import url("data:text/css,body%7B%7D");
      body{background:var(--page-bg);color:var(--page-text)} p{background:white;color:#fafafa}
      table{width:600px}</style></head><body><table data-cv-anchor="cifre"><tr><td>42</td></tr></table>
      <p>Text cu contrast mic</p><script>throw Error("Eroare de exemplu")</script></body></html>"#;
    let answer = check_in_project("native-qa", source, true).unwrap();
    let c = &answer["checks"];
    assert_eq!(c["title"], json!({"present":true,"words":2}));
    assert!(
        c.get("unavailable").is_none() && c.get("timedOut").is_none(),
        "{c}"
    );
    assert_eq!(c["bytes"], source.len());
    assert_eq!(c["emptyBody"], false);
    assert_eq!(c["anchors"], 1);
    assert_eq!(c["overflowAt390"]["horizontal"], true);
    assert_eq!(c["usesPageVariables"], true);
    assert!(c["hardcodedColors"].as_u64().unwrap() > 0);
    assert!(c["scriptErrors"].to_string().contains("Eroare de exemplu"));
    assert!(c["blockedRequests"]
        .as_array()
        .unwrap()
        .iter()
        .any(|url| url.as_str().is_some_and(|s| s.starts_with("data"))));
    for mode in ["dark", "light"] {
        assert!(
            c["lowContrast"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["theme"] == mode),
            "{c}"
        );
    }
    let images = answer["screenshots"].as_array().unwrap();
    assert_eq!(images.len(), 2);
    for (image, width) in images.iter().zip([1200u32, 390]) {
        let png = STANDARD.decode(image["data"].as_str().unwrap()).unwrap();
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        assert_eq!(u32::from_be_bytes(png[16..20].try_into().unwrap()), width);
    }
}
#[test]
fn incomplete_render_preserves_static_facts_and_script_only_pages_are_inconclusive() {
    assert_eq!(
        report::initial("<!doctype html><title>Empty page</title><body><!--comment--></body>")
            ["emptyBody"],
        true
    );
    assert_eq!(
        report::initial(
            "<!doctype html><title>Script page</title><script>document.body.append('ok')</script>"
        )["emptyBody"],
        false
    );
}
#[test]
fn a_busy_checker_waits_for_a_free_place_instead_of_reporting_unavailable() {
    static BUSY: AtomicUsize = AtomicUsize::new(0);
    let first = admit(&BUSY, Instant::now()).unwrap();
    let _second = admit(&BUSY, Instant::now()).unwrap();
    assert!(
        admit(&BUSY, Instant::now() + Duration::from_millis(60)).is_none(),
        "both places stay taken"
    );
    let release = thread::spawn(move || {
        thread::sleep(Duration::from_millis(80));
        drop(first);
    });
    let third = admit(&BUSY, Instant::now() + START_BUDGET);
    release.join().unwrap();
    assert!(third.is_some(), "the place freed by the first check is taken");
    assert_eq!(BUSY.load(Ordering::Acquire), MAX_ACTIVE);
}
#[test]
fn starting_the_browser_has_its_own_budget_and_the_page_keeps_five_seconds() {
    assert!(START_BUDGET >= DEADLINE * 3);
    assert_eq!(DEADLINE, Duration::from_secs(5));
}
