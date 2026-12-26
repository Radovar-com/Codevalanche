//! Status and diff through a private Git folder.
//!
//! The commands that read the content of a project's files run with their own
//! `GIT_DIR`: an empty repository with the project's work tree and objects, a
//! copy of its index and a few settings of the project, each one parsed. Where
//! the repository is, its branch and its commit are Git's own answers. What is
//! not understood here is an error, never "no changes".
use super::{execute_index_capture, comparable, error, git_path, output, Keep, Place, ProjectsError, ProjectsResult};
#[path = "git_private_files.rs"]
mod files;
pub(super) use files::{physical_inside, Index};
use files::{copy, Owned};
use codevalanche_fs_journal::atomic::{open_append, write_scratch_file};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::File,
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime},
};

pub(super) type Settings = BTreeMap<String, String>;
/// Repositories inside repositories, at most.
pub(super) const DEPTH: usize = 8;
const PATTERN: &str = r"^(core\.(repositoryformatversion|autocrlf|eol|safecrlf|filemode|ignorecase|symlinks|precomposeunicode|longpaths|quotepath|sparsecheckout|sparsecheckoutcone|trustctime|checkstat|protecthfs|protectntfs|bigfilethreshold|checkroundtripencoding)|index\.sparse|extensions\..*|status\.(renames|renamelimit|showuntrackedfiles)|diff\.(renames|renamelimit|algorithm|context|interhunkcontext|indentheuristic|suppressblankempty|ignoresubmodules)|submodule\..*\.ignore|filter\.lfs\.(clean|process)|remote\..*\.promisor)$";

pub(super) fn unknown(what: &str) -> ProjectsError {
    error("git_inspection_failed", format!("Git could not inspect this folder safely: {what}."))
}

/// The commands that can read the content of project files.
pub(super) fn reads_files(args: &[&str]) -> bool {
    // These two compare the last commit with the index by name. They open no
    // file and write nothing, and a commit asks them again and again.
    if args == ["diff", "--cached", "--name-only"] || args == super::page_paths::INDEX_CHECK {
        return false;
    }
    match args.first().copied() {
        Some("status" | "diff" | "diff-tree" | "show") => true,
        Some("ls-files") => args.contains(&"--modified"),
        _ => false,
    }
}

/// A repository named by the index: its path, the commit the index records and
/// the `ignore` word set for it.
#[derive(Clone)]
struct Link {
    path: String,
    index: String,
    ignore: Option<String>,
}
/// The same with what is inside it, as Git's own status reports it.
struct Nested {
    path: String,
    /// The commit the index records, and the one checked out.
    index: String,
    commit: Option<String>,
    modified: bool,
    untracked: bool,
    ignore: Option<String>,
}
impl Nested {
    fn hidden(&self) -> bool {
        self.ignore.as_deref() == Some("all")
    }
    /// `git diff` leaves untracked files inside out, unless told otherwise.
    fn dirty_in_diff(&self) -> bool {
        self.modified || self.untracked && self.ignore.as_deref() == Some("none")
    }
}

pub(crate) struct Folder {
    owned: Owned,
    root: PathBuf,
    top: PathBuf,
    objects: PathBuf,
    /// The `# branch.` lines of the project's own `git status --branch`.
    branch: Vec<String>,
    head: Option<String>,
    settings: Settings,
    effective: Settings,
    links: Mutex<Option<Arc<Links>>>,
    may_nest: bool,
    nested: Mutex<Option<Arc<Vec<Nested>>>>,
    trusted: bool,
    depth: usize,
    /// Files with Git LFS whose content was found to be the recorded one.
    settled: Mutex<Vec<(PathBuf, Seen)>>,
}

#[derive(Default)]
struct Links {
    all: Vec<Link>,
    /// Paths whose `ignore = all` hides them from every diff.
    hidden: Vec<String>,
}

pub(super) struct Request<'a> {
    pub(super) effective: &'a Settings,
    pub(super) until: Instant,
    /// The person's own Git already accepted this folder's owner.
    pub(super) trusted: bool,
    pub(super) depth: usize,
}

fn left(until: Instant) -> std::time::Duration {
    until.saturating_duration_since(Instant::now())
}

/// The private folder of `root`, shared by the reads of one request.
pub(super) fn open(root: &Path, request: &Request) -> ProjectsResult<Arc<Folder>> {
    if let Some(folder) = crate::read_scope::private_folder(root) {
        return Ok(folder);
    }
    let folder = Arc::new(Folder::create(root, request)?);
    crate::read_scope::keep_private_folder(root, &folder);
    Ok(folder)
}

