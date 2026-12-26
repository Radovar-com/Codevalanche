// Test-only, use the same ICU data as the Node date and scheduling oracles.
// Never take the first entry for a country with more than one zone.
fn single_icu_zone(locale: &str) -> String {
    let node = std::env::var_os("CODEVALANCHE_TEST_NODE").unwrap_or_else(|| "node".into());
    let result = std::process::Command::new(node)
        .env_remove("NODE_OPTIONS")
        .args(["-e", r#"
          const locale = new Intl.Locale(process.argv[1]);
          const zones = locale.getTimeZones?.() ?? locale.timeZones;
          if (zones?.length !== 1) throw Error("expected one IANA zone for " + locale);
          process.stdout.write(zones[0]);
        "#, locale])
        .output()
        .expect("the date oracle requires Node with ICU");
    assert!(result.status.success(), "ICU lookup failed for {locale}: {}", String::from_utf8_lossy(&result.stderr));
    String::from_utf8(result.stdout).expect("IANA zone names are valid UTF-8")
}
