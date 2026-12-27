//! `GET workspaces/[workspaceId]/pull-requests/[number]/files`: the bounded,
//! paginated pull request file statistics (`readCodevalanchePullRequestFileStats`,
//! `prFileStats.ts`). One 30 second budget covers the metadata read, every page
//! and the final identity fence; a subset is published only after that fence
//! held. The runner and the clock are ports so a scripted run reproduces the
//! recorded Node answers call for call.
use crate::pr_reply::{FileChanges, FileCounts, FileReport};
use codevalanche_github::{
    args::files_args,
    error::{classify_failure, CommandResult},
    model, GithubError,
};
use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashSet;

pub const BUDGET_MS: f64 = 30_000.0;
pub const FINAL_RESERVE_MS: f64 = 5_000.0;
pub const OUTPUT_LIMIT: f64 = 8.0 * 1024.0 * 1024.0;
pub const MAX_PAGES: u64 = 30;
const SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// What one `gh` run answered.
pub struct Run {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    /// The raw stdout byte count before redaction, when the runner captured it.
    pub stdout_bytes: Option<f64>,
}

/// A `gh` run that threw. `stdout_bytes` is the receipt of what the child had
/// written; only a receipt makes the bytes accountable.
#[derive(Default)]
pub struct Failure {
    pub error: Option<GithubError>,
    pub stdout_bytes: Option<f64>,
    pub timed_out: bool,
    pub output_exceeded: bool,
    /// `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`.
    pub buffer_code: bool,
}

pub trait StatsGh {
    fn run(
        &mut self,
        args: &[String],
        repository: Option<&str>,
        timeout_ms: f64,
        max_buffer: f64,
        deadline_at: f64,
    ) -> Result<Run, Failure>;
}

/// The errors the read distinguishes by class (`instanceof`); the rest are
/// plain `CodevalanchePullRequestError`s.
enum Stop {
    Budget,
    Output,
    Unaccounted(GithubError),
    Error(GithubError),
}
impl Stop {
    fn into_error(self) -> GithubError {
        match self {
            Stop::Budget => GithubError::new(
                "provider_unavailable",
                "The bounded pull request statistics read did not finish in time.",
            ),
            Stop::Output => GithubError::new(
                "provider_unavailable",
                "The pull request statistics output exceeded its cumulative byte budget.",
            ),
            Stop::Unaccounted(error) => GithubError::new(
                &error.code,
                "The PR command ended before its complete output could be accounted.",
            ),
            Stop::Error(error) => error,
        }
    }
}
type Step<T> = std::result::Result<T, Stop>;

fn invalid_files() -> GithubError {
    GithubError::payload("The PR file statistics payload was invalid")
}
fn snapshot_changed() -> GithubError {
    GithubError::new(
        "snapshot_changed",
        "The pull request repository, revisions or source totals changed during this read",
    )
}

fn safe_count(value: &Value) -> Option<f64> {
    let n = value.as_f64().filter(|_| value.is_number())?;
    (n.fract() == 0.0 && n.abs() <= SAFE_INTEGER && n >= 0.0).then_some(n)
}

/// `repositoryFromDetail`: `owner/repo` of the pull request's own URL.
fn repository_from_detail(detail: &Value, number: u64) -> std::result::Result<String, GithubError> {
    let url = detail["url"].as_str().ok_or_else(invalid_files)?;
    let url = url::Url::parse(url).map_err(|_| invalid_files())?;
    let pattern = Regex::new(
        r"^/([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)/([A-Za-z0-9._-]{1,100})/pull/([1-9][0-9]{0,9})/?$",
    )
    .expect("static pattern");
    let matched = pattern.captures(url.path());
    let clean = url.scheme() == "https"
        && url.host_str() == Some("github.com")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none_or(str::is_empty)
        && url.fragment().is_none_or(str::is_empty);
    let Some(matched) = matched.filter(|m| clean && &m[2] != "." && &m[2] != "..") else {
        return Err(invalid_files());
    };
    if detail["number"].as_u64() != Some(number) || matched[3].parse::<u64>().ok() != Some(number) {
        return Err(snapshot_changed());
    }
    Ok(format!("{}/{}", &matched[1], &matched[2]).to_lowercase())
}

fn valid_path(value: &Value) -> Option<&str> {
    let text = value.as_str()?;
    let drive = text.len() >= 3
        && text.as_bytes()[0].is_ascii_alphabetic()
        && text.as_bytes()[1] == b':'
        && text.as_bytes()[2] == b'/';
    (!text.is_empty()
        && !text.contains('\0')
        && !text.starts_with('/')
        && !drive
        && text.split('/').all(|part| !part.is_empty() && part != "." && part != ".."))
    .then_some(text)
}

