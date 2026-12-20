use super::*;

#[test]
fn recorded_move_recovers_only_in_its_original_repository() {
    let fixture = tempfile::tempdir().unwrap();
    let place = fixture.path();
    let repo = place.join("source");
    let other = place.join("copy");
    for root in [&repo, &other] {
        std::fs::create_dir(root).unwrap();
        run(root, &["init", "--initial-branch", "main"]).unwrap();
    }
    let common = repo.join(".git").canonicalize().unwrap();
    let other_common = other.join(".git").canonicalize().unwrap();
    let parent = place.join(".creator-worktrees");
    std::fs::create_dir(&parent).unwrap();
    let source = parent.join("unit-branch");
    std::fs::create_dir(&source).unwrap();
    std::fs::write(source.join("contents"), b"original").unwrap();
    let quarantine = parent.join(format!("{}{}", quarantine_prefix(&source), uuid::Uuid::new_v4().simple()));
    let receipt = json!({"source": source, "path": quarantine, "identity": identity(&source).unwrap(),
        "repositoryIdentity": identity(&common).unwrap(), "branch":"unit-branch", "recordsPending":true});
    set_leftover(&common, &quarantine, Some(receipt)).unwrap();
    std::fs::copy(ledger(&common), ledger(&other_common)).unwrap();
    finish_interrupted_cleanups(&other, place).unwrap();
    assert_eq!(std::fs::read(source.join("contents")).unwrap(), b"original");
    assert_eq!(read_ledger(&other_common).unwrap().len(), 1);
    // Original process stopped after writing intent, before the rename.
    finish_interrupted_cleanups(&repo, place).unwrap();
    assert!(!source.exists());
    assert!(!quarantine.exists());
    assert!(read_ledger(&common).unwrap().is_empty());
}

#[test]
fn changed_quarantine_and_unreadable_ledger_survive_recovery() {
    let fixture = tempfile::tempdir().unwrap();
    let repo = fixture.path();
    run(repo, &["init", "--initial-branch", "main"]).unwrap();
    let common = repo.join(".git").canonicalize().unwrap();
    let parent = repo.join(".creator-worktrees");
    std::fs::create_dir(&parent).unwrap();
    let source = parent.join("fixture");
    std::fs::create_dir(&source).unwrap();
    let quarantine = parent.join(format!("{}{}", quarantine_prefix(&source), uuid::Uuid::new_v4().simple()));
    std::fs::create_dir(&quarantine).unwrap();
    std::fs::write(quarantine.join("keep"), b"other directory").unwrap();
    let receipt = json!({"source":source,"path":quarantine,"identity":identity(&source).unwrap(),
        "repositoryIdentity":identity(&common).unwrap(),"branch":"fixture","recordsPending":true});
    set_leftover(&common, &quarantine, Some(receipt)).unwrap();
    finish_interrupted_cleanups(repo, repo).unwrap();
    assert_eq!(std::fs::read(quarantine.join("keep")).unwrap(), b"other directory");
    assert!(source.is_dir());
    std::fs::rename(&quarantine, parent.join("unrelated")).unwrap();
    // Even the original directory can now belong to an independent repository.
    run(&source, &["init", "--initial-branch", "main"]).unwrap();
    finish_interrupted_cleanups(repo, repo).unwrap();
    assert!(source.join(".git").is_dir());
    assert!(!quarantine.exists());
    assert_eq!(read_ledger(&common).unwrap().len(), 1);
    std::fs::write(ledger(&common), b"partial previous write").unwrap();
    assert!(finish_interrupted_cleanups(repo, repo).is_err());
    assert_eq!(std::fs::read(ledger(&common)).unwrap(), b"partial previous write");
}
