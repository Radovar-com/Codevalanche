use super::*;
#[test]
fn immutable_profile_environments_are_thread_scoped_and_restore_on_unwind() {
    let barrier = Arc::new(std::sync::Barrier::new(2));
    let before = std::env::var("FN2_PROFILE_ENV_TEST");
    let workers = ["profile-a", "profile-b"].map(|name| {
        let barrier = barrier.clone();
        std::thread::spawn(move || {
            let _guard = configured_environment::enter(Arc::new(std::collections::BTreeMap::from(
                [("FN2_PROFILE_ENV_TEST".into(), name.into())],
            )));
            barrier.wait();
            assert_eq!(
                configured_environment::var("FN2_PROFILE_ENV_TEST").unwrap(),
                name
            );
            let _ = std::panic::catch_unwind(|| {
                let _nested = configured_environment::enter(Arc::new(Default::default()));
                assert!(configured_environment::var("FN2_PROFILE_ENV_TEST").is_err());
                panic!("scope probe")
            });
            assert_eq!(
                configured_environment::var("FN2_PROFILE_ENV_TEST").unwrap(),
                name
            );
        })
    });
    for worker in workers {
        worker.join().unwrap();
    }
    assert_eq!(std::env::var("FN2_PROFILE_ENV_TEST"), before);
}