/// A setting is taken only as a boolean, a number or a listed word.
fn accepted(key: &str, value: &str) -> bool {
    let value = value.to_ascii_lowercase();
    let one_of = |words: &[&str]| words.contains(&value.as_str());
    let boolean = one_of(&["", "true", "false", "yes", "no", "on", "off", "1", "0"]);
    let digits = value.trim_end_matches(['k', 'm', 'g']);
    let number = (1..=10).contains(&digits.len())
        && value.len() - digits.len() <= 1
        && digits.bytes().all(|b| b.is_ascii_digit());
    if let Some(name) = key.strip_prefix("extensions.") {
        return match name {
            "noop" | "noop-v1" | "partialclone" | "worktreeconfig" | "preciousobjects" | "relativeworktrees" | "submodulepathconfig" => true,
            "objectformat" => one_of(&["sha1", "sha256"]),
            "refstorage" => one_of(&["files", "reftable"]),
            _ => false,
        };
    }
    if key.starts_with("submodule.") || key == "diff.ignoresubmodules" {
        return one_of(&["all", "dirty", "untracked", "none"]);
    }
    match key {
        "core.repositoryformatversion" => one_of(&["0", "1"]),
        "core.autocrlf" => boolean || one_of(&["input"]),
        "core.eol" => one_of(&["lf", "crlf", "native"]),
        "core.safecrlf" => boolean || one_of(&["warn"]),
        "core.checkstat" => one_of(&["default", "minimal"]),
        "core.checkroundtripencoding" => value.len() <= 256
            && value.bytes().all(|b| b.is_ascii_alphanumeric() || b" ,._:-".contains(&b)),
        "core.bigfilethreshold" | "diff.context" | "diff.interhunkcontext" | "diff.renamelimit" | "status.renamelimit" => number,
        "diff.renames" | "status.renames" => boolean || one_of(&["copy", "copies"]),
        "status.showuntrackedfiles" => boolean || one_of(&["normal", "all"]),
        "diff.algorithm" => one_of(&["default", "myers", "minimal", "patience", "histogram"]),
        _ => boolean,
    }
}
fn records(raw: &[u8]) -> impl Iterator<Item = &[u8]> {
    raw.split(|b| *b == 0).filter(|r| !r.is_empty())
}
fn text(raw: &[u8]) -> ProjectsResult<&str> {
    std::str::from_utf8(raw).map_err(|_| unknown("a name is not valid text"))
}
fn settings(raw: &[u8]) -> ProjectsResult<Settings> {
    let mut found = Settings::new();
    for record in records(raw) {
        // The name of a remote is not used, so it can be any bytes.
        let record = if record.starts_with(b"remote.") { String::from_utf8_lossy(record) } else { text(record)?.into() };
        let (key, value) = record.split_once('\n').unwrap_or((&record, "true"));
        // Only the last part of a submodule's key ignores letter case.
        let key = if key.starts_with("submodule.") { key.to_owned() } else { key.to_ascii_lowercase() };
        found.insert(key, value.to_owned());
    }
    // A filter only has to be known by name; its command is never kept.
    let lfs = found.keys().any(|k| k.starts_with("filter."));
    // `git clone --filter` marks the remote and writes no extension.
    let partial = found.iter().any(|(k, v)| k == "extensions.partialclone"
        || k.starts_with("remote.") && !["", "false", "no", "off", "0"].contains(&v.to_ascii_lowercase().as_str()));
    found.retain(|k, _| !k.starts_with("filter.") && !k.starts_with("remote."));
    if let Some((key, _)) = found.iter().find(|(k, v)| !accepted(k, v)) {
        return Err(unknown(&format!("it does not know the value of {key}")));
    }
    if lfs {
        found.insert("lfs".into(), String::new());
    }
    if partial {
        found.insert("partial".into(), String::new());
    }
    Ok(found)
}

