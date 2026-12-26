//! The app repeats a turn's own new or changed tests, twice, away from the
//! person's folder: on the code from before the turn and on the code after it
//! (1.1.89.3). Both copies come from the turn's saved snapshot. The project
//! folder is only read, for its installed packages.
//!
//! The answer says what was seen and no more:
//! - `Fixed`: the named test failed an assertion on the old code and passes on
//!   the new code;
//! - `PassesOnBoth`: the turn's new test passes on the old code too;
//! - `None`: anything else (it could not run, an import failed, a crash
//!   instead of a failed assertion, a link, a project over the limits).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use codevalanche_fs_journal::atomic::{copy_to_staging, write_scratch_file};
use codevalanche_fs_journal::turn::contents::{ImageSide, TurnContents, TurnEntryKind};
use codevalanche_fs_journal::turn::{TurnRecord, TurnStatus, TurnStore};
use codevalanche_projects::files::is_protected_path;
use codevalanche_projects::test_changes::is_test_file;

use crate::check_runner::{run, CheckSpec};

#[path = "recheck_scope.rs"]
pub mod scope;

const MAX_FILE: u64 = 64 * 1024 * 1024;
const MAX_BYTES: u64 = 300 * 1024 * 1024;
const MAX_FILES: usize = 20_000;
/// More changed test files than this is a migration, not one repaired problem.
const MAX_TESTS: usize = 12;
/// One test run. Two runs, or three when packages had to be copied.
const RUN_LIMIT: Duration = Duration::from_secs(45);
const COPY_LIMIT: Duration = Duration::from_secs(45);
const MAX_OUTPUT: u64 = 4 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RecheckVerdict {
    Fixed,
    PassesOnBoth,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Recheck {
    pub verdict: RecheckVerdict,
    /// The tests' own names, in the order they ran. Never empty.
    pub tests: Vec<String>,
}

fn portable(path: &Path) -> Option<String> {
    path.to_str().map(|p| p.replace('\\', "/"))
}

/// Files that belong to the check, so both copies get their new version.
fn check_side(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.contains(".test.") || name.contains(".spec.") || name == "conftest.py" || is_test_file(path)
        || path.split('/').rev().skip(1)
            .any(|part| matches!(part, "test" | "tests" | "__tests__" | "__snapshots__"))
}

/// The tools whose reports are read here.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Runner {
    Node,
    Vitest,
    Pytest,
}

impl Runner {
    /// The tool a test file names itself; one that names none is left alone.
    fn of(path: &str, text: &str) -> Option<Self> {
        if path.ends_with(".py") {
            return Some(Self::Pytest);
        }
        let imports = |name: &str| text.contains(&format!("'{name}'")) || text.contains(&format!("\"{name}\""));
        match (imports("node:test"), imports("vitest")) {
            (true, false) => Some(Self::Node),
            (false, true) => Some(Self::Vitest),
            _ => None,
        }
    }
}

struct Plan {
    runner: Runner,
    files: Vec<String>,
    /// The changed test files as they were, to tell a new test from an old one.
    old_tests: String,
}

impl Plan {
    /// Whether the test was there before the turn. pytest adds a case's values
    /// to the name: `test_send[2]`.
    fn had(&self, name: &str) -> bool {
        let name = match self.runner {
            Runner::Pytest => name.split('[').next().unwrap_or(name),
            _ => name,
        };
        self.old_tests.contains(name)
    }
}

/// Of the changed test files, those the agent's own commands already ran. They
/// must all be written for the same tool.
fn plan(contents: &TurnContents<'_>, approved: impl Fn(Runner, &str) -> bool) -> Option<Plan> {
    let (mut files, mut old_tests, mut code, mut runner) = (Vec::new(), String::new(), false, None);
    for (index, entry) in contents.descriptions().ok()?.into_iter().enumerate() {
        let path = portable(&entry.change.path)?;
        if !check_side(&path) {
            code |= entry.before.iter().chain(&entry.after).any(|s| s.kind == TurnEntryKind::File);
            continue;
        }
        if !is_test_file(&path) {
            continue;
        }
        if let Some(bytes) = contents.before(index).ok()?.and_then(|side| side.bytes) {
            old_tests.push_str(&String::from_utf8_lossy(&bytes));
        }
        if entry.after.is_some() {
            let bytes = contents.after(index).ok()??.bytes?;
            let named = Runner::of(&path, &String::from_utf8(bytes).ok()?)?;
            if !approved(named, &path) {
                continue;
            }
            if *runner.get_or_insert(named) != named {
                return None;
            }
            files.push(path);
        }
    }
    (code && !files.is_empty() && files.len() <= MAX_TESTS)
        .then_some(Plan { runner: runner?, files, old_tests })
}

