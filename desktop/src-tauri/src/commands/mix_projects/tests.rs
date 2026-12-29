use super::*;
use std::fs;

const SCOPE: &str = r#"["org","user","workspace","Z:\\synthetic","one"]"#;
const OTHER: &str = r#"["org","user","workspace","Z:\\synthetic","two"]"#;
fn run(root: &Path, mut request: Value) -> Result<Value> {
    request["scope"] = json!(SCOPE);
    execute(root, request)
}
fn edit(marker: u64) -> Value {
    let graph = json!({"version":1,"sourceDurationMs":8100,"revision":0,"past":[],"future":[],"pastLabels":[],"futureLabels":[],
                     "present":{"segments":[{"id":"s0","startMs":0,"endMs":8100}],"variants":[{"platform":"youtube","mode":"fit","position":0.5}]}});
    json!({"history":graph.to_string(),"marker":marker,"activePlatform":"youtube"})
}
fn data(n: usize) -> Vec<u8> {
    let mut b = vec![5; n];
    b[..12].copy_from_slice(b"\0\0\0\x18ftypisom");
    b
}
fn begin(root: &Path, n: usize) -> Value {
    run(root,json!({"op":"begin","name":"Proiect","fileName":"demo.mp4","lastModified":8,"durationMs":8100,"size":n})).unwrap()
}
fn append(root: &Path, b: &Value, offset: usize, data: &[u8]) -> Result<Value> {
    run(
        root,
        json!({"op":"append","token":b["token"],"offset":offset,"data":STANDARD.encode(data)}),
    )
}
fn save(root: &Path, bytes: &[u8]) -> Value {
    let b = begin(root, bytes.len());
    for (i, piece) in bytes.chunks(CHUNK).enumerate() {
        assert_eq!(
            append(root, &b, i * CHUNK, piece).unwrap(),
            json!(i * CHUNK + piece.len())
        );
    }
    run(
        root,
        json!({"op":"commit","token":b["token"],"edit":edit(90)}),
    )
    .unwrap()
}
fn folder(root: &Path, item: &Value) -> PathBuf {
    root.join("mix-projects-v2")
        .join(scope_key(SCOPE).unwrap())
        .join(item["id"].as_str().unwrap())
}

#[test]
fn every_format_of_the_editor_can_be_saved() {
    let temp = tempfile::tempdir().unwrap();
    for platform in ["tiktok", "reels", "shorts", "youtube"] {
        let bytes = data(43);
        let b = begin(temp.path(), bytes.len());
        append(temp.path(), &b, 0, &bytes).unwrap();
        let edit: Value =
            serde_json::from_str(&edit(0).to_string().replace("youtube", platform)).unwrap();
        let row = run(
            temp.path(),
            json!({"op":"commit","token":b["token"],"edit":edit}),
        );
        assert!(row.is_ok(), "{platform}");
    }
}

#[test]
fn explicit_save_round_trip_chunks_and_revision_conflicts() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    assert_eq!(run(root, json!({"op":"list"})).unwrap(), json!([]));
    assert_eq!(fs::read_dir(root).unwrap().count(), 0);
    let bytes = data(CHUNK + 43);
    let row = save(root, &bytes);
    assert_eq!(row["revision"], 1);
    let path = folder(root, &row);
    let source = path.join("source.mp4");
    let record = path.join("project.json");
    assert_eq!(fs::read(&source).unwrap(), bytes);
    let before = fs::metadata(&source).unwrap().modified().unwrap();
    assert!(!fs::read_to_string(&record).unwrap().contains("synthetic"));
    let id = &row["id"];
    let result = run(root, json!({"op":"get","id":id})).unwrap();
    assert_eq!(result["edit"], edit(90));
    let token = &result["token"];
    let mut copy = Vec::new();
    for offset in [0, CHUNK] {
        let part = run(root, json!({"op":"read","token":token,"offset":offset})).unwrap();
        copy.extend(STANDARD.decode(part.as_str().unwrap()).unwrap());
    }
    assert_eq!(copy, bytes);
    assert_eq!(
        run(root, json!({"op":"read","token":token,"offset":0})),
        Err(CONFLICT)
    );
    let update = run(
        root,
        json!({"op":"update","id":id,"revision":1,"edit":edit(700)}),
    )
    .unwrap();
    assert_eq!(update["revision"], 2);
    let next = run(
        root,
        json!({"op":"rename","id":id,"revision":2,"name":"Știri"}),
    )
    .unwrap();
    assert_eq!(next["revision"], 3);
    assert_eq!(next["name"], "Știri");
    assert_eq!(fs::metadata(&source).unwrap().modified().unwrap(), before);
    assert_eq!(fs::read(&source).unwrap(), bytes);
    let exact = fs::read(&record).unwrap();
    assert_eq!(
        run(
            root,
            json!({"op":"update","id":id,"revision":2,"edit":edit(9)})
        ),
        Err(CONFLICT)
    );
    assert_eq!(
        run(root, json!({"op":"delete","id":id,"revision":2})),
        Err(CONFLICT)
    );
    assert_eq!(
        run(
            root,
            json!({"op":"update","id":id,"revision":3,"edit":edit(8100)})
        ),
        Err(INVALID)
    );
    assert_eq!(fs::read(&record).unwrap(), exact);
    assert_eq!(run(root, json!({"op":"list"})).unwrap(), json!([next]));
    run(root, json!({"op":"delete","id":id,"revision":3})).unwrap();
    assert!(!record.exists() && !source.exists());
    assert_eq!(
        run(
            root,
            json!({"op":"rename","id":id,"revision":3,"name":"late"})
        ),
        Err(CONFLICT)
    );
}