impl Folder {
    pub(super) fn path(&self) -> &Path {
        &self.owned.path
    }
    pub(super) fn environment(&self) -> [(&'static str, String); 7] {
        // A read can write objects too (a sparse index): they stay here. One
        // quoted name, so nothing in it separates two.
        let objects = git_path(&self.objects).replace('\\', "\\\\").replace('"', "\\\"");
        [
            ("GIT_DIR", git_path(self.path())),
            ("GIT_WORK_TREE", git_path(&self.top)),
            ("GIT_INDEX_FILE", git_path(&self.path().join("index"))),
            ("GIT_OBJECT_DIRECTORY", git_path(&self.path().join("objects"))),
            ("GIT_ALTERNATE_OBJECT_DIRECTORIES", format!("\"{objects}\"")),
            ("GIT_ALLOW_PROTOCOL", "none".into()),
            ("GIT_NO_LAZY_FETCH", "1".into()),
        ]
    }
    /// A file settled by its content that is no longer the one read then.
    /// Until the request ends, an edit made after that does not show.
    pub(crate) fn unsettled(&self) -> Option<PathBuf> {
        let settled = self.settled.lock().unwrap_or_else(|e| e.into_inner());
        settled.iter().find(|(path, seen)| Seen::of(path).as_ref() != Some(seen)).map(|(path, _)| path.clone())
    }
    pub(super) fn hidden(&self) -> Vec<String> {
        let links = self.links.lock().unwrap_or_else(|e| e.into_inner());
        links.as_ref().map(|l| l.hidden.clone()).unwrap_or_default()
    }

    fn create(root: &Path, request: &Request) -> ProjectsResult<Self> {
        if request.depth > DEPTH {
            return Err(unknown("too many repositories inside each other"));
        }
        let owned = Owned::create()?;
        #[cfg(test)]
        super::perf_23n_activity_state_tests::COMMANDS
            .with(|c| c.borrow_mut().extend(["config", "rev-parse"].map(str::to_owned)));
        let none = owned.path.join("none");
        let ask = |args: &[&str], index: Option<&Path>, difference: bool| {
            let place = Place::Project { index, trusted: request.trusted, rules: None };
            execute_index_capture(root, args, None, difference, left(request.until), Keep::All, &Settings::new(), &place)
        };
        let (found, places, branch) = std::thread::scope(|scope| {
            let found = scope.spawn(crate::read_scope::child(|| {
                ask(&["config", "--includes", "--null", "--get-regexp", PATTERN], None, true)
            }));
            let places = scope.spawn(crate::read_scope::child(|| {
                ask(&["rev-parse", "--show-toplevel", "--git-path", "objects", "--git-path", "index",
                    "--git-path", "info/exclude", "--git-path", "info/attributes", "--git-path", "info/sparse-checkout",
                    "--git-path", "info/grafts", "--git-path", "shallow"], None, false)
            }));
            // Git's own words for the branch. With no index and a path that
            // does not exist it reads no file of the project.
            let branch = ask(&["status", "--porcelain=v2", "--branch", "--untracked-files=no",
                "--ignore-submodules=all", "-z", "--", ".codevalanche-none"], Some(&none), false);
            let stopped = || Err(unknown("a read stopped"));
            (found.join().unwrap_or_else(|_| stopped()), places.join().unwrap_or_else(|_| stopped()), branch)
        });
        let branch = records(&branch?)
            .filter(|r| r.starts_with(b"# branch."))
            .map(|r| String::from_utf8_lossy(r).into_owned())
            .collect::<Vec<_>>();
        let head = match branch.iter().find_map(|r| r.strip_prefix("# branch.oid ")) {
            Some("(initial)") => None,
            Some(id) if [40, 64].contains(&id.len()) && id.bytes().all(|b| b.is_ascii_hexdigit()) => Some(id.to_owned()),
            _ => return Err(unknown("its commit is not readable")),
        };
        let places = places?;
        let places = text(&places)?.lines().collect::<Vec<_>>();
        let [top, objects, index, exclude, attributes, sparse, grafts, shallow] = places[..] else {
            return Err(unknown("its place is not readable"));
        };
        let settings = settings(&found?)?;

        let path = owned.path.clone();
        let mut config = String::from("[core]\n\trepositoryformatversion = 1\n\tbare = false\n");
        for (key, value) in &settings {
            let Some((section, name)) = key.split_once('.') else { continue };
            if !["extensions", "submodule"].contains(&section)
                && !["core.repositoryformatversion", "diff.ignoresubmodules", "status.showuntrackedfiles"].contains(&key.as_str())
            {
                config.push_str(&format!("[{section}]\n\t{name} = {value}\n"));
            }
        }
        // The length of the commit id is Git's own word for the format.
        let sha256 = match &head {
            Some(id) => id.len() == 64,
            None => settings.get("extensions.objectformat").is_some_and(|v| v.eq_ignore_ascii_case("sha256")),
        };
        if sha256 {
            config.push_str("[extensions]\n\tobjectformat = sha256\n");
        }
        write_scratch_file(&path.join("config"), config.as_bytes())?;
        write_scratch_file(&path.join("HEAD"), format!("{}\n", head.as_deref().unwrap_or("ref: refs/heads/none")).as_bytes())?;
        let index = root.join(index);
        let mut nests = copy(&index, &path.join("index"))?;
        // An index in two parts: Git says which of the shared files it uses,
        // and older ones can stay beside it for two weeks.
        let split = index.parent().and_then(|p| std::fs::read_dir(p).ok()).into_iter().flatten().flatten()
            .any(|e| e.file_name().to_string_lossy().starts_with("sharedindex."));
        if split {
            let shared = ask(&["rev-parse", "--shared-index-path"], None, false)?;
            let shared = root.join(text(&shared)?.trim_end_matches(['\r', '\n']));
            match shared.file_name() {
                Some(name) if name.to_string_lossy().starts_with("sharedindex.") => nests |= copy(&shared, &path.join(name))?,
                _ => {}
            }
        }
        for (from, to) in [
            (exclude, "info/exclude"),
            (attributes, "info/attributes"),
            (sparse, "info/sparse-checkout"),
            (grafts, "info/grafts"),
            (shallow, "shallow"),
        ] {
            copy(&root.join(from), &path.join(to))?;
        }
        let top = PathBuf::from(top);
        // A project that holds the temporary folder does not see this one.
        if let (Ok(mine), Ok(all)) = (path.canonicalize(), top.canonicalize()) {
            if let Ok(inside) = mine.strip_prefix(&all) {
                let mut line = String::from("\n/");
                for c in inside.to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/").chars() {
                    if "\\*?[]!# ".contains(c) {
                        line.push('\\');
                    }
                    line.push(c);
                }
                line.push_str("/\n");
                open_append(&path.join("info/exclude"))?.write_all(line.as_bytes())?;
            }
        }
        let folder = Self {
            owned,
            root: root.to_path_buf(),
            objects: root.join(objects),
            top,
            branch,
            head,
            effective: request.effective.clone(),
            links: Mutex::new(None),
            may_nest: nests,
            nested: Mutex::new(None),
            trusted: request.trusted,
            depth: request.depth,
            settled: Mutex::new(vec![]),
            settings,
        };
        if request.trusted || folder.settings.contains_key("lfs") {
            folder.settle_lfs(request.until)?;
        }
        Ok(folder)
    }

    /// One command in this folder, at the top of the work tree.
    fn ask(&self, args: &[&str], stdin: Option<&[u8]>, until: Instant) -> ProjectsResult<Vec<u8>> {
        self.ask_for(args, stdin, Keep::All, until)
    }
    fn ask_for(&self, args: &[&str], stdin: Option<&[u8]>, keep: Keep, until: Instant) -> ProjectsResult<Vec<u8>> {
        execute_index_capture(&self.top, args, stdin, false, left(until), keep, &self.effective, &Place::Private(self, args))
    }

