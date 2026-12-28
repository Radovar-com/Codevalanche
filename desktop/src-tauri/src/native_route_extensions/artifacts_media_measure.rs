//! Same synthetic registry and real GET handler in both arms. One thread
//! measures the engine, without WebView, transport or scheduling noise.
use super::*;
use std::time::Instant;

const PROJECTS: usize = 170;
const MESSAGES: usize = 32;

fn round(
    handler: &Artifacts, ids: &[String], mode: &str, previous: &[String], expected: (usize, usize),
) -> Vec<String> {
    let split = mode == "split";
    let mut next = Vec::new();
    let mut first = 0;
    let mut four = 0;
    let mut unchanged = 0;
    media::take_reads();
    let start = Instant::now();
    for (i, id) in ids.iter().enumerate() {
        let pages = read(handler, id, if split { "includePages=only" } else { "includePages=1" });
        assert_eq!(pages["pages"][0]["title"], "Project results");
        if i == 0 { first = start.elapsed().as_micros(); }
        if i == 3 { four = start.elapsed().as_micros(); }
        if split {
            assert_eq!(pages["documents"], json!([]));
        } else {
            assert_eq!(pages["documents"][0]["path"], "map.pdf");
            assert_eq!(pages["documents"][0]["missing"], false);
        }
    }
    let all_pages = start.elapsed().as_micros();
    if split {
        assert_eq!(media::take_reads(), (0, 0), "page pass touched history");
        for (i, id) in ids.iter().enumerate() {
            let query = previous.get(i).map(String::as_str).unwrap_or("recordedMedia=1");
            let files = read(handler, id, query);
            let condition = conditional(&files);
            if files["unchanged"] == true {
                assert_eq!(&condition, &previous[i]);
                assert!(files.get("documents").is_none());
                unchanged += 1;
            } else {
                assert_eq!(files["documents"][0]["path"], "map.pdf");
                assert_eq!(files["documents"][0]["missing"], false);
            }
            next.push(condition);
        }
    }
    let total = start.elapsed().as_micros();
    let actual = media::take_reads();
    println!("PAGES16 mode={mode} projects={PROJECTS} first_us={first} first_four_us={four} all_pages_us={all_pages} total_us={total} records={} messages={} unchanged={unchanged}", actual.0, actual.1);
    assert_eq!(actual, expected);
    if split {
        assert_eq!(unchanged, PROJECTS - expected.0);
    }
    next
}

#[test]
fn pages_board_170_projects_and_5440_messages() {
    let f = fixture();
    let ctx = host(&f);
    let mut ids = Vec::new();
    let mut chats = Vec::new();
    for i in 0..PROJECTS {
        let (id, root) = if i == 0 {
            (f.workspace.clone(), f.root.clone())
        } else {
            let root = ctx.home_dir.join(format!("site-{i}"));
            std::fs::create_dir_all(&root).unwrap();
            let reply = registry::handle(&ctx, "POST", None, &BTreeMap::new(),
                &json!({"name":format!("Site {i}"), "rootDir":root})).unwrap();
            (reply["workspace"]["id"].as_str().unwrap().to_owned(), dunce::canonicalize(root).unwrap())
        };
        publish(&ctx, &id, &root);
        let chat = write_messages(&ctx, &id, None, 0, MESSAGES);
        std::fs::write(root.join("map.pdf"), b"synthetic pdf").unwrap();
        left(&ctx, &id, &root, &chat, 100, "created");
        ids.push(id);
        chats.push(chat);
    }
    assert_eq!(ids.iter().collect::<std::collections::BTreeSet<_>>().len(), PROJECTS);
    let handler = Artifacts::new(f.base.clone());
    let full = (PROJECTS, PROJECTS * MESSAGES);
    println!("PAGES16 initial");
    round(&handler, &ids, "combined", &[], full);
    let mut tokens = round(&handler, &ids, "split", &[], full);
    // Reverse the order on the second refresh to expose warm-cache bias.
    println!("PAGES16 unchanged-1");
    round(&handler, &ids, "combined", &[], full);
    tokens = round(&handler, &ids, "split", &tokens, (0, 0));
    println!("PAGES16 unchanged-2");
    tokens = round(&handler, &ids, "split", &tokens, (0, 0));
    round(&handler, &ids, "combined", &[], full);
    println!("PAGES16 one-new-message");
    write_messages(&ctx, &ids[80], Some(&chats[80]), MESSAGES, 1);
    let after = round(&handler, &ids, "split", &tokens, (1, MESSAGES + 1));
    let changed = after.iter().enumerate().filter(|(i, value)| *value != &tokens[*i]).map(|(i, _)| i).collect::<Vec<_>>();
    assert_eq!(changed, [80]);
}
