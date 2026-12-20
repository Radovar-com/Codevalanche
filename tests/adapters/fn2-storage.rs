use codevalanche_ai_connections::storage;
use serde_json::json;

#[test]
fn absent_and_malformed_documents_remain_different() {
    let root=tempfile::tempdir().unwrap();
    let path=root.path().join("store.json");
    assert_eq!(storage::read_json(&path).unwrap(),None);
    std::fs::write(&path,b"{broken").unwrap();
    assert!(storage::read_json(&path).is_err());
    assert_eq!(std::fs::read(&path).unwrap(),b"{broken");
}

#[test]
fn atomic_publication_preserves_json_values_and_replaces_only_the_target() {
    let root=tempfile::tempdir().unwrap();
    let path=root.path().join("private").join("store.json");
    storage::write_json_atomic(&path,&json!({"future":{"nested":[1,"ă",true]}})).unwrap();
    assert_eq!(storage::read_json(&path).unwrap(),Some(json!({"future":{"nested":[1,"ă",true]}})));
    storage::write_json_atomic(&path,&json!({"replacement":42})).unwrap();
    assert_eq!(storage::read_json(&path).unwrap(),Some(json!({"replacement":42})));
    assert_eq!(std::fs::read_dir(path.parent().unwrap()).unwrap().count(),1);
}

#[test]
fn a_hardlinked_document_cannot_redirect_a_mutation() {
    let root=tempfile::tempdir().unwrap();
    let original=root.path().join("original.json");
    let target=root.path().join("alias.json");
    std::fs::write(&original,b"{\"keep\":true}").unwrap();
    std::fs::hard_link(&original,&target).unwrap();
    assert!(storage::write_json_atomic(&target,&json!({"bad":true})).is_err());
    assert_eq!(std::fs::read(&original).unwrap(),b"{\"keep\":true}");
}
#[test]
fn existing_documents_are_not_rejected_by_an_added_generic_size_ceiling(){let root=tempfile::tempdir().unwrap();let path=root.path().join("large.json");let mut bytes=vec![b' ';33*1024*1024];bytes.extend(b"{\"keep\":true}");std::fs::write(&path,bytes).unwrap();assert_eq!(storage::read_json(&path).unwrap(),Some(json!({"keep":true})));}