    /// Git LFS without its program: a file with a new date whose size and
    /// SHA-256 are the ones its pointer names is the same file. The private
    /// index then says so; whatever is not certain stays changed.
    fn settle_lfs(&self, until: Instant) -> ProjectsResult<()> {
        let raw = self.ask(&["diff-files", "--raw", "--no-abbrev", "--ignore-submodules=dirty", "-z"], None, until)?;
        let mut files = BTreeMap::new();
        let mut parts = records(&raw);
        while let (Some(entry), Some(path)) = (parts.next(), parts.next()) {
            let entry = String::from_utf8_lossy(entry);
            let f = entry.trim_start_matches(':').split(' ').collect::<Vec<_>>();
            if let ([before, now, id, _, "M"], Ok(path)) = (&f[..], std::str::from_utf8(path)) {
                if before == now && before.starts_with("100") {
                    files.insert(path.to_owned(), (*id).to_owned());
                }
            }
        }
        if files.is_empty() {
            return Ok(());
        }
        let list = |items: Vec<&str>, end: char| items.iter().flat_map(|s| [*s, if end == '\0' { "\0" } else { "\n" }]).collect::<String>();
        let names = list(files.keys().map(String::as_str).collect(), '\0');
        let attributes = self.ask(&["check-attr", "-z", "--stdin", "filter", "working-tree-encoding"], Some(names.as_bytes()), until)?;
        let words = attributes.split(|b| *b == 0).collect::<Vec<_>>();
        for w in words.chunks_exact(3) {
            let plain = if w[1] == b"filter" { w[2] == b"lfs" } else { w[2] == b"unspecified" };
            if let (false, Ok(path)) = (plain, std::str::from_utf8(w[0])) {
                files.remove(path);
            }
        }
        if files.is_empty() {
            return Ok(());
        }
        // A pointer is never longer than this, so nothing large is read.
        let ids = list(files.values().map(String::as_str).collect(), '\n');
        let sizes = self.ask(&["cat-file", "--batch-check"], Some(ids.as_bytes()), until)?;
        let sizes = String::from_utf8_lossy(&sizes);
        let small = sizes.lines().filter_map(|line| {
            let f = line.split(' ').collect::<Vec<_>>();
            matches!(&f[..], [_, "blob", size] if size.parse::<u64>().is_ok_and(|n| n <= 1024)).then(|| f[0])
        }).collect::<Vec<_>>();
        if small.is_empty() {
            return Ok(());
        }
        let raw = self.ask(&["cat-file", "--batch"], Some(list(small, '\n').as_bytes()), until)?;
        let mut pointers = BTreeMap::new();
        let mut rest = &raw[..];
        while let Some(end) = rest.iter().position(|b| *b == b'\n') {
            let head = String::from_utf8_lossy(&rest[..end]).into_owned();
            let f = head.split(' ').collect::<Vec<_>>();
            let Some(size) = f.get(2).and_then(|n| n.parse::<usize>().ok()) else { break };
            let Some(body) = rest.get(end + 1..end + 1 + size) else { break };
            if let Some(pointer) = pointer(body) {
                pointers.insert(f[0].to_owned(), pointer);
            }
            rest = rest.get(end + size + 2..).unwrap_or_default();
        }
        // The rest of the request needs its time too.
        let enough = Instant::now() + left(until) / 2;
        let mut same = vec![];
        for (path, id) in &files {
            if let Some((hash, size)) = pointers.get(id) {
                let file = self.top.join(path);
                if let Some(seen) = file_is(&file, hash, *size, enough)? {
                    self.settled.lock().unwrap_or_else(|e| e.into_inner()).push((file, seen));
                    same.push(path.as_str());
                }
            }
        }
        if !same.is_empty() {
            self.ask(&["update-index", "--assume-unchanged", "-z", "--stdin"], Some(list(same, '\0').as_bytes()), until)?;
        }
        Ok(())
    }