struct File {
    path: String,
    origin: Option<String>,
    added: f64,
    deleted: f64,
}
fn parse_file(value: &Value) -> std::result::Result<File, GithubError> {
    let row = value.as_object().ok_or_else(invalid_files)?;
    let path = row.get("filename").and_then(valid_path);
    let added = row.get("additions").and_then(safe_count);
    let deleted = row.get("deletions").and_then(safe_count);
    let (Some(path), Some(added), Some(deleted)) = (path, added, deleted) else {
        return Err(invalid_files());
    };
    if row.get("previous_filename").is_some_and(|previous| valid_path(previous).is_none()) {
        return Err(invalid_files());
    }
    Ok(File {
        path: path.to_owned(),
        origin: row.get("previous_filename").and_then(Value::as_str).map(str::to_owned),
        added,
        deleted,
    })
}

struct Reader<'a> {
    gh: &'a mut dyn StatsGh,
    now: &'a mut dyn FnMut() -> f64,
    bytes: f64,
}

impl Reader<'_> {
    /// The `read` closure: one `gh` call under its command deadline.
    fn read(&mut self, args: &[String], repository: Option<&str>, command_deadline: f64) -> Step<Value> {
        let timeout_ms = command_deadline - (self.now)();
        let max_buffer = OUTPUT_LIMIT - self.bytes;
        if timeout_ms <= 0.0 {
            return Err(Stop::Budget);
        }
        if max_buffer <= 0.0 {
            return Err(Stop::Output);
        }
        let result = match self.gh.run(args, repository, timeout_ms, max_buffer, command_deadline) {
            Ok(result) => result,
            Err(failure) => {
                let receipt = failure.stdout_bytes.filter(|r| r.fract() == 0.0 && r.abs() <= SAFE_INTEGER && *r >= 0.0);
                if let Some(receipt) = receipt {
                    self.bytes += receipt;
                    if self.bytes > OUTPUT_LIMIT {
                        return Err(Stop::Output);
                    }
                }
                if receipt.is_some() && failure.timed_out && !failure.output_exceeded && !failure.buffer_code {
                    return Err(Stop::Budget);
                }
                let error = failure
                    .error
                    .unwrap_or_else(|| GithubError::new("provider_unavailable", "gh could not be run"));
                return Err(Stop::Unaccounted(error));
            }
        };
        let stdout_bytes = result.stdout_bytes.unwrap_or(result.stdout.len() as f64);
        if !(stdout_bytes.fract() == 0.0 && stdout_bytes.abs() <= SAFE_INTEGER) || stdout_bytes < 0.0 {
            return Err(Stop::Error(invalid_files()));
        }
        self.bytes += stdout_bytes;
        if self.bytes > OUTPUT_LIMIT {
            return Err(Stop::Output);
        }
        if (self.now)() >= command_deadline {
            return Err(Stop::Budget);
        }
        if result.exit_code != 0 {
            return Err(Stop::Error(classify_failure(&CommandResult {
                exit_code: result.exit_code,
                stdout: result.stdout,
                stderr: result.stderr,
            })));
        }
        let payload: Value = serde_json::from_str(&result.stdout)
            .map_err(|_| Stop::Error(GithubError::payload("The PR statistics response was not valid JSON")))?;
        if (self.now)() >= command_deadline {
            return Err(Stop::Budget);
        }
        Ok(payload)
    }
}

/// The detail a view read mapped, as the integers the read compares.
struct Detail {
    value: Value,
}
impl Detail {
    fn count(&self, key: &str) -> f64 {
        self.value[key].as_f64().unwrap_or(0.0)
    }
    fn text(&self, key: &str) -> &str {
        self.value[key].as_str().unwrap_or("")
    }
    fn identity(&self, repository: &str) -> (String, f64, String, String, f64, f64, f64) {
        (
            repository.to_owned(),
            self.count("number"),
            self.text("baseSha").to_owned(),
            self.text("headSha").to_owned(),
            self.count("additions"),
            self.count("deletions"),
            self.count("changedFiles"),
        )
    }
}
fn detail(payload: &Value) -> Step<Detail> {
    model::detail(payload).map(|value| Detail { value }).map_err(Stop::Error)
}

/// `readCodevalanchePullRequestFileStats`. `budget_ms` is a test seam that can
/// shorten, never raise, the 30 second read.
pub fn read(
    number: u64,
    expected_head: &str,
    expected_base: &str,
    budget_ms: Option<f64>,
    now: &mut dyn FnMut() -> f64,
    gh: &mut dyn StatsGh,
) -> std::result::Result<Value, GithubError> {
    report(number, expected_head, expected_base, budget_ms, now, gh).map(|stats| json!(stats))
}

pub(crate) fn report(
    number: u64,
    expected_head: &str,
    expected_base: &str,
    budget_ms: Option<f64>,
    now: &mut dyn FnMut() -> f64,
    gh: &mut dyn StatsGh,
) -> std::result::Result<FileReport, GithubError> {
    match read_stats(number, expected_head, expected_base, budget_ms, now, gh) {
        Ok(stats) => Ok(stats),
        Err(stop) => Err(stop.into_error()),
    }
}