/// One test's row in TAP: whether it passed, and for a failure whether an
/// assertion failed (a missing import or a crash shows nothing about the problem).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Row {
    Passed,
    Asserted,
    Broke,
}

/// Rows in the order they ran. `None` when two tests share a name.
fn rows(tap: &str) -> Option<Vec<(String, Row)>> {
    let mut out: Vec<(String, Row, bool)> = Vec::new();
    let mut detail = false;
    for line in tap.lines() {
        let line = line.trim();
        if detail {
            if line == "..." {
                detail = false;
            } else if let Some(row) = out.last_mut() {
                match line {
                    "type: 'suite'" => row.2 = true,
                    "code: 'ERR_ASSERTION'" if row.1 == Row::Broke => row.1 = Row::Asserted,
                    _ => {}
                }
            }
            continue;
        }
        if line == "---" {
            detail = true;
            continue;
        }
        let (row, rest) = match (line.strip_prefix("ok "), line.strip_prefix("not ok ")) {
            (Some(rest), _) => (Row::Passed, rest),
            (_, Some(rest)) => (Row::Broke, rest),
            _ => continue,
        };
        let Some((number, name)) = rest.split_once(" - ") else { continue };
        if number.is_empty() || !number.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let (name, directive) = name.rsplit_once(" # ").unwrap_or((name, ""));
        let skipped = ["SKIP", "TODO"].iter().any(|d| directive.to_ascii_uppercase().starts_with(d));
        out.push((name.replace("\\#", "#"), row, skipped));
    }
    let rows: Vec<_> = out.into_iter().filter(|r| !r.2).map(|r| (r.0, r.1)).collect();
    distinct(rows)
}

fn distinct(rows: Vec<(String, Row)>) -> Option<Vec<(String, Row)>> {
    let names: std::collections::BTreeSet<_> = rows.iter().map(|r| &r.0).collect();
    (names.len() == rows.len()).then_some(rows)
}

/// Vitest's JSON report. `None` also when a file could not be loaded.
fn vitest_rows(report: &str) -> Option<Vec<(String, Row)>> {
    let report: serde_json::Value = serde_json::from_str(report).ok()?;
    let mut out = Vec::new();
    for file in report["testResults"].as_array()? {
        let tests = file["assertionResults"].as_array()?;
        if file["status"] != "passed" && !tests.iter().any(|test| test["status"] == "failed") {
            return None;
        }
        for test in tests {
            let row = match test["status"].as_str()? {
                "passed" => Row::Passed,
                "failed" => {
                    let why = test["failureMessages"].as_array()?;
                    let asserted = !why.is_empty() && why.iter()
                        .all(|text| text.as_str().is_some_and(|text| text.starts_with("AssertionError")));
                    if asserted { Row::Asserted } else { Row::Broke }
                }
                _ => continue, // skipped or still to be written
            };
            out.push((test["title"].as_str()?.to_string(), row));
        }
    }
    distinct(out)
}

/// What `recheck_pytest.py` wrote.
fn pytest_rows(report: &str) -> Option<Vec<(String, Row)>> {
    let rows: Vec<(String, String)> = serde_json::from_str(report).ok()?;
    distinct(rows.into_iter().map(|(name, row)| (name, match row.as_str() {
        "passed" => Row::Passed,
        "asserted" => Row::Asserted,
        _ => Row::Broke,
    })).collect())
}