    /// The repositories inside this one, each read in the same way.
    fn nested(&self, until: Instant) -> ProjectsResult<Arc<Vec<Nested>>> {
        let mut kept = self.nested.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(nested) = &*kept {
            return Ok(nested.clone());
        }
        let nested = Arc::new(self.read_nested(until)?);
        *kept = Some(nested.clone());
        Ok(nested)
    }
    fn links(&self, until: Instant) -> ProjectsResult<Arc<Links>> {
        if let Some(links) = &*self.links.lock().unwrap_or_else(|e| e.into_inner()) {
            return Ok(links.clone());
        }
        let links = Arc::new(self.read_links(until)?);
        *self.links.lock().unwrap_or_else(|e| e.into_inner()) = Some(links.clone());
        Ok(links)
    }
    fn read_links(&self, until: Instant) -> ProjectsResult<Links> {
        let modules = self.top.join(".gitmodules");
        let written = std::fs::symlink_metadata(&modules).is_ok_and(|m| m.is_file());
        if !self.may_nest && !written {
            return Ok(Links::default());
        }
        let entries = if self.may_nest { self.ask_for(&output::INDEX, None, Keep::Links, until)? } else { vec![] };
        let mut links = vec![];
        let mut listed = written;
        for record in records(&entries) {
            let Some(tab) = record.iter().position(|b| *b == b'\t') else { continue };
            listed |= &record[tab + 1..] == b".gitmodules";
            if let Some(id) = record[..tab].strip_prefix(b"160000 ").and_then(|s| s.strip_suffix(b" 0")) {
                links.push((text(&record[tab + 1..])?.to_owned(), text(id)?.to_owned()));
            }
        }
        // `ignore` by path: this repository's settings before .gitmodules.
        let mut ignore = BTreeMap::new();
        if listed {
            let from = if written { git_path(&modules) } else { ":.gitmodules".into() };
            let raw = execute_index_capture(&self.top,
                &["config", if written { "--file" } else { "--blob" }, &from, "--null", "--get-regexp", r"^submodule\..*\.(path|ignore)$"],
                None, true, left(until), Keep::All, &self.effective, &Place::Private(self, &[]))?;
            let mut paths = vec![];
            let mut words = BTreeMap::new();
            for record in records(&raw) {
                let (key, value) = text(record)?.split_once('\n').unwrap_or_default();
                match key.strip_prefix("submodule.").and_then(|k| k.rsplit_once('.')) {
                    Some((name, "path")) => paths.push((name.to_owned(), value.to_owned())),
                    Some((name, _)) if accepted("submodule..ignore", value) => { words.insert(name.to_owned(), value.to_ascii_lowercase()); }
                    _ => {}
                }
            }
            for (name, path) in paths {
                if let Some(word) = self.settings.get(&format!("submodule.{name}.ignore")).or(words.get(&name)) {
                    ignore.insert(path, word.to_ascii_lowercase());
                }
            }
        }
        let default = self.settings.get("diff.ignoresubmodules").map(|w| w.to_ascii_lowercase());
        let all = links.into_iter().map(|(path, index)| {
            let ignore = ignore.get(&path).cloned().or_else(|| default.clone());
            Link { path, index, ignore }
        }).collect::<Vec<_>>();
        let mut hidden = ignore.into_iter().filter(|(_, w)| w == "all").map(|(p, _)| p).collect::<Vec<_>>();
        hidden.extend(all.iter().filter(|l| l.ignore.as_deref() == Some("all")).map(|l| l.path.clone()));
        hidden.sort();
        hidden.dedup();
        Ok(Links { all, hidden })
    }
    fn read_nested(&self, until: Instant) -> ProjectsResult<Vec<Nested>> {
        let mut nested = vec![];
        for Link { path, index, ignore } in self.links(until)?.all.iter().cloned() {
            let folder = self.top.join(&path);
            let mut one = Nested { path, index, commit: None, modified: false, untracked: false, ignore };
            let read = !matches!(one.ignore.as_deref(), Some("all" | "dirty"));
            if read && physical_inside(&self.top, &one.path)? && std::fs::symlink_metadata(folder.join(".git")).is_ok() {
                let request = Request { effective: &self.effective, until, trusted: self.trusted, depth: self.depth + 1 };
                let inner = open(&folder, &request)?;
                // Git answers for a repository further up when this one is broken.
                if comparable(&inner.top.canonicalize()?) != comparable(&folder.canonicalize()?) {
                    return Err(unknown("a repository inside it is broken"));
                }
                let files = match inner.settings.get("status.showuntrackedfiles").map(String::as_str) {
                    Some("no" | "false" | "off" | "0" | "") => "--untracked-files=no",
                    _ => "--untracked-files=normal",
                };
                let rows = inner.answer(&["status", "--porcelain=v2", "-z", files], false, false, until)?;
                let mut rows = records(&rows);
                while let Some(row) = rows.next() {
                    match row[0] {
                        b'?' => one.untracked = true,
                        b'1' | b'2' | b'u' => {
                            // As Git reads this answer: a repository deeper
                            // inside with only new files is not a change.
                            let sub = row.get(5..9).unwrap_or_default();
                            one.untracked |= sub.first() == Some(&b'S') && sub.get(3) == Some(&b'U');
                            one.modified |= row[0] != b'1' || sub != b"S..U";
                            if row[0] == b'2' {
                                rows.next();
                            }
                        }
                        _ => {}
                    }
                }
                one.untracked &= one.ignore.as_deref() != Some("untracked");
                one.commit = inner.head.clone();
            }
            nested.push(one);
        }
        Ok(nested)
    }