fn read_stats(
    number: u64,
    expected_head: &str,
    expected_base: &str,
    budget_ms: Option<f64>,
    now: &mut dyn FnMut() -> f64,
    gh: &mut dyn StatsGh,
) -> Step<FileReport> {
    // `Math.min(30000, Math.max(1, budgetMs ?? 30000))`; NaN stays NaN.
    let budget = BUDGET_MS.min(budget_ms.unwrap_or(BUDGET_MS).max(1.0));
    let deadline = now() + budget;
    let page_deadline = deadline - FINAL_RESERVE_MS;
    let base = model::normalize_oid(&json!(expected_base));
    let head = model::normalize_oid(&json!(expected_head));
    let (Some(expected_base), Some(expected_head)) = (base, head) else {
        return Err(Stop::Error(GithubError::request("Both expected full object IDs are required")));
    };
    if number == 0 || number > 9_999_999_999 {
        return Err(Stop::Error(GithubError::request(
            "PR number or file page is outside the bounded read shape",
        )));
    }
    let view_args = model::view_args(&json!(number)).map_err(Stop::Error)?;
    let mut reader = Reader { gh, now, bytes: 0.0 };
    let initial = detail(&reader.read(&view_args, None, deadline)?)?;
    let repository = repository_from_detail(&initial.value, number).map_err(Stop::Error)?;
    if initial.text("baseSha") != expected_base || initial.text("headSha") != expected_head {
        return Err(Stop::Error(snapshot_changed()));
    }
    let initial_key = initial.identity(&repository);
    let declared_files = initial.count("changedFiles");
    let mut files: Vec<File> = Vec::new();
    let mut paths: HashSet<String> = HashSet::new();
    let mut partial_reason: Option<&'static str> = None;
    let mut page_failure: Option<Stop> = None;
    let (mut added, mut deleted) = (0.0_f64, 0.0_f64);
    let mut page = 1_u64;
    while (files.len() as f64) < declared_files && page <= MAX_PAGES {
        if (reader.now)() >= page_deadline {
            partial_reason = Some("budget_exceeded");
            page_failure = Some(Stop::Budget);
            break;
        }
        let args = files_args(number, page).map_err(Stop::Error)?;
        let payload = match reader.read(&args, Some(&repository), page_deadline) {
            Ok(payload) => payload,
            Err(stop) => {
                let terminal = match &stop {
                    Stop::Output | Stop::Unaccounted(_) => true,
                    Stop::Error(error) => error.code == "payload_invalid",
                    Stop::Budget => false,
                };
                if terminal {
                    return Err(stop);
                }
                let budget = matches!(stop, Stop::Budget) || (reader.now)() >= page_deadline;
                partial_reason = Some(if budget { "budget_exceeded" } else { "pagination_failed" });
                page_failure = Some(stop);
                break;
            }
        };
        let rows = payload.as_array().filter(|rows| rows.len() <= 100).ok_or_else(|| Stop::Error(invalid_files()))?;
        for row in rows {
            let file = parse_file(row).map_err(Stop::Error)?;
            if !paths.insert(file.path.clone()) {
                return Err(Stop::Error(invalid_files()));
            }
            added += file.added;
            deleted += file.deleted;
            files.push(file);
            if added > SAFE_INTEGER || deleted > SAFE_INTEGER || (files.len() as f64) > declared_files {
                return Err(Stop::Error(invalid_files()));
            }
        }
        if rows.len() < 100 {
            break;
        }
        page += 1;
    }
    // A subset is publishable only after this independent read succeeds.
    let last = detail(&reader.read(&view_args, Some(&repository), deadline)?)?;
    if (reader.now)() >= deadline {
        return Err(Stop::Budget);
    }
    let last_repository = repository_from_detail(&last.value, number).map_err(Stop::Error)?;
    if last.identity(&last_repository) != initial_key {
        return Err(Stop::Error(snapshot_changed()));
    }
    if files.is_empty() {
        if let Some(failure) = page_failure {
            return Err(failure);
        }
    }
    if partial_reason.is_none() && (files.len() as f64) < declared_files {
        partial_reason = Some(if files.len() == 3000 { "provider_limit" } else { "incomplete_files" });
    }
    if partial_reason.is_none() && (added != initial.count("additions") || deleted != initial.count("deletions")) {
        partial_reason = Some("totals_mismatch");
    }
    if (reader.now)() >= deadline {
        return Err(Stop::Budget);
    }
    Ok(FileReport {
        repository,
        base: expected_base,
        head: expected_head,
        totals: FileCounts {
            added: initial.count("additions") as u64,
            deleted: initial.count("deletions") as u64,
        },
        expected: declared_files as u64,
        files: files.into_iter().map(|file| FileChanges {
            path: file.path,
            origin: file.origin,
            added: file.added as u64,
            deleted: file.deleted as u64,
        }).collect(),
        completeness: if partial_reason.is_some() { "partial" } else { "complete" },
        reason: partial_reason,
    })
}
