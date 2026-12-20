use codevalanche_conversations::imports::SourceRoots;
#[test]
fn a_relative_working_directory_is_refused_without_falling_back_to_process_cwd() {
    let process_cwd = std::env::current_dir().unwrap();
    let roots = SourceRoots {
        claude: process_cwd.clone(),
        codex: process_cwd.clone(),
        cursor_user: process_cwd.clone(),
        temporary: process_cwd.clone(),
        max_session_file_bytes: 1024,
        working_directory: None,
    }
    .with_working_directory("relative".into());
    assert!(roots.list("claude-code", None).is_err());
    assert!(!roots.detect("claude-code").available);
    assert!(roots.watch_paths().is_empty());
    assert_eq!(std::env::current_dir().unwrap(), process_cwd);
}