    /// The answer Git gives to `args` in the project.
    pub(super) fn answer(&self, args: &[&str], difference: bool, fingerprint: bool, until: Instant) -> ProjectsResult<Vec<u8>> {
        let (verb, status) = (args[0], args[0] == "status");
        let two = args.contains(&"--porcelain=v2");
        let named = args.iter().skip(1).take_while(|a| **a != "--").copied().collect::<Vec<_>>();
        let direct = named.contains(&"--no-index") || verb == "ls-files";
        // Only a comparison with the files on disk can meet a changed one.
        let commits = named.iter().filter(|a| !a.starts_with('-')).map(|a| if a.contains("..") { 2 } else { 1 }).sum::<usize>();
        let on_disk = status || verb == "diff" && !direct && commits < 2 && !named.contains(&"--cached");
        if !direct {
            self.links(until)?;
        }
        let nested = if on_disk { self.nested(until)? } else { Default::default() };
        let mut command = args.iter().copied().filter(|a| !(status && two && *a == "--branch")).collect::<Vec<_>>();
        if !direct {
            command.insert(1, "--ignore-submodules=dirty");
        }
        let mut out = execute_index_capture(&self.root, &command, None, difference, left(until), if fingerprint { Keep::Fingerprint } else { Keep::All }, &self.effective, &Place::Private(self, args))
            .map_err(|e| {
                // This folder cannot fetch what a partial clone left out.
                // A damaged object, which Git names in a line of its own first,
                // keeps Git's words.
                let partial = self.settings.contains_key("partial") && e.code == "git_command_failed";
                let said = e.message.to_ascii_lowercase();
                let missing = ["unable to read", "could not read", "bad object"].iter().any(|w| said.contains(w))
                    && !said.replace("error: could not read", "").contains("error:");
                if partial && missing { unknown("an older version of a file is not on this computer") } else { e }
            })?;
        if status {
            let end = if args.contains(&"-z") { 0 } else { b'\n' };
            if nested.iter().any(|n| n.hidden() || n.modified || n.untracked) {
                out = nested_status(&out, &nested, two, end)?;
            }
            if two && args.contains(&"--branch") {
                let mut all = vec![];
                for line in &self.branch {
                    all.extend_from_slice(line.as_bytes());
                    all.push(end);
                }
                all.append(&mut out);
                out = all;
            }
            return Ok(out);
        }
        let wanted = args.iter().skip(named.len() + 2).copied().collect::<Vec<_>>();
        let dirty = nested.iter().filter(|n| {
            n.dirty_in_diff()
                && !named.iter().any(|a| a.strip_prefix("--diff-filter=").is_some_and(|f| !f.contains('M')))
                && (wanted.is_empty() || wanted.iter().any(|w| {
                    let w = w.trim_end_matches('/');
                    w == "." || n.path == w || n.path.strip_prefix(w).is_some_and(|rest| rest.starts_with('/'))
                }))
        }).filter_map(|n| Some((n.path.as_str(), n.commit.as_deref()?))).collect::<Vec<_>>();
        if dirty.is_empty() {
            return Ok(out);
        }
        if fingerprint {
            let mut hash = Sha256::new();
            hash.update(&out);
            hash.update(format!("{dirty:?}"));
            return Ok(format!("sha256:{:x}", hash.finalize()).into_bytes());
        }
        let nul = named.contains(&"-z");
        if named.contains(&"--numstat") && nul {
            return Ok(insert(numstat_rows(&out), &dirty, |p| format!("0\t0\t{p}\0")));
        }
        if named.contains(&"--name-only") {
            let end = if nul { 0 } else { b'\n' };
            let rows = out.split_inclusive(|b| *b == end).map(|r| (r[..r.len() - 1].to_vec(), r.to_vec())).collect();
            return Ok(insert(rows, &dirty, |p| format!("{p}{}", end as char)));
        }
        if named.iter().any(|a| ["--stat", "--raw", "--name-status", "--shortstat", "--summary", "--numstat"].contains(a)) {
            return Err(unknown("a repository inside it has changes"));
        }
        let octal = self.settings.get("core.quotepath").is_none_or(|v| ["true", "yes", "on", "1"].contains(&v.to_ascii_lowercase().as_str()));
        nested_patch(&out, &dirty, octal)
    }
}

/// The hash and size named by a Git LFS pointer in its one canonical form.
fn pointer(body: &[u8]) -> Option<(String, u64)> {
    let rest = std::str::from_utf8(body).ok()?.strip_prefix("version https://git-lfs.github.com/spec/v1\noid sha256:")?;
    let (hash, size) = rest.strip_suffix('\n')?.split_once("\nsize ")?;
    let number = size.parse::<u64>().ok()?;
    (hash.len() == 64 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) && number.to_string() == size)
        .then(|| (hash.to_owned(), number))
}
/// What tells that a file is still the one that was read.
#[derive(Clone, PartialEq)]
struct Seen {
    size: u64,
    modified: SystemTime,
    #[cfg(unix)]
    changed: (i64, i64),
}
impl Seen {
    fn of(path: &Path) -> Option<Self> {
        let meta = std::fs::symlink_metadata(path).ok().filter(|m| m.is_file())?;
        Some(Self {
            size: meta.len(),
            modified: meta.modified().ok()?,
            #[cfg(unix)]
            changed: (std::os::unix::fs::MetadataExt::ctime(&meta), std::os::unix::fs::MetadataExt::ctime_nsec(&meta)),
        })
    }
}
/// What a comparison with a pointer said.
#[derive(Clone, Copy)]
enum Compared {
    Same,
    Other,
    /// It ran out of time: when that was, and how much it had.
    Unfinished(Instant, Duration),
}
/// A large file is not read again while its size, date and pointer stay.
static KNOWN: Mutex<BTreeMap<PathBuf, (String, Seen, Compared)>> = Mutex::new(BTreeMap::new());
fn remember(path: &Path, hash: &str, seen: &Seen, compared: Compared) {
    let mut known = KNOWN.lock().unwrap_or_else(|e| e.into_inner());
    // When it is full the new ones are left out: with more files than fit,
    // emptying it would mean reading all of them each time.
    if known.len() < 10_000 || known.contains_key(path) {
        known.insert(path.to_owned(), (hash.to_owned(), seen.clone(), compared));
    }
}
/// The file as it was seen, when its content has this hash and size. Without
/// an answer before `until` it does not count as the same.
fn file_is(path: &Path, hash: &str, size: u64, until: Instant) -> ProjectsResult<Option<Seen>> {
    let had = left(until);
    let Some(seen) = Seen::of(path).filter(|s| s.size == size) else { return Ok(None) };
    if let Some((of, then, same)) = KNOWN.lock().unwrap_or_else(|e| e.into_inner()).get(path) {
        if of == hash && *then == seen {
            match same {
                Compared::Same => return Ok(Some(seen)),
                Compared::Other => return Ok(None),
                // The same time would not be enough now either.
                Compared::Unfinished(at, before) if at.elapsed().as_secs() < 600 && had <= *before * 2 => return Ok(None),
                Compared::Unfinished(..) => {}
            }
        }
    }
    let Ok(mut file) = File::open(path) else { return Ok(None) };
    let (mut sum, mut total) = (Sha256::new(), 0);
    let mut buffer = vec![0u8; 1 << 20];
    loop {
        crate::read_scope::check()?;
        if Instant::now() >= until {
            remember(path, hash, &seen, Compared::Unfinished(Instant::now(), had));
            return Ok(None);
        }
        match file.read(&mut buffer) {
            Ok(0) => break,
            Ok(n) => {
                sum.update(&buffer[..n]);
                total += n as u64;
            }
            Err(e) if e.kind() == ErrorKind::Interrupted => {}
            Err(_) => return Ok(None),
        }
    }
    if Seen::of(path).as_ref() != Some(&seen) {
        return Ok(None);
    }
    let same = total == size && format!("{:x}", sum.finalize()) == hash;
    // Two edits close together can leave the same date, so a file that has
    // just changed is not remembered.
    if seen.modified.elapsed().is_ok_and(|age| age.as_secs() > 3) {
        remember(path, hash, &seen, if same { Compared::Same } else { Compared::Other });
    }
    Ok(same.then_some(seen))
}

