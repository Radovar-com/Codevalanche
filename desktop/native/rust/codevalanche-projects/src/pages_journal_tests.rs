//! A journal that cannot be finished neither hides the pages and boards nor is lost.
use super::*;

/// The journals kept aside, with what they hold.
fn aside(root: &Path) -> Vec<(String, String)> {
    let mut kept: Vec<_> = disk::read_dir(root).unwrap().map(|entry| entry.unwrap())
        .filter_map(|entry| Some((entry.file_name().into_string().ok()?.split_once(".corrupt-")?.0.to_owned(), entry.path())))
        .map(|(name, path)| (name, disk::read_to_string(path).unwrap()))
        .collect();
    kept.sort();
    kept
}

fn board_args(f: &Fixture) -> Value {
    disk::write(f.run_root.join("next.html"), "<p>Two</p>").unwrap();
    json!({"title":"Checkout","frames":[{"name":"A","path":"report.html"},{"name":"B","path":"next.html"}]})
}

fn board(f: &Fixture, call: &str) -> ProjectsResult<Value> {
    publish_board(&f.ctx, &f.workspace, "chat", "codex", "run", call, &f.run_root, &board_args(f), |html| Ok(json!({"ok":true,"bytes":html.len()})))
}

#[test]
fn a_damaged_journal_hides_nothing_is_kept_aside_and_the_next_save_works() {
    // Cut short, emptied, no longer a journal, and readable but not finishable.
    for (at, content) in ["{\"history\":{", "", "7", "{}", "{\"page\":{},\"pages\":[]}"].into_iter().enumerate() {
        for name in ["publication.json", "boards.pending.json", "deletion.json"] {
            let f = Fixture::new();
            let made = board(&f, "board").unwrap();
            let root = f.root();
            disk::write(root.join(name), content).unwrap();
            assert_eq!(list(&f.ctx, &f.workspace).unwrap().len(), 2, "{name} {at}");
            assert_eq!(boards(&f.ctx, &f.workspace).unwrap()[0]["boardId"], made["board_id"], "{name} {at}");
            let receipt = f.publish("later", "one", &f.args()).unwrap();
            assert_eq!(aside(&root), [(name.to_owned(), content.to_owned())]);
            delete_page(&f.ctx, &f.workspace, receipt["page_id"].as_str().unwrap()).unwrap();
            assert_eq!(list(&f.ctx, &f.workspace).unwrap().len(), 2);
            assert_eq!(aside(&root).len(), 1, "set aside once");
        }
    }
}

#[test]
fn an_interrupted_board_is_still_finished_when_the_page_journal_beside_it_is_damaged() {
    let f = Fixture::new();
    store::STOP_AFTER_HTML.with(|fault| fault.set(true));
    assert_eq!(board(&f, "crash").unwrap_err().code, "interrupted");
    let root = f.root();
    disk::write(root.join("publication.json"), "{").unwrap();
    assert_eq!(boards(&f.ctx, &f.workspace).unwrap().len(), 1);
    assert_eq!(list(&f.ctx, &f.workspace).unwrap().len(), 2);
    assert_eq!(aside(&root), [("publication.json".to_owned(), "{".to_owned())]);
}

#[test]
fn a_newer_apps_journal_stays_in_place_and_hides_nothing() {
    let newer = json!({"page":{"kind":"later"},"pages":[{"page":{"kind":"later"}}]});
    for name in ["publication.json", "boards.pending.json"] {
        let f = Fixture::new();
        board(&f, "board").unwrap();
        let file = f.root().join(name);
        fs::write_json(&file, &newer).unwrap();
        assert_eq!(list(&f.ctx, &f.workspace).unwrap().len(), 2, "{name}");
        assert_eq!(boards(&f.ctx, &f.workspace).unwrap().len(), 1, "{name}");
        assert_eq!(f.publish("later", "one", &f.args()).unwrap_err().code, "page_kind_unsupported", "{name}");
        assert_eq!(fs::read_json(&file).unwrap(), newer);
        assert!(aside(&f.root()).is_empty());
    }
}

#[test]
fn a_deletion_that_cannot_be_finished_keeps_the_page_and_never_says_it_is_gone() {
    let f = Fixture::new();
    let good = f.publish("1", "call", &f.args()).unwrap();
    let bad = f.publish("2", "call", &f.args()).unwrap()["page_id"].as_str().unwrap().to_owned();
    let root = f.root();
    fs::write_json(&root.join("deletion.json"), &json!(bad)).unwrap();
    let manifest = root.join(&bad).join("pagina.json");
    disk::write(&manifest, "{").unwrap();
    assert!(delete_page(&f.ctx, &f.workspace, &bad).is_err());
    let rows = list(&f.ctx, &f.workspace).unwrap();
    assert_eq!((rows.len(), &rows[0]["pageId"], &rows[1]["damaged"]), (2, &good["page_id"], &json!(true)));
    assert_eq!(disk::read_to_string(&manifest).unwrap(), "{");
    assert_eq!(aside(&root).len(), 1);
}

#[test]
fn a_board_file_that_cannot_be_read_now_leaves_the_journal_for_another_try() {
    let f = Fixture::new();
    store::STOP_AFTER_HTML.with(|fault| fault.set(true));
    assert_eq!(board(&f, "crash").unwrap_err().code, "interrupted");
    let root = f.root();
    let journal = fs::read_json(&root.join("boards.pending.json")).unwrap();
    let id = journal["history"]["versions"][0]["board"]["boardId"].as_str().unwrap();
    // A folder in its place fails the read as a file held by another program does.
    let held = root.join("boards").join(format!("{id}.json"));
    disk::create_dir_all(&held).unwrap();
    list(&f.ctx, &f.workspace).unwrap();
    assert!(aside(&root).is_empty());
    assert_eq!(fs::read_json(&root.join("boards.pending.json")).unwrap(), journal);
    disk::remove_dir(&held).unwrap();
    assert_eq!(boards(&f.ctx, &f.workspace).unwrap()[0]["boardId"], id);
    assert_eq!(list(&f.ctx, &f.workspace).unwrap().len(), 2);
}

#[test]
fn a_page_whose_interrupted_version_was_set_aside_can_be_published_again() {
    let f = Fixture::new();
    let id = f.publish("1", "call", &f.args()).unwrap()["page_id"].as_str().unwrap().to_owned();
    let mut update = f.args();
    update["page_id"] = json!(id);
    update["base_version"] = json!(1);
    disk::write(f.run_root.join("report.html"), "<p>Interrupted</p>").unwrap();
    store::STOP_AFTER_HTML.with(|fault| fault.set(true));
    assert_eq!(f.publish("2", "call", &update).unwrap_err().code, "interrupted");
    let root = f.root();
    disk::write(root.join("publication.json"), "{").unwrap();
    disk::write(f.run_root.join("report.html"), "<p>Next</p>").unwrap();
    assert_eq!(f.publish("3", "call", &update).unwrap()["version"], 2);
    assert_eq!(read(&f.ctx, &f.workspace, &id).unwrap(), "<p>Next</p>");
    assert_eq!(aside(&root).len(), 1);
}
