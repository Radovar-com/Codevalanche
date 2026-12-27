//! Whether the Terminal can read one saved row of the ended sessions.
use super::super::validation::is_exact_utc_timestamp;
use super::{owner_stamp, Value, MAX_PATH_LENGTH, MAX_WORKSPACE_ID_LENGTH, SHELLS};

const MAX_OWNER_LABEL_LENGTH: usize = 48;
const MAX_OWNER_RUN_ID_LENGTH: usize = 64;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// The parts of a row that come from a file on disk. The Terminal refuses the
/// whole list over one bad row, so a damaged record is left out instead.
pub(crate) fn ended_row_readable(row: &Value) -> bool {
    let text = |value: &Value, max: usize| {
        value.as_str().is_some_and(|text| {
            !text.is_empty() && !text.contains('\0') && text.encode_utf16().count() <= max
        })
    };
    let owner = &row["owner"];
    let owner_text = |key: &str, max: usize| owner[key].is_null() || text(&owner[key], max);
    owner_stamp(Some(owner)).is_ok()
        && owner.as_object().is_some_and(|owner| owner.len() == 5)
        && owner_text("agentId", MAX_OWNER_LABEL_LENGTH)
        && owner_text("agentLabel", MAX_OWNER_LABEL_LENGTH)
        && owner_text("agentRunId", MAX_OWNER_RUN_ID_LENGTH)
        && row["shell"].as_str().is_some_and(|shell| SHELLS.contains(&shell))
        && text(&row["cwd"], MAX_PATH_LENGTH)
        && text(&row["workspaceRoot"], MAX_PATH_LENGTH)
        && (row["workspaceId"].is_null() || text(&row["workspaceId"], MAX_WORKSPACE_ID_LENGTH))
        && ["startedAt", "endedAt"].iter().all(|key| row[*key].as_str().is_some_and(is_exact_utc_timestamp))
        && (row["exitCode"].is_null()
            || row["exitCode"]
                .as_i64()
                .is_some_and(|code| (i64::from(i32::MIN)..=i64::from(u32::MAX)).contains(&code)))
        && row["producedBytes"].as_u64().is_some_and(|bytes| bytes <= MAX_SAFE_INTEGER)
}