/// Rows with their path, in Git's order, and the missing ones put in place.
type Rows = Vec<(Vec<u8>, Vec<u8>)>;
fn insert(mut rows: Rows, dirty: &[(&str, &str)], row: impl Fn(&str) -> String) -> Vec<u8> {
    for (path, _) in dirty {
        if !rows.iter().any(|(p, _)| p == path.as_bytes()) {
            let at = rows.iter().position(|(p, _)| p.as_slice() > path.as_bytes()).unwrap_or(rows.len());
            rows.insert(at, (path.as_bytes().to_vec(), row(path).into_bytes()));
        }
    }
    rows.into_iter().flat_map(|(_, row)| row).collect()
}
fn numstat_rows(raw: &[u8]) -> Rows {
    let mut rows = vec![];
    let mut parts = raw.split_inclusive(|b| *b == 0);
    while let Some(part) = parts.next() {
        let mut row = part.to_vec();
        let name = part.splitn(3, |b| *b == b'\t').nth(2).unwrap_or_default();
        let mut path = name.strip_suffix(b"\0").unwrap_or(name).to_vec();
        if path.is_empty() {
            // A rename: the old and the new name follow.
            row.extend_from_slice(parts.next().unwrap_or_default());
            let new = parts.next().unwrap_or_default();
            row.extend_from_slice(new);
            path = new.strip_suffix(b"\0").unwrap_or(new).to_vec();
        }
        rows.push((path, row));
    }
    rows
}

/// Adds what `--ignore-submodules=dirty` leaves out of a status.
fn nested_status(raw: &[u8], nested: &[Nested], two: bool, end: u8) -> ProjectsResult<Vec<u8>> {
    struct Row { path: Vec<u8>, change: bool, text: Vec<u8> }
    let mut rows = vec![];
    let mut parts = raw.split(|b| *b == end).filter(|r| !r.is_empty());
    while let Some(part) = parts.next() {
        let bad = || unknown("its status is not readable");
        let (path, change, origin) = if two {
            let fields = match part[0] { b'1' => 9, b'2' => 10, b'u' => 11, _ => 2 };
            let path = part.splitn(fields, |b| *b == b' ').nth(fields - 1).ok_or_else(bad)?;
            (path, fields == 9 || fields == 10, part[0] == b'2')
        } else {
            let origin = end == 0 && part[..part.len().min(2)].iter().any(|b| b"RC".contains(b));
            (part.get(3..).ok_or_else(bad)?, !part.starts_with(b"??") && !part.starts_with(b"!!"), origin)
        };
        let mut text = part.to_vec();
        if origin {
            text.push(end);
            text.extend_from_slice(parts.next().ok_or_else(bad)?);
        }
        rows.push(Row { path: path.to_vec(), change, text });
    }
    for n in nested {
        let (m, u) = (if n.modified { 'M' } else { '.' }, if n.untracked { 'U' } else { '.' });
        let clean = if two { b'.' } else { b' ' };
        // The two status letters: `1 XY` or `XY`.
        let y = if two { 3 } else { 1 };
        let at = rows.iter().position(|r| r.change && r.path == n.path.as_bytes());
        if n.hidden() {
            if let Some(at) = at {
                rows[at].text[y] = clean;
                if rows[at].text[y - 1] == clean {
                    rows.remove(at);
                }
            }
        } else if n.modified || n.untracked {
            if let Some(at) = at {
                if rows[at].text[y] == clean {
                    rows[at].text[y] = b'M';
                }
                if two && rows[at].text.get(5) == Some(&b'S') {
                    rows[at].text[7] = m as u8;
                    rows[at].text[8] = u as u8;
                }
            } else if !rows.iter().any(|r| r.path == n.path.as_bytes()) {
                let text = if two {
                    format!("1 .M S.{m}{u} 160000 160000 160000 {0} {0} {1}", n.index, n.path)
                } else {
                    format!(" M {}", n.path)
                };
                let at = rows.iter().position(|r| !r.change || r.path.as_slice() > n.path.as_bytes()).unwrap_or(rows.len());
                rows.insert(at, Row { path: n.path.as_bytes().to_vec(), change: true, text: text.into_bytes() });
            }
        }
    }
    Ok(rows.into_iter().flat_map(|mut r| { r.text.push(end); r.text }).collect())
}

