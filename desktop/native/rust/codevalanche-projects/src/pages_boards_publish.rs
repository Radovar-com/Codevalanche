//! Agent tools append new independent pages; existing positions belong to the person.
use super::*;
use std::{
    collections::{BTreeMap, VecDeque},
    sync::Mutex,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Publish {
    title: String,
    frames: Vec<NewFrame>,
    board_id: Option<String>,
    base_version: Option<u64>,
    #[serde(default)]
    notes: Vec<Note>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewFrame {
    name: String,
    path: String,
    width: Option<u32>,
    height: Option<u32>,
}

fn receipt(board: &Board) -> Value {
    json!({"board_id":board.board_id,"version":board.version,"link":board.link,
        "page_ids":board.frames.iter().map(|f|&f.page_id).collect::<Vec<_>>()})
}

pub fn publish_board(
    ctx: &ProjectsContext,
    project: &str,
    conversation: &str,
    agent: &str,
    run: &str,
    call: &str,
    cwd: &Path,
    args: &Value,
    check: impl Fn(&str) -> ProjectsResult<Value>,
) -> ProjectsResult<Value> {
    let input: Publish =
        serde_json::from_value(args.clone()).map_err(|_| invalid("Check the board arguments."))?;
    let fresh = input.board_id.is_none();
    let raw = input.board_id.as_deref().unwrap_or("");
    if [conversation, agent, run, call]
        .iter()
        .any(|s| s.trim().is_empty())
        || !label(&input.title, 160)
        || input.frames.is_empty()
        || input.frames.len() > MAX_FRAMES
        || input.notes.len() > MAX_NOTES
        || fresh != input.base_version.is_none()
        || (!fresh && (raw.is_empty() || input.base_version == Some(0)))
    {
        return Err(invalid("Provide a title and new frames. For additions include board_id and its current base_version."));
    }
    let req = Request::new(
        project,
        raw,
        json!(["agent", conversation, agent, run, call]),
        args,
    )?;
    let base = input.base_version.unwrap_or(0);
    {
        let w = writer(ctx, project)?;
        let history = index::open(&w.root, project, &req, fresh)?;
        if let Some(board) = history.replay(&req)? {
            return Ok(receipt(&board));
        }
        history.base(base)?;
    }
    // Read each source once from the authenticated working copy. A failed
    // check must leave no partial pages and must not hold the project lock.
    let author = Author {
        conversation_id: Some(conversation.into()),
        agent: agent.into(),
    };
    let mut seeds = Vec::new();
    let mut paths = BTreeSet::new();
    let mut bytes = 0;
    for frame in &input.frames {
        if !label(&frame.name, 160)
            || !paths.insert(frame.path.clone())
            || [frame.width, frame.height]
                .into_iter()
                .flatten()
                .any(|n| !(32..=16384).contains(&n))
        {
            return Err(invalid(
                "Choose an independent HTML file, name and dimensions for each frame.",
            ));
        }
        let html = super::super::read_working_html(ctx, project, cwd, &frame.path)?;
        bytes += html.len();
        if bytes > index::MAX_BATCH {
            return Err(invalid("The board files together exceed 8 MiB."));
        }
        let checks = index::checked(&frame.name, &html, &check)?;
        seeds.push(index::new_page(
            ctx,
            project,
            &frame.name,
            html,
            Some(checks),
            &author,
            Some(run),
        )?);
    }
    let w = writer(ctx, project)?;
    let history = index::open(&w.root, project, &req, fresh)?;
    if let Some(board) = history.replay(&req)? {
        return Ok(receipt(&board));
    }
    history.base(base)?;
    let prior = history.versions.last().map(|v| &v.board);
    let mut board = match prior {
        Some(old) => old.project(&w.root, project)?,
        None => Board {
            board_id: req.id.to_string(),
            version: 0,
            title: input.title,
            frames: vec![],
            notes: vec![],
            chosen: None,
            created_by: None,
            created_by_run_id: None,
            link: String::new(),
        },
    };
    let mut x = board
        .frames
        .iter()
        .map(|f| f.x + f.width + 64.0)
        .fold(0.0_f64, f64::max);
    for (frame, seed) in input.frames.into_iter().zip(&seeds) {
        let width = f64::from(frame.width.unwrap_or(1280));
        board.frames.push(Frame {
            page_id: seed.page.page_id.to_string(),
            name: frame.name,
            width,
            height: f64::from(frame.height.unwrap_or(900)),
            x,
            ..Frame::default()
        });
        x += width + 64.0;
    }
    board.notes.extend(input.notes);
    board.set_host_fields(prior, &author, Some(run));
    let next = index::commit(&w, req, history, board, seeds, false)?;
    w.lease.finish()?;
    Ok(receipt(&next))
}

// Small, process-local read cursors contain only opaque board/page identifiers
// and version numbers. A new process falls back to the last agent publication.
struct Cursor {
    key: String,
    version: u64,
    pages: BTreeMap<String, u64>,
}
static READS: Mutex<VecDeque<Cursor>> = Mutex::new(VecDeque::new());

pub fn read_board(
    ctx: &ProjectsContext,
    project: &str,
    board_id: &str,
    conversation: &str,
    agent: &str,
) -> ProjectsResult<Value> {
    let root = open_store(ctx, project)?.ok_or_else(missing)?;
    let history = index::get(&root, project, id(board_id)?)?;
    let board = history.latest()?.project(&root, project)?;
    let key = tree::hash(&serde_json::to_vec(&(
        &ctx.owner_id,
        &ctx.tenant_id,
        project,
        board_id,
        conversation,
        agent,
    ))?);
    let prior = {
        let mut reads = READS.lock().unwrap_or_else(|e| e.into_inner());
        let prior = reads
            .iter()
            .position(|v| v.key == key)
            .and_then(|i| reads.remove(i));
        if reads.len() >= 256 {
            reads.pop_front();
        }
        reads.push_back(Cursor {
            key,
            version: board.version,
            pages: board
                .frames
                .iter()
                .map(|f| (f.page_id.clone(), f.version))
                .collect(),
        });
        prior
    };
    let since = prior.as_ref().map(|c| c.version).unwrap_or_else(|| {
        history
            .versions
            .iter()
            .rev()
            .find(|v| !v.person)
            .map_or(0, |v| v.board.version)
    });
    let mut changes = Vec::new();
    for pair in history.versions.windows(2).rev() {
        let (before, current) = (&pair[0].board, &pair[1]);
        if current.board.version <= since {
            break;
        }
        if !current.person {
            continue;
        }
        let b = &current.board;
        let touched: Vec<_> = b
            .frames
            .iter()
            .filter(|f| !before.frames.contains(f))
            .map(|f| &f.page_id)
            .collect();
        let removed: Vec<_> = before
            .frames
            .iter()
            .filter(|f| !b.frames.iter().any(|n| n.page_id == f.page_id))
            .map(|f| &f.page_id)
            .collect();
        changes.push(json!({"version":b.version,"changed_frames":touched,"removed_frames":removed,
            "notes_changed":before.notes!=b.notes,"choice_changed":before.chosen!=b.chosen,"title_changed":before.title!=b.title}));
        if changes.len() >= 12 {
            break;
        }
    }
    for f in &board.frames {
        let last = prior
            .as_ref()
            .and_then(|c| c.pages.get(&f.page_id))
            .copied()
            .unwrap_or(1);
        if f.version > last && !f.agent_changed {
            changes.push(json!({"page_id":f.page_id,"page_version":f.version}));
        }
    }
    Ok(
        json!({"board_id":board.board_id,"version":board.version,"base_version":board.version,
        "title":board.title,"frames":board.frames,"notes":board.notes,"chosen":board.chosen,"manual_changes":changes}),
    )
}
