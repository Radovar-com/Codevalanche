//! Save layouts atomically. Journal only creations that span multiple independent pages.
use super::*;

pub(crate) const JOURNAL: &str = "boards.pending.json";
pub(super) const MAX_BATCH: usize = 8 * 1024 * 1024;

fn path(board: Uuid) -> String {
    format!("boards/{board}.json")
}

fn read(root: &Path, name: &str) -> ProjectsResult<Option<Value>> {
    match fs::read_json(&fs::checked_path(root, name, false)?) {
        Ok(value) if value.is_null() => Ok(None),
        Ok(value) => Ok(Some(value)),
        Err(e) if e.status == 404 => Ok(None),
        Err(e) => Err(e),
    }
}

pub(super) fn ids(root: &Path) -> ProjectsResult<Vec<Uuid>> {
    let dir = fs::checked_path(root, "boards", false)?;
    if !dir.try_exists()? {
        return Ok(vec![]);
    }
    fs::assert_physical_directory(&dir)?;
    let mut ids = Vec::new();
    for entry in std::fs::read_dir(dir)? {
        let name = entry?.file_name();
        if let Some(raw) = name.to_str().and_then(|s| s.strip_suffix(".json")) {
            if let Ok(board) = id(raw) {
                ids.push(board)
            }
        }
    }
    ids.sort_unstable();
    Ok(ids)
}

pub(super) fn get(root: &Path, project: &str, board: Uuid) -> ProjectsResult<History> {
    let history: History = serde_json::from_value(read(root, &path(board))?.ok_or_else(missing)?)?;
    if history.project != project
        || history.versions.len() > MAX_VERSIONS
        || history.latest()?.board_id != board.to_string()
    {
        return Err(store::corrupt());
    }
    history.latest()?.validate()?;
    Ok(history)
}

/// What tells a damaged board from one removed while the list was being read.
pub(super) fn on_disk(root: &Path, board: Uuid) -> bool {
    fs::checked_path(root, &path(board), false).map_or(true, |file| file.try_exists().unwrap_or(true))
}

/// The name a board that cannot be opened still carries, if its file is JSON at all.
pub(super) fn last_title(root: &Path, board: Uuid) -> Option<String> {
    let history = read(root, &path(board)).ok()??;
    let title = history["versions"].as_array()?.last()?["board"]["title"].as_str()?;
    label(title, 160).then(|| title.to_owned())
}

pub(super) fn open(
    root: &Path,
    project: &str,
    req: &Request,
    fresh: bool,
) -> ProjectsResult<History> {
    match get(root, project, req.id) {
        Ok(h) => Ok(h),
        Err(e) if fresh && e.status == 404 => {
            if ids(root)?.len() >= MAX_BOARDS {
                return Err(invalid_issue("project_board_limit", "This project has reached its board limit."));
            }
            Ok(History {
                project: project.into(),
                versions: Vec::new(),
            })
        }
        Err(e) => Err(e),
    }
}

pub(super) fn checked(
    title: &str,
    html: &str,
    check: impl FnOnce(&str) -> ProjectsResult<Value>,
) -> ProjectsResult<Value> {
    if !label(title, 160) || html.trim().is_empty() || html.len() > MAX_BYTES || html.contains('\0')
    {
        return Err(invalid_issue(
            "board_page",
            "Choose a title and a nonempty UTF-8 HTML document of up to 2 MiB.",
        ));
    }
    let checks = check(html)?;
    if checks["bytes"].as_u64() != Some(html.len() as u64) || checks["emptyBody"] == true {
        return Err(invalid_issue("page_check_mismatch", "Check the content of each board page."));
    }
    Ok(checks)
}

pub(super) fn new_page(
    ctx: &ProjectsContext,
    project: &str,
    title: &str,
    html: String,
    checks: Option<Value>,
    author: &Author,
    run: Option<&str>,
) -> ProjectsResult<Pending> {
    let now = ctx.timestamp()?;
    let page_id = Uuid::new_v4();
    let mut page = Page {
        page_id,
        kind: store::HTML_KIND.into(),
        project_id: project.into(),
        title: title.into(),
        created_at: now.clone(),
        created_by: author.clone(),
        created_by_run_id: run.map(str::to_owned),
        source: json!({"kind":"published"}),
        latest_version: 0,
        versions: Vec::new(),
    };
    let by = match run {
        Some(_) => {
            json!({"kind":"agent","agent":author.agent,"conversationId":author.conversation_id})
        }
        None => json!({"kind":"person"}),
    };
    page.append_version(title, now, None, by, &html, checks)?;
    Ok(Pending {
        page,
        html,
        run_key: seed_key(page_id),
        run: store::Run::new(),
        retired: None,
    })
}