/// A name as Git prints it in a patch.
fn quoted(prefix: &str, path: &str, octal: bool) -> String {
    let mut out = format!("{prefix}{path}");
    if path.bytes().any(|b| b < 0x20 || b == 0x7f || b == b'"' || b == b'\\' || octal && b >= 0x80) {
        let mut bytes = format!("\"{prefix}").into_bytes();
        for b in path.bytes() {
            match b {
                b'"' | b'\\' => bytes.extend([b'\\', b]),
                0x07..=0x0d => bytes.extend([b'\\', b"abtnvfr"[usize::from(b - 7)]]),
                _ if b < 0x20 || b == 0x7f || octal && b >= 0x80 => bytes.extend(format!("\\{b:03o}").bytes()),
                _ => bytes.push(b),
            }
        }
        bytes.push(b'"');
        out = String::from_utf8_lossy(&bytes).into_owned();
    }
    out
}
fn unquoted(name: &[u8]) -> Option<Vec<u8>> {
    let Some(inner) = name.strip_prefix(b"\"") else { return Some(name.to_vec()) };
    let inner = inner.strip_suffix(b"\"")?;
    let mut out = vec![];
    let mut i = 0;
    while i < inner.len() {
        if inner[i] != b'\\' {
            out.push(inner[i]);
            i += 1;
            continue;
        }
        let c = *inner.get(i + 1)?;
        if let Some(at) = b"abtnvfr".iter().position(|x| *x == c) {
            out.push(at as u8 + 7);
            i += 2;
        } else if c.is_ascii_digit() {
            let digits = std::str::from_utf8(inner.get(i + 1..i + 4)?).ok()?;
            out.push(u8::from_str_radix(digits, 8).ok()?);
            i += 4;
        } else {
            out.push(c);
            i += 2;
        }
    }
    Some(out)
}
/// The new name of the file a `diff --git` part is about.
fn patch_path(part: &[u8]) -> Option<Vec<u8>> {
    let mut lines = part.split(|b| *b == b'\n');
    let head = lines.next()?.strip_prefix(b"diff --git ")?;
    for line in lines.take_while(|l| !l.starts_with(b"@@") && !l.starts_with(b"GIT binary")) {
        if let Some(name) = line.strip_prefix(b"rename to ").or_else(|| line.strip_prefix(b"copy to ")) {
            return unquoted(name);
        }
    }
    // Without a rename both names are the same: `a/NAME b/NAME`.
    let middle = head.len() / 2;
    if head.get(middle) != Some(&b' ') {
        return None;
    }
    let (a, b) = (unquoted(&head[..middle])?, unquoted(&head[middle + 1..])?);
    let b = b.strip_prefix(b"b/")?.to_vec();
    (a.strip_prefix(b"a/")? == b.as_slice()).then_some(b)
}
fn nested_patch(raw: &[u8], dirty: &[(&str, &str)], octal: bool) -> ProjectsResult<Vec<u8>> {
    const START: &[u8] = b"diff --git ";
    let mut parts: Vec<Vec<u8>> = vec![vec![]];
    for line in raw.split_inclusive(|b| *b == b'\n') {
        if line.starts_with(START) {
            parts.push(vec![]);
        }
        if let Some(part) = parts.last_mut() {
            part.extend_from_slice(line);
        }
    }
    // What comes before the first part (files in conflict) stays first.
    let first = parts.remove(0);
    let mut rows = vec![];
    for mut part in parts {
        let path = patch_path(&part).ok_or_else(|| unknown("its changes are not readable"))?;
        if let Some((_, commit)) = dirty.iter().find(|(p, _)| p.as_bytes() == path) {
            let line = format!("\n+Subproject commit {commit}\n").into_bytes();
            if let Some(at) = part.windows(line.len()).position(|w| w == line) {
                let end = at + line.len() - 1;
                part.splice(end..end, *b"-dirty");
            }
        }
        rows.push((path, part));
    }
    let commits = dirty.iter().copied().collect::<BTreeMap<_, _>>();
    let mut out = first;
    out.extend(insert(rows, dirty, |path| {
        let (a, b, commit) = (quoted("a/", path, octal), quoted("b/", path, octal), commits[path]);
        let tab = if path.contains(' ') { "\t" } else { "" };
        format!("diff --git {a} {b}\n--- {a}{tab}\n+++ {b}{tab}\n@@ -1 +1 @@\n-Subproject commit {commit}\n+Subproject commit {commit}-dirty\n")
    }));
    Ok(out)
}

#[cfg(test)]
#[path = "git_private_unit_tests.rs"]
mod tests;
