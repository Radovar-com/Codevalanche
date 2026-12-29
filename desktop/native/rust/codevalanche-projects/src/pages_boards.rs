//! Independent, versioned board layouts. Frame content always belongs to a normal page.
use super::{
    document, id, invalid, invalid_issue, missing, open_store, person, store, writer, Author, Page, Pending,
    Writer, MAX_BYTES, MAX_PAGES, MAX_VERSIONS, PERSON,
};
use crate::{files::tree, fs, ProjectsContext, ProjectsError, ProjectsResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeSet, path::Path};
use uuid::Uuid;

#[path = "pages_boards_store.rs"]
mod index;
#[path = "pages_boards_publish.rs"]
mod publish;
pub(super) use index::{pending, repair, JOURNAL};
pub use publish::{publish_board, read_board};

const MAX_FRAMES: usize = 50;
const MAX_NOTES: usize = 100;
const MAX_BOARDS: usize = 100;
const BOARD_FIELDS: &str = "Check the board notes and group names.";

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Frame {
    page_id: String,
    #[serde(default)]
    version: u64,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    name: String,
    locked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    previous_version: Option<u64>,
    #[serde(default)]
    agent_changed: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Note {
    id: String,
    x: f64,
    y: f64,
    text: String,
    kind: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BoardAuthor {
    agent: String,
    conversation_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Board {
    board_id: String,
    title: String,
    version: u64,
    frames: Vec<Frame>,
    notes: Vec<Note>,
    #[serde(default)]
    chosen: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    created_by_run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    created_by: Option<BoardAuthor>,
    #[serde(default)]
    link: String,
}

super::replies::record! { Frame {
    put page_id => "pageId",
    put version => "version",
    put x => "x",
    put y => "y",
    put width => "width",
    put height => "height",
    put name => "name",
    put locked => "locked",
    omit previous_version => "previousVersion",
    put agent_changed => "agentChanged",
} }

super::replies::record! { Note {
    put id => "id",
    put x => "x",
    put y => "y",
    put text => "text",
    put kind => "kind",
} }

super::replies::record! { BoardAuthor {
    put agent => "agent",
    put conversation_id => "conversationId",
} }

super::replies::record! { Board {
    put board_id => "boardId",
    put title => "title",
    put version => "version",
    put frames => "frames",
    put notes => "notes",
    put chosen => "chosen",
    omit created_by_run_id => "createdByRunId",
    omit created_by => "createdBy",
    put link => "link",
} }

pub(super) fn label(s: &str, len: usize) -> bool {
    !s.trim().is_empty() && s.chars().count() <= len && !s.chars().any(char::is_control)
}

impl Board {
    fn validate(&self) -> ProjectsResult<()> {
        id(&self.board_id)?;
        let point = |n: f64| n.abs() <= 1_000_000.0;
        let size = |n: f64| (32.0..=16384.0).contains(&n);
        if !label(&self.title, 160)
            || self.frames.len() > MAX_FRAMES
            || self.notes.len() > MAX_NOTES
        {
            return Err(invalid_issue("board_fields", "Check the board title, frames and notes."));
        }
        let mut pages = BTreeSet::new();
        for f in &self.frames {
            if !point(f.x)
                || !point(f.y)
                || !size(f.width)
                || !size(f.height)
                || !label(&f.name, 160)
                || !pages.insert(id(&f.page_id)?)
            {
                return Err(invalid_issue(
                    "board_frame",
                    "Choose independent pages, a name and a valid size for each frame.",
                ));
            }
        }
        if let Some(chosen) = &self.chosen {
            if !pages.contains(&id(chosen)?) {
                return Err(invalid_issue("board_frame", "Choose a frame on this board."));
            }
        }
        let mut notes = BTreeSet::new();
        for note in &self.notes {
            if !matches!(note.kind.as_str(), "note" | "heading")
                || !label(&note.id, 128)
                || !notes.insert(&note.id)
                || !point(note.x)
                || !point(note.y)
                || note.text.chars().count() > 2000
                || note.text.contains('\0')
            {
                return Err(invalid_issue("board_fields", BOARD_FIELDS));
            }
        }
        Ok(())
    }

    fn set_host_fields(&mut self, prior: Option<&Board>, author: &Author, run: Option<&str>) {
        self.created_by = prior.and_then(|b| b.created_by.clone()).or_else(|| {
            Some(BoardAuthor {
                agent: author.agent.clone(),
                conversation_id: author.conversation_id.clone(),
            })
        });
        self.created_by_run_id = match prior {
            Some(b) => b.created_by_run_id.clone(),
            None => run.map(String::from),
        };
        self.link = format!("codevalanche://board/{}", self.board_id);
        for f in &mut self.frames {
            f.version = 0;
            f.previous_version = None;
            f.agent_changed = false;
        }
    }

    fn project(&self, root: &Path, project: &str) -> ProjectsResult<Self> {
        let mut board = self.clone();
        let mut frames = Vec::new();
        for mut frame in board.frames {
            let page = match store::page(root, project, id(&frame.page_id)?) {
                Ok(page) => page,
                Err(e) if e.status == 404 => continue, // A deleted page must not prevent opening the remaining frames.
                Err(e) => return Err(e),
            };
            frame.version = page.latest_version;
            frame.previous_version = page.versions.iter().rev().nth(1).map(|v| v.version);
            frame.agent_changed =
                frame.previous_version.is_some() && page.latest()?.by["kind"] == "agent";
            frames.push(frame);
        }
        board.frames = frames;
        board.chosen = board
            .chosen
            .filter(|p| board.frames.iter().any(|f| f.page_id == *p));
        Ok(board)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    board: Board,
    identity: String,
    digest: String,
    person: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct History {
    project: String,
    versions: Vec<Snapshot>,
}

impl History {
    fn latest(&self) -> ProjectsResult<&Board> {
        Ok(&self.versions.last().ok_or_else(store::corrupt)?.board)
    }
    fn base(&self, version: u64) -> ProjectsResult<()> {
        let current = self.versions.last().map_or(0, |s| s.board.version);
        if current != version {
            return Err(ProjectsError::new(409,"board_version_conflict",format!("Read this board again with codevalanche_board_read and use base_version {current}.")));
        }
        Ok(())
    }
    fn replay(&self, request: &Request) -> ProjectsResult<Option<Board>> {
        if let Some(prior) = self
            .versions
            .iter()
            .find(|s| s.identity == request.identity)
        {
            if prior.digest != request.digest {
                return Err(invalid(
                    "The board request was already used for another change.",
                ));
            }
            return Ok(Some(prior.board.clone()));
        }
        Ok(None)
    }
}

// Deterministic identity for retried creates, independent from any page run receipt.
struct Request {
    id: Uuid,
    identity: String,
    digest: String,
}
impl Request {
    fn new(
        project: &str,
        board: &str,
        actor: Value,
        body: &impl Serialize,
    ) -> ProjectsResult<Self> {
        let identity = tree::hash(&serde_json::to_vec(&("board", project, actor))?);
        let id = if board.is_empty() {
            Uuid::parse_str(&identity[..32]).map_err(|_| store::corrupt())?
        } else {
            id(board)?
        };
        Ok(Self {
            id,
            identity,
            digest: tree::hash(&serde_json::to_vec(body)?),
        })
    }
}

pub fn boards(ctx: &ProjectsContext, project: &str) -> ProjectsResult<Vec<Value>> {
    let Some(root) = open_store(ctx, project)? else {
        return Ok(vec![]);
    };
    boards_at(&root, project)
}

pub(super) fn boards_at(root: &Path, project: &str) -> ProjectsResult<Vec<Value>> {
    let mut result = Vec::new();
    for board_id in index::ids(root)? {
        let read = index::get(root, project, board_id)
            .and_then(|history| history.latest()?.project(root, project));
        match read {
            Ok(board) => result.push(json!(board)),
            // One damaged board must not hide the others, nor vanish without a word. Its file stays as it is.
            Err(_) if index::on_disk(root, board_id) => result.push(
                json!({"boardId":board_id,"title":index::last_title(root, board_id),"damaged":true}),
            ),
            Err(_) => (),
        }
    }
    Ok(result)
}

pub fn board_detail(ctx: &ProjectsContext, project: &str, board_id: &str) -> ProjectsResult<Value> {
    let root = open_store(ctx, project)?.ok_or_else(missing)?;
    let history = index::get(&root, project, id(board_id)?)?;
    let board = history.latest()?.project(&root, project)?;
    let versions: Vec<_> = history.versions.iter().map(|s| s.board.version).collect();
    Ok(super::replies::BoardDetail {
        ok: super::replies::Yes, workspace_id: project.into(), board, versions,
    }.body())
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NewPage {
    title: String,
    source: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Save {
    action: String,
    expected_workspace_id: String,
    request_id: String,
    board: Board,
    duplicate_page_id: Option<String>,
    create_page: Option<NewPage>,
    restore_version: Option<u64>,
}

pub fn save_board(
    ctx: &ProjectsContext,
    project: &str,
    body: &[u8],
    check: impl FnOnce(&str) -> ProjectsResult<Value>,
) -> ProjectsResult<Value> {
    let args: Save =
        serde_json::from_slice(body).map_err(|_| invalid_issue("board_fields", "Check the board fields."))?;
    if args.action != "saveBoard"
        || args.expected_workspace_id != project
        || !label(&args.request_id, 128)
        || (args.create_page.is_some() as u8
            + args.duplicate_page_id.is_some() as u8
            + args.restore_version.is_some() as u8)
            > 1
    {
        return Err(invalid("Check the board request."));
    }
    if serde_json::to_vec(&args.board)?.len() > 65536 {
        return Err(invalid_issue("board_too_large", BOARD_FIELDS));
    }
    let req = Request::new(
        project,
        &args.board.board_id,
        json!(["person", args.request_id]),
        &args,
    )?;
    let fresh = args.board.board_id.is_empty();
    let mut board = args.board;
    let author = Author {
        conversation_id: None,
        agent: PERSON.into(),
    };
    let mut new_pages = vec![];
    if let Some(new) = args.create_page {
        let checks = index::checked(&new.title, &new.source, check)?;
        new_pages.push(index::new_page(
            ctx,
            project,
            &new.title,
            new.source,
            Some(checks),
            &author,
            None,
        )?);
    }
    let writer = writer(ctx, project)?;
    let history = index::open(&writer.root, project, &req, fresh)?;
    let answer = |board: &Board| -> ProjectsResult<Value> {
        Ok(super::replies::BoardSaved {
            ok: super::replies::Yes, workspace_id: project.into(),
            board: board.project(&writer.root, project)?,
        }.body())
    };
    if let Some(prior) = history.replay(&req)? {
        return answer(&prior);
    }
    history.base(board.version)?;
    if let Some(version) = args.restore_version {
        let base = board.version;
        board = history
            .versions
            .iter()
            .find(|s| s.board.version == version)
            .ok_or_else(missing)?
            .board
            .project(&writer.root, project)?;
        board.version = base;
    }
    if let Some(raw) = args.duplicate_page_id {
        let page = store::page(&writer.root, project, id(&raw)?)?;
        let latest = page.latest()?;
        if person::has_draft(&writer.root, page.page_id, latest.version)? {
            return Err(ProjectsError::new(
                409,
                "page_draft_active",
                "Save this frame before duplicating it.",
            ));
        }
        let html = document(
            &writer.root,
            &store::version_path(page.page_id, latest.version),
        )?;
        if tree::hash(html.as_bytes()) != latest.sha256 || html.len() != latest.bytes {
            return Err(store::corrupt());
        }
        new_pages.push(index::new_page(
            ctx,
            project,
            &page.title,
            html,
            latest.checks.clone(),
            &author,
            None,
        )?);
    }
    if let Some(page) = new_pages.first() {
        let placeholder = board
            .frames
            .iter_mut()
            .find(|f| f.page_id.is_empty())
            .ok_or_else(|| invalid_issue("board_frame", "Choose a position for the new frame."))?;
        placeholder.page_id = page.page.page_id.to_string();
    }
    board.board_id = req.id.to_string();
    board.set_host_fields(history.versions.last().map(|v| &v.board), &author, None);
    let next = index::commit(&writer, req, history, board, new_pages, true)?;
    let result = answer(&next)?;
    writer.lease.finish()?;
    Ok(result)
}