fn seed_key(id: Uuid) -> String {
    tree::hash(format!("board-seed/{id}").as_bytes())
}

#[derive(Serialize, Deserialize)]
struct Batch {
    history: History,
    pages: Vec<Pending>,
}

pub(super) fn commit(
    writer: &Writer,
    req: Request,
    mut history: History,
    mut board: Board,
    pages: Vec<Pending>,
    person: bool,
) -> ProjectsResult<Board> {
    board.validate()?;
    if board.board_id != req.id.to_string() {
        return Err(store::corrupt());
    }
    if !pages.is_empty()
        && (store::page_ids(&writer.root)?.len() + pages.len() > MAX_PAGES
            || pages.iter().map(|p| p.html.len()).sum::<usize>() > MAX_BATCH)
    {
        return Err(invalid_issue(
            "board_batch",
            "A board batch allows 8 MiB total and must fit the project's page limit.",
        ));
    }
    for f in &board.frames {
        let page = id(&f.page_id)?;
        if !pages.iter().any(|seed| seed.page.page_id == page) {
            store::page(&writer.root, &history.project, page)?;
        }
    }
    board.version = board.version.checked_add(1).ok_or_else(store::corrupt)?;
    history.versions.push(Snapshot {
        board: board.clone(),
        identity: req.identity,
        digest: req.digest,
        person,
    });
    if history.versions.len() > MAX_VERSIONS {
        history.versions.remove(1);
    }
    writer.lease.check()?;
    if pages.is_empty() {
        // Most gestures only write one index. No HTML or page receipt changes.
        store::save(&writer.root, &path(req.id), &history)?;
    } else {
        let batch = Batch { history, pages };
        store::save(&writer.root, JOURNAL, &batch)?;
        finish(&writer.root, &batch.history.project, &batch)?;
    }
    Ok(board)
}

/// One that cannot be read is still there to be dealt with.
pub(crate) fn pending(root: &Path) -> bool {
    read(root, JOURNAL).map_or(true, |data| data.is_some())
}

pub(crate) fn repair(root: &Path, project: &str) -> ProjectsResult<()> {
    if let Some(data) = read(root, JOURNAL)? {
        for seed in data["pages"].as_array().into_iter().flatten() {
            store::require_known(&seed["page"])?;
        }
        let batch: Batch = serde_json::from_value(data)?;
        finish(root, project, &batch)?;
    }
    Ok(())
}

fn finish(root: &Path, project: &str, batch: &Batch) -> ProjectsResult<()> {
    let next = batch.history.latest()?;
    next.validate()?;
    let board_id = id(&next.board_id)?;
    if batch.history.project != project || batch.pages.is_empty() || batch.pages.len() > MAX_FRAMES
    {
        return Err(store::corrupt());
    }
    match get(root, project, board_id) {
        Ok(old) if old.latest()?.version == next.version && old.latest()? == next => {
            return store::save(root, JOURNAL, &Value::Null)
        }
        Ok(old) if old.latest()?.version.checked_add(1) == Some(next.version) => (),
        Err(e) if e.status == 404 && next.version == 1 => (),
        // A file that cannot be read now, or a newer app's, says nothing against the journal.
        Err(e) if e.status != 404 => return Err(e),
        _ => return Err(store::corrupt()),
    }
    for seed in &batch.pages {
        let page = seed.page.page_id;
        if seed.page.project_id != project
            || seed.page.latest_version != 1
            || seed.page.versions.len() != 1
            || seed.run_key != seed_key(page)
            || !seed.run.is_empty()
            || seed.retired.is_some()
            || !next.frames.iter().any(|f| f.page_id == page.to_string())
        {
            return Err(store::corrupt());
        }
        match store::page(root, project, page) {
            Ok(existing)
                if existing.latest_version == 1
                    && existing.latest()?.sha256 == seed.page.latest()?.sha256 =>
            {
                ()
            }
            Err(e) if e.status == 404 => store::commit(root, project, seed)?,
            Err(e) => return Err(e),
            _ => return Err(store::corrupt()),
        }
    }
    store::save(root, &path(board_id), &batch.history)?;
    store::save(root, JOURNAL, &Value::Null)
}
