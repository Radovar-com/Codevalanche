use super::*;

#[test]
fn embedded_nul_cannot_truncate_or_inject_environment_entries() {
    for (key, value) in [("A\0B", "value"), ("A", "before\0INJECTED=after")] {
        let env = BTreeMap::from([(key.to_owned(), value.to_owned())]);
        assert!(matches!(environment_block(&env), Err(ContainmentError::Spawn(code)) if code == "environment_contains_nul"));
    }
}

#[test]
fn unicode_environment_remains_sorted_and_double_nul_terminated() {
    let env = BTreeMap::from([("alpha".into(), "雪☃".into()), ("Z".into(), "".into())]);
    let block = environment_block(&env).expect("valid environment");
    assert_eq!(block, "alpha=雪☃\0Z=\0\0".encode_utf16().collect::<Vec<_>>());
}

#[test]
fn environment_preserves_case_ties_values_and_explicit_empty_block() {
    let env = BTreeMap::from([
        ("a".into(), "x=y".into()), ("A".into(), "🦀".into()), ("B".into(), "".into()),
    ]);
    assert_eq!(environment_block(&env).unwrap(), "A=🦀\0a=x=y\0B=\0\0".encode_utf16().collect::<Vec<_>>());
    assert_eq!(environment_block(&BTreeMap::new()).unwrap(), [0, 0]);
}

#[cfg(windows)]
#[test]
fn embedded_nul_paths_and_arguments_are_refused_before_creation() {
    let executable = std::env::current_exe().expect("test executable");
    let cwd = std::env::current_dir().expect("test directory");
    let env = BTreeMap::from([("A".into(), "B".into())]);
    for (path, args, directory) in [
        (Path::new("truncated\0executable"), vec![], cwd.as_path()),
        (executable.as_path(), vec!["before\0after".into()], cwd.as_path()),
        (executable.as_path(), vec![], Path::new("truncated\0directory")),
    ] {
        assert!(matches!(platform::create_contained_suspended(path, &args, directory, &env),
            Err(ContainmentError::Spawn(code)) if code == "process_string_contains_nul"));
    }
}

#[test]
fn n10_mediul_copilului_de_test_pastreaza_systemroot_scris_cu_majuscule() {
    let vars = [("SYSTEMROOT", r"C:\WINDOWS"), ("windir", r"C:\WINDOWS"), ("Temp", r"C:\t"), ("TMP", r"C:\t"), ("PATH", "x")]
        .map(|(k, v)| (k.to_owned(), v.to_owned()));
    let env = super::test_child_environment_from(vars);
    assert_eq!(env.keys().map(String::as_str).collect::<Vec<_>>(), ["SystemRoot", "TEMP", "TMP", "WINDIR"],
        "numele Windows nu țin cont de majuscule: SystemRoot scris SYSTEMROOT trebuie să ajungă la copil");
    assert_eq!(env["SystemRoot"], r"C:\WINDOWS");
}