/// The Python a virtual environment was made from, and its packages. Run
/// with a copy of those packages, it cannot change the person's own.
fn python_of(root: &Path) -> Option<(String, PathBuf)> {
    let venv = [".venv", "venv"].map(|name| root.join(name)).into_iter()
        .find(|dir| dir.join("pyvenv.cfg").is_file())?;
    let config = std::fs::read_to_string(venv.join("pyvenv.cfg")).ok()?;
    let home = config.lines().filter_map(|line| line.split_once('='))
        .find(|(name, _)| name.trim() == "home").map(|(_, value)| PathBuf::from(value.trim()))?;
    let python = home.join(if cfg!(windows) { "python.exe" } else { "python3" });
    if !home.is_absolute() || !python.is_file() {
        return None;
    }
    let packages = if cfg!(windows) {
        venv.join("Lib/site-packages")
    } else {
        std::fs::read_dir(venv.join("lib")).ok()?.flatten()
            .map(|dir| dir.path().join("site-packages")).find(|dir| dir.is_dir())?
    };
    let python = portable(&python)?;
    let plain = !python.contains(['"', '$', '`', '%', '!']) && !python.chars().any(char::is_control);
    (plain && packages.join("pytest").is_dir()).then_some((python, packages))
}

fn judge(had: impl Fn(&str) -> bool, old: &[(String, Row)], new: &[(String, Row)]) -> Option<Recheck> {
    if new.is_empty() || new.iter().any(|(_, row)| *row != Row::Passed) {
        return None;
    }
    let was: BTreeMap<_, _> = old.iter().map(|(name, row)| (name, *row)).collect();
    let named = |keep: &dyn Fn(&String) -> bool| -> Vec<String> {
        new.iter().map(|(name, _)| name).filter(|name| keep(name)).cloned().collect()
    };
    let fixed = named(&|name| was.get(name) == Some(&Row::Asserted));
    if !fixed.is_empty() {
        return Some(Recheck { verdict: RecheckVerdict::Fixed, tests: fixed });
    }
    if old.iter().any(|(_, row)| *row != Row::Passed) {
        return None;
    }
    let added = named(&|name| was.contains_key(name) && !had(name));
    (!added.is_empty()).then_some(Recheck { verdict: RecheckVerdict::PassesOnBoth, tests: added })
}

/// Installed packages, by content, so nothing a test writes reaches the
/// person's own. A linked package or a folder over the limits is refused.
fn copy_packages(from: &Path, to: &Path) -> Option<()> {
    let until = Instant::now() + COPY_LIMIT;
    let (mut files, mut bytes) = (0usize, 0u64);
    let mut left = vec![(from.to_path_buf(), to.to_path_buf())];
    if std::fs::symlink_metadata(from).ok()?.file_type().is_symlink() {
        return None;
    }
    while let Some((from, to)) = left.pop() {
        std::fs::create_dir(&to).ok()?;
        for entry in std::fs::read_dir(&from).ok()? {
            let entry = entry.ok()?;
            let name = entry.file_name();
            if name == ".bin" || name == ".cache" {
                continue;
            }
            let meta = entry.metadata().ok()?;
            let target = to.join(&name);
            if meta.is_dir() && !meta.file_type().is_symlink() {
                left.push((entry.path(), target));
            } else if meta.is_file() {
                files += 1;
                bytes += meta.len();
                if files > MAX_FILES || bytes > MAX_BYTES || Instant::now() >= until {
                    return None;
                }
                copy_to_staging(&entry.path(), &target).ok()?;
            } else {
                return None;
            }
        }
    }
    Some(())
}

struct Bench<'a> {
    scratch: &'a Path,
    env: Vec<(String, String)>,
    plan: &'a Plan,
    root: &'a Path,
    python: Option<String>,
}

impl Bench<'_> {
    fn run(&self, side: &str) -> Option<Vec<(String, Row)>> {
        let files = self.plan.files.iter().map(|f| format!(" \"{f}\"")).collect::<String>();
        let output_path = self.scratch.join(format!("{side}.log"));
        let report_path = self.scratch.join(format!("{side}.json"));
        let mut env = self.env.clone();
        let command = match self.plan.runner {
            Runner::Pytest => {
                let path = [self.scratch.join("report"), self.scratch.join(side).join("src"), self.scratch.join("site-packages")];
                let path = std::env::join_paths(path).ok()?.into_string().ok()?;
                env.extend([("PYTHONPATH".into(), path), ("PYTHONDONTWRITEBYTECODE".into(), "1".into()),
                    ("CODEVALANCHE_RECHECK_PROJECT".into(), self.root.to_str()?.into()),
                    ("CODEVALANCHE_RECHECK_REPORT".into(), report_path.to_str()?.into())]);
                format!("\"{}\" -s -m pytest -q -p recheck_pytest -p no:cacheprovider{files}", self.python.as_ref()?)
            }
            Runner::Node => format!("node --test --test-reporter=tap{files}"),
            Runner::Vitest => format!("node ../node_modules/vitest/vitest.mjs run --reporter=json --outputFile=../{side}.json{files}"),
        };
        let ran = run(&CheckSpec {
            cwd: self.scratch.join(side),
            command,
            timeout: RUN_LIMIT,
            env: Some(env),
            output_path: output_path.clone(),
        });
        let read = |path: &Path| {
            let small = std::fs::metadata(path).ok()?.len() <= MAX_OUTPUT;
            small.then(|| std::fs::read(path).ok()).flatten().map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
        };
        if ran.error.is_some() || !matches!(ran.exit_code, Some(0 | 1)) {
            return None;
        }
        let rows = match self.plan.runner {
            Runner::Node => rows(&read(&output_path)?)?,
            Runner::Vitest => vitest_rows(&read(&report_path)?)?,
            Runner::Pytest => pytest_rows(&read(&report_path)?)?,
        };
        let green = rows.iter().all(|(_, row)| *row == Row::Passed);
        (green == (ran.exit_code == Some(0))).then_some(rows)
    }
}