#[test]
fn rejects_unscoped_or_misdirected_requests() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    for scope in [
        "",
        "[]",
        r#"["org",null,"p","w","thread"]"#,
        r#"["org","","p","w","thread"]"#,
    ] {
        assert!(execute(root, json!({"op":"list","scope":scope})).is_err())
    }
    assert!(run(root, json!({"op":"list","path":"../other"})).is_err());
    assert_eq!(run(root, json!({"op":"get","id":"../x"})), Err(INVALID));
    assert_eq!(
        run(
            root,
            json!({"op":"begin","name":"x","fileName":"../a.mp4","size":1000,"lastModified":0,"durationMs":60})
        ),
        Err(SOURCE)
    );
    let row = save(root, &data(2048));
    let user = SCOPE.replace("user", "other");
    let workspace = SCOPE.replace("workspace", "another");
    for scope in [OTHER, &user, &workspace] {
        assert_eq!(
            execute(root, json!({"op":"list","scope":scope})).unwrap(),
            json!([])
        );
        assert_eq!(
            execute(root, json!({"op":"get","id":row["id"],"scope":scope})),
            Err(CONFLICT)
        );
        assert!(execute(
            root,
            json!({"op":"delete","revision":1,"id":row["id"],"scope":scope})
        )
        .is_err());
    }
    assert_eq!(run(root, json!({"op":"list"})).unwrap(), json!([row]));
}

#[test]
fn invalid_streams_are_invisible_and_abort_is_safe() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let b = begin(root, 200);
    let token = &b["token"];
    assert_eq!(append(root, &b, 0, &data(201)), Err(INVALID));
    assert_eq!(append(root, &b, 1, &data(199)), Err(INVALID));
    assert_eq!(append(root, &b, 0, &[0; 200]), Err(SOURCE));
    assert_eq!(
        execute(
            root,
            json!({"scope":OTHER,"op":"append","token":token,"offset":0,"data":STANDARD.encode(data(200))})
        ),
        Err(CONFLICT)
    );
    append(root, &b, 0, &data(200)).unwrap();
    assert_eq!(run(root, json!({"op":"list"})).unwrap(), json!([]));
    for _ in 0..2 {
        run(root, json!({"op":"abort","token":token})).unwrap();
    }
    assert!(!folder(root, &b).join("source.mp4").exists());
    let partial = begin(root, CHUNK + 7);
    append(root, &partial, 0, &data(CHUNK)).unwrap();
    assert_eq!(
        run(
            root,
            json!({"op":"commit","token":partial["token"],"edit":edit(100)})
        ),
        Err(SOURCE)
    );
    assert_eq!(run(root, json!({"op":"list"})).unwrap(), json!([]));
}

#[test]
fn detects_replaced_or_hardlinked_file_and_preserves_unrelated_data() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let row = save(root, &data(320));
    let folder = folder(root, &row);
    let source = folder.join("source.mp4");
    let mut damaged = data(320);
    damaged[200] = 9;
    fs::write(&source, &damaged).unwrap();
    let result = run(root, json!({"op":"get","id":row["id"]})).unwrap();
    assert_eq!(
        run(
            root,
            json!({"op":"read","token":result["token"],"offset":0})
        ),
        Err(CORRUPT)
    );
    fs::hard_link(&source, root.join("other.mp4")).unwrap();
    assert!(run(root, json!({"op":"get","id":row["id"]})).is_err());
    assert!(run(root, json!({"op":"delete","id":row["id"],"revision":1})).is_err());
    assert_eq!(fs::read(root.join("other.mp4")).unwrap(), damaged);
}
