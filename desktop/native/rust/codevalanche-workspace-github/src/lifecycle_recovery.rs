//! Resolve local side effects independently of a cancelled request. Ref updates
//! use OID leases; index publication requires an exclusive identity/content
//! guard. Precommit and externally changed index state is never overwritten.
use super::*;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::PathBuf;

fn index_conflict() -> GithubError {
    GithubError::new("status_stale","The index changed outside the reviewed request. Its staged data was preserved; review Changes before retrying.")
}
fn file_digest(file: &mut std::fs::File) -> Result<String, GithubError> {
    file.seek(SeekFrom::Start(0))
        .map_err(|_| index_conflict())?;
    let mut hash = Sha256::new();
    let mut buffer = [0; 65536];
    loop {
        let n = file.read(&mut buffer).map_err(|_| index_conflict())?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
    }
    Ok(format!("{:x}", hash.finalize()))
}
struct IndexLock {
    index: PathBuf,
    path: PathBuf,
    file: Option<std::fs::File>,
    source: same_file::Handle,
    source_hash: String,
    lock: same_file::Handle,
    parent: same_file::Handle,
}
impl IndexLock {
    fn acquire(
        ctx: &Context,
        req: &Request,
        root: &Path,
        identity: &RepositoryIdentity,
    ) -> Result<Self, GithubError> {
        let index = root.join(raw(ctx, req, root, &["rev-parse", "--git-path", "index"])?.trim());
        let parent = index.parent().ok_or_else(index_conflict)?;
        codevalanche_projects::fs::assert_physical_directory(parent).map_err(boundary::unknown)?;
        let parent_id = same_file::Handle::from_path(parent).map_err(|_| index_conflict())?;
        if parent_id != identity.git || index.file_name().and_then(|s| s.to_str()) != Some("index")
        {
            return Err(index_conflict());
        }
        codevalanche_projects::fs::checked_path(parent, "index", false)
            .map_err(|_| index_conflict())?;
        let path = parent.join("index.lock");
        let file=codevalanche_fs_atomic::atomic::create_new_private_handle(&path).map_err(|_|GithubError::new("status_stale","The Git index is busy. Its current state was retained; finish the other Git operation before retrying."))?;
        let lock = same_file::Handle::from_file(file.try_clone().map_err(|_| index_conflict())?)
            .map_err(|_| index_conflict())?;
        let result = (|| {
            let mut source_file = std::fs::File::open(&index).map_err(|_| index_conflict())?;
            let source = same_file::Handle::from_file(
                source_file.try_clone().map_err(|_| index_conflict())?,
            )
            .map_err(|_| index_conflict())?;
            let source_hash = file_digest(&mut source_file)?;
            Ok((source, source_hash))
        })();
        match result {
            Ok((source, source_hash)) => Ok(Self {
                index,
                path,
                file: Some(file),
                source,
                source_hash,
                lock,
                parent: parent_id,
            }),
            Err(error) => {
                drop(file);
                if same_file::Handle::from_path(&path).is_ok_and(|id| id == lock) {
                    let _ = std::fs::remove_file(path);
                }
                Err(error)
            }
        }
    }
    fn verify(&self) -> Result<(), GithubError> {
        if !same_file::Handle::from_path(self.index.parent().unwrap())
            .is_ok_and(|id| id == self.parent)
            || !same_file::Handle::from_path(&self.path).is_ok_and(|id| id == self.lock)
            || !same_file::Handle::from_path(&self.index).is_ok_and(|id| id == self.source)
        {
            return Err(index_conflict());
        }
        let mut source = std::fs::File::open(&self.index).map_err(|_| index_conflict())?;
        if file_digest(&mut source)? != self.source_hash {
            return Err(index_conflict());
        }
        Ok(())
    }
    fn publish(&mut self, prepared: &Path) -> Result<(), GithubError> {
        self.verify()?;
        let mut candidate = std::fs::File::open(prepared).map_err(|_| index_conflict())?;
        let output = self.file.as_mut().ok_or_else(index_conflict)?;
        output.set_len(0).map_err(|_| index_conflict())?;
        output
            .seek(SeekFrom::Start(0))
            .map_err(|_| index_conflict())?;
        std::io::copy(&mut candidate, output).map_err(|_| index_conflict())?;
        output.flush().map_err(|_| index_conflict())?;
        output.sync_all().map_err(|_| index_conflict())?;
        self.verify()?;
        codevalanche_fs_atomic::atomic::move_entry(&self.path,&self.index).map_err(|_|GithubError::new("status_stale","The owned ref was restored but the index could not be published. Its staged data was retained; review Changes before retrying."))?;
        self.file.take();
        Ok(())
    }
}
impl Drop for IndexLock {
    fn drop(&mut self) {
        self.file.take();
        if same_file::Handle::from_path(self.index.parent().unwrap())
            .is_ok_and(|id| id == self.parent)
            && same_file::Handle::from_path(&self.path).is_ok_and(|id| id == self.lock)
        {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}
struct PreparedIndex {
    path: PathBuf,
    parent: PathBuf,
    identity: same_file::Handle,
}
impl PreparedIndex {
    fn prepare(
        ctx: &Context,
        req: &Request,
        root: &Path,
        owned: &str,
        tree: &str,
        lock: &IndexLock,
    ) -> Result<Self, GithubError> {
        let matches = transport::git(
            ctx,
            req,
            root,
            &["diff", "--cached", "--quiet", owned, "--"],
            None,
            30000,
        )?;
        if matches.exit_code != Some(0) {
            return Err(index_conflict());
        }
        let parent = ctx
            .private_dir("git")
            .map_err(boundary::unknown)?
            .canonicalize()
            .map_err(|_| index_conflict())?;
        let path = parent.join(format!(
            "i-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..12]
        ));
        std::fs::create_dir(&path).map_err(|_| index_conflict())?;
        let identity = same_file::Handle::from_path(&path).map_err(|_| index_conflict())?;
        let prepared = Self {
            path,
            parent,
            identity,
        };
        codevalanche_fs_atomic::atomic::copy_file_atomic(&lock.index, &prepared.path.join("index")).map_err(|_| index_conflict())?;
        transport::read_tree_index(ctx, req, root, &prepared.path.join("index"), tree)?;
        lock.verify()?;
        Ok(prepared)
    }
}
impl Drop for PreparedIndex {
    fn drop(&mut self) {
        if self.path != self.parent
            && self.path.starts_with(&self.parent)
            && codevalanche_projects::fs::assert_physical_directory(&self.path).is_ok()
            && same_file::Handle::from_path(&self.path).is_ok_and(|id| id == self.identity)
        {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }
}

pub(super) struct RepositoryIdentity {
    root: same_file::Handle,
    git: same_file::Handle,
    common: same_file::Handle,
}
impl RepositoryIdentity {
    pub(super) fn capture(ctx: &Context, req: &Request, root: &Path) -> Result<Self, GithubError> {
        let git = PathBuf::from(raw(ctx, req, root, &["rev-parse", "--absolute-git-dir"])?.trim());
        let common = root.join(raw(ctx, req, root, &["rev-parse", "--git-common-dir"])?.trim());
        for directory in [root, git.as_path(), common.as_path()] {
            codevalanche_projects::fs::assert_physical_directory(directory)
                .map_err(boundary::unknown)?;
        }
        let handle = |path: &Path| {
            same_file::Handle::from_path(path).map_err(|_| {
                GithubError::new(
                    "repository_mismatch",
                    "The Git repository identity could not be verified.",
                )
            })
        };
        Ok(Self {
            root: handle(root)?,
            git: handle(&git)?,
            common: handle(&common)?,
        })
    }
    pub(super) fn verify(
        &self,
        ctx: &Context,
        req: &Request,
        m: &Value,
        root: &Path,
    ) -> Result<(), GithubError> {
        let current = ctx
            .workspace(m["id"].as_str().unwrap_or(""), "workspace.edit")
            .map_err(boundary::unknown)?;
        // SOL-24n 0010: a publish from an agent's copy checks that copy is still the agent's.
        let current = codevalanche_projects::git::scope_to_agent_copy(&ctx.projects, current, m[codevalanche_projects::git::AGENT_COPY_CONVERSATION].as_str());
        if workspace_root(&current)
            .map_err(boundary::unknown)?
            .canonicalize()
            .ok()
            != root.canonicalize().ok()
        {
            return Err(GithubError::new(
                "repository_mismatch",
                "The workspace repository root changed.",
            ));
        }
        let actual = Self::capture(ctx, req, root)?;
        if self.root != actual.root || self.git != actual.git || self.common != actual.common {
            return Err(GithubError::new(
                "repository_mismatch",
                "The Git repository identity changed during the operation.",
            ));
        }
        Ok(())
    }
}
pub(super) fn read_ref(
    ctx: &Context,
    req: &Request,
    root: &Path,
    branch: &str,
) -> Result<Option<String>, GithubError> {
    let result = transport::git(
        ctx,
        req,
        root,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ],
        None,
        30000,
    )?;
    if result.exit_code == Some(1) && result.stdout.trim().is_empty() {
        return Ok(None);
    }
    let oid = result.stdout.trim();
    if result.exit_code != Some(0)
        || ![40, 64].contains(&oid.len())
        || !oid.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(GithubError::new(
            "repository_mismatch",
            "The local branch ref could not be verified.",
        ));
    }
    Ok(Some(oid.into()))
}
fn current(ctx: &Context, req: &Request, root: &Path) -> Result<(String, String), GithubError> {
    Ok((
        raw(
            ctx,
            req,
            root,
            &["symbolic-ref", "--quiet", "--short", "HEAD"],
        )?
        .trim()
        .into(),
        raw(ctx, req, root, &["rev-parse", "--verify", "HEAD"])?
            .trim()
            .into(),
    ))
}
fn created_ref_owned(
    ctx: &Context,
    req: &Request,
    root: &Path,
    branch: &str,
    journal: &LocalMutation,
) -> Result<bool, GithubError> {
    let Some(marker) = &journal.creation_marker else {
        return Ok(false);
    };
    let log = raw(
        ctx,
        req,
        root,
        &[
            "reflog",
            "show",
            "-n",
            "16",
            "--format=%H%x00%gs",
            &format!("refs/heads/{branch}"),
        ],
    )?;
    Ok(log
        .lines()
        .filter_map(|row| row.split_once('\0'))
        .any(|(oid, subject)| oid == journal.target_head && subject == marker))
}
fn switched_here(
    ctx: &Context,
    req: &Request,
    root: &Path,
    _previous: &str,
    _branch: &str,
    journal: &LocalMutation,
) -> Result<bool, GithubError> {
    if !journal.switch_attempted {
        return Ok(false);
    }
    let message = raw(
        ctx,
        req,
        root,
        &["reflog", "show", "-n", "1", "--format=%gs", "HEAD"],
    )?;
    Ok(message.trim() == journal.switch_marker)
}
#[allow(clippy::too_many_arguments)]
pub(super) fn restore_local(
    ctx: &Context,
    req: &Request,
    m: &Value,
    root: &Path,
    previous: &str,
    branch: &str,
    mode: &str,
    journal: &LocalMutation,
    actions: &mut Vec<String>,
    errors: &mut Vec<String>,
) {
    if let Err(error) = restore(ctx, req, m, root, previous, branch, mode, journal, actions) {
        errors.push(format!("local_state_retained:{error}"))
    }
}
#[allow(clippy::too_many_arguments)]
fn restore(
    ctx: &Context,
    req: &Request,
    m: &Value,
    root: &Path,
    previous: &str,
    branch: &str,
    mode: &str,
    journal: &LocalMutation,
    actions: &mut Vec<String>,
) -> Result<(), GithubError> {
    let retained = |message| GithubError::new("repository_mismatch", message);
    journal.identity.verify(ctx, req, m, root)?;
    if read_ref(ctx, req, root, previous)?.as_deref() != Some(&journal.original_head) {
        return Err(retained(
            "The original branch moved; its current state was retained.",
        ));
    }
    let (mut checked_out, mut head) = current(ctx, req, root)?;
    let external_index_change = journal.owned_commit.is_none()
        && checked_out == branch
        && head == journal.target_head
        && digest(&patch(ctx, req, root)?) != journal.reviewed_digest;
    let mut restored_commit = false;
    if checked_out == branch && head != journal.target_head {
        let Some((owned, _after_status)) = &journal.owned_commit else {
            return Err(retained(
                "An unconfirmed or external destination commit was retained.",
            ));
        };
        if &head != owned {
            return Err(retained(
                "The destination branch advanced beyond the owned commit; it was retained.",
            ));
        }
        let parents = raw(ctx, req, root, &["rev-list", "--parents", "-n", "1", owned])?;
        if parents.split_whitespace().collect::<Vec<_>>()
            != [owned.as_str(), journal.target_head.as_str()]
        {
            return Err(retained(
                "The destination commit's parent is not the captured baseline; it was retained.",
            ));
        }
        journal.identity.verify(ctx, req, m, root)?;
        let mut index = IndexLock::acquire(ctx, req, root, &journal.identity)?;
        let prepared = PreparedIndex::prepare(ctx, req, root, owned, &journal.target_head, &index)?;
        journal.identity.verify(ctx, req, m, root)?;
        index.verify()?;
        // Move only the proven owned commit with an OID lease, then publish
        // the prepared precommit tree under our exclusive, checked index lock.
        let result = raw(
            ctx,
            req,
            root,
            &[
                "update-ref",
                "-m",
                &format!("{}-rollback", journal.switch_marker),
                &format!("refs/heads/{branch}"),
                &journal.target_head,
                owned,
            ],
        );
        if read_ref(ctx, req, root, branch)?.as_deref() != Some(&journal.target_head) {
            return Err(result
                .err()
                .unwrap_or_else(|| retained("The destination ref changed during compensation.")));
        }
        let observed = current(ctx, req, root)?;
        checked_out = observed.0;
        head = observed.1;
        if checked_out != branch || head != journal.target_head {
            return Err(retained(
                "The checkout changed during compensation; remaining state was retained.",
            ));
        }
        journal.identity.verify(ctx, req, m, root)?;
        index.publish(&prepared.path.join("index"))?;
        restored_commit = true;
        actions.push("restore_working_change".into());
    }
    if checked_out == branch && previous != branch {
        if head != journal.target_head {
            return Err(retained(
                "The destination no longer has its captured baseline; it was retained.",
            ));
        }
        if !restored_commit && !switched_here(ctx, req, root, previous, branch, journal)? {
            return Err(retained(
                "The current checkout cannot be attributed to this switch; it was retained.",
            ));
        }
        if mode == "create" && !created_ref_owned(ctx, req, root, branch, journal)? {
            return Err(retained(
                "The new branch ref is not owned by this operation; it was retained.",
            ));
        }
        journal.identity.verify(ctx, req, m, root)?;
        let result = raw(ctx, req, root, &["switch", "--no-overwrite-ignore", previous]);
        let observed = current(ctx, req, root)?;
        checked_out = observed.0;
        head = observed.1;
        if checked_out != previous || head != journal.original_head {
            return Err(result.err().unwrap_or_else(|| {
                retained("The original checkout could not be restored safely.")
            }));
        }
        actions.push("switch_original_branch".into());
    }
    if checked_out != previous || head != journal.original_head {
        return Err(retained("An external checkout was retained."));
    }
    if journal.switch_attempted
        && !restored_commit
        && actions.is_empty()
        && status(root)?["statusToken"] != journal.original_status
    {
        return Err(retained(
            "The checkout/index changed without a confirmed switch; its state was retained.",
        ));
    }
    if mode == "create" {
        let Some(oid) = read_ref(ctx, req, root, branch)? else {
            return if external_index_change {
                Err(index_conflict())
            } else {
                Ok(())
            };
        };
        if oid != journal.target_head || !created_ref_owned(ctx, req, root, branch, journal)? {
            return Err(retained(
                "An unowned or advanced new branch ref was retained.",
            ));
        }
        let worktrees = raw(ctx, req, root, &["worktree", "list", "--porcelain"])?;
        if worktrees
            .lines()
            .any(|line| line == format!("branch refs/heads/{branch}"))
        {
            return Err(retained(
                "The new branch is checked out by a worktree; it was retained.",
            ));
        }
        journal.identity.verify(ctx, req, m, root)?;
        let deleted = raw(
            ctx,
            req,
            root,
            &["update-ref", "-d", &format!("refs/heads/{branch}"), &oid],
        );
        if read_ref(ctx, req, root, branch)?.is_some() {
            return Err(deleted.err().unwrap_or_else(|| {
                retained("The new branch changed during deletion; it was retained.")
            }));
        }
        actions.push("delete_local_branch".into());
    }
    if external_index_change {
        return Err(index_conflict());
    }
    Ok(())
}