/// Removes the copies however the check ends. Never follows a link.
struct Scratch(PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Repeat the turn's tests. `root` is the folder the turn worked in; `home` is
/// the app's own folder where the copies live while the check runs. Only the
/// test files that `ran`, the agent's own commands, already ran are repeated.
pub fn recheck(store: &TurnStore, record: &TurnRecord, root: &Path, home: &Path, env: Vec<(String, String)>, ran: &[scope::Ran]) -> Option<Recheck> {
    if record.status != TurnStatus::Complete || !record.scope.is_empty()
        || !record.outside_changes.is_empty() || !record.undone_selection.is_empty() {
        return None;
    }
    let contents = store.open_contents(&record.id, MAX_FILE).ok()?;
    let changed: Vec<_> = record.changes.iter().map(|change| change.path.as_path()).collect();
    let plan = plan(&contents, |runner, file| scope::approved(ran, runner, file, root, &changed))?;
    std::fs::create_dir_all(home).ok()?;
    let scratch = Scratch(home.join(format!("{}-{}", std::process::id(), record.id)));
    std::fs::create_dir(&scratch.0).ok()?;
    let export = |side: &str, code: ImageSide| {
        contents.export(&scratch.0.join(side), MAX_FILES, MAX_BYTES, |path| {
            let path = portable(path)?;
            if is_protected_path(&path) { None }
            else if check_side(&path) { Some(ImageSide::After) }
            else { Some(code) }
        }).ok()
    };
    export("new", ImageSide::After)?;
    export("old", ImageSide::Before)?;
    let env = env.into_iter()
        .filter(|(name, _)| !["NODE_TEST_CONTEXT", "NODE_PATH"].iter().any(|n| name.eq_ignore_ascii_case(n))
            && !name.to_ascii_uppercase().starts_with("PYTHON") && !name.to_ascii_uppercase().starts_with("PYTEST"))
        .collect();
    let (python, packages, installed) = if plan.runner == Runner::Pytest {
        let (python, packages) = python_of(root)?;
        std::fs::create_dir(scratch.0.join("report")).ok()?;
        write_scratch_file(&scratch.0.join("report/recheck_pytest.py"), include_str!("recheck_pytest.py").as_bytes()).ok()?;
        (Some(python), packages, "site-packages")
    } else {
        (None, root.join("node_modules"), "node_modules")
    };
    let bench = Bench { scratch: &scratch.0, env, plan: &plan, root, python };
    let green = |rows: &Option<Vec<(String, Row)>>| rows.as_ref()
        .is_some_and(|rows| !rows.is_empty() && rows.iter().all(|(_, row)| *row == Row::Passed));
    // Vitest and pytest are themselves packages. Most small projects on Node's own runner
    // test without any: copy them only when needed.
    let mut new = match plan.runner {
        Runner::Node => bench.run("new"),
        Runner::Vitest | Runner::Pytest => None,
    };
    if !green(&new) {
        if !packages.is_dir() {
            return None;
        }
        copy_packages(&packages, &scratch.0.join(installed))?;
        new = bench.run("new");
    }
    if !green(&new) {
        return None;
    }
    judge(|name| plan.had(name), &bench.run("old")?, &new?)
}

#[cfg(test)]
#[path = "recheck_tests.rs"]
mod tests;
