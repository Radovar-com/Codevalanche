//! Per-call usage of the text-model seam, for the usage views: provider,
//! model, tokens and time of each call (migration 4, `text_usage`). Display
//! only: nothing here reserves, limits or blocks a call. A count the provider
//! did not report stays `None`. No prompt, answer or credential is recorded.

use rusqlite::{params, Connection, OptionalExtension};

use crate::error::Result;
use crate::store::Store;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextUsage {
    pub recorded_at_ms: i64,
    pub provider: String,
    pub model_id: String,
    /// `success` or `failure`.
    pub outcome: String,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub total_tokens: Option<u64>,
    pub cache_read_tokens: Option<u64>,
    pub cache_creation_tokens: Option<u64>,
    pub reasoning_tokens: Option<u64>,
    pub usage_source: Option<String>,
    pub latency_ms: u64,
    pub billing_mode: Option<String>,
    pub request_id: Option<String>,
}

/// Totals of a window, per provider and model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextUsageTotal {
    pub provider: String,
    pub model_id: String,
    pub calls: u64,
    pub failures: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
}

fn count(value: Option<u64>) -> Option<i64> {
    value.map(|value| value.min(i64::MAX as u64) as i64)
}

fn insert(conn: &Connection, usage: &TextUsage) -> Result<()> {
    conn.execute(
        "INSERT INTO text_usage (recorded_at_ms, provider, model_id, outcome, input_tokens, output_tokens, total_tokens,
           cache_read_tokens, cache_creation_tokens, reasoning_tokens, usage_source, latency_ms, billing_mode, request_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
        params![
            usage.recorded_at_ms,
            usage.provider,
            usage.model_id,
            usage.outcome,
            count(usage.input_tokens),
            count(usage.output_tokens),
            count(usage.total_tokens),
            count(usage.cache_read_tokens),
            count(usage.cache_creation_tokens),
            count(usage.reasoning_tokens),
            usage.usage_source,
            count(Some(usage.latency_ms)),
            usage.billing_mode,
            usage.request_id,
        ],
    )?;
    Ok(())
}

impl Store {
    /// Records one call; durable when this returns.
    pub fn record_text_usage(&self, usage: TextUsage) -> Result<()> {
        self.write(move |txn| insert(txn.connection(), &usage))
    }

    /// Calls recorded in `[from_ms, to_ms)`, oldest first, at most `limit`.
    pub fn text_usage_between(&self, from_ms: i64, to_ms: i64, limit: usize) -> Result<Vec<TextUsage>> {
        self.read(|view| {
            let mut statement = view.connection().prepare(
                "SELECT recorded_at_ms, provider, model_id, outcome, input_tokens, output_tokens, total_tokens, cache_read_tokens,
                   cache_creation_tokens, reasoning_tokens, usage_source, latency_ms, billing_mode, request_id
                 FROM text_usage WHERE recorded_at_ms >= ?1 AND recorded_at_ms < ?2 ORDER BY recorded_at_ms, id LIMIT ?3",
            )?;
            let number = |row: &rusqlite::Row<'_>, index: usize| row.get::<_, Option<i64>>(index).map(|value| value.map(|value| value as u64));
            let rows = statement.query_map(params![from_ms, to_ms, limit as i64], |row| {
                Ok(TextUsage {
                    recorded_at_ms: row.get(0)?,
                    provider: row.get(1)?,
                    model_id: row.get(2)?,
                    outcome: row.get(3)?,
                    input_tokens: number(row, 4)?,
                    output_tokens: number(row, 5)?,
                    total_tokens: number(row, 6)?,
                    cache_read_tokens: number(row, 7)?,
                    cache_creation_tokens: number(row, 8)?,
                    reasoning_tokens: number(row, 9)?,
                    usage_source: row.get(10)?,
                    latency_ms: row.get::<_, i64>(11)? as u64,
                    billing_mode: row.get(12)?,
                    request_id: row.get(13)?,
                })
            })?;
            Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
        })
    }

    /// Per provider and model, for the window `[from_ms, to_ms)`.
    pub fn text_usage_totals(&self, from_ms: i64, to_ms: i64) -> Result<Vec<TextUsageTotal>> {
        self.read(|view| {
            let mut statement = view.connection().prepare(
                "SELECT provider, model_id, count(*), sum(outcome = 'failure'), COALESCE(sum(input_tokens), 0), COALESCE(sum(output_tokens), 0)
                 FROM text_usage WHERE recorded_at_ms >= ?1 AND recorded_at_ms < ?2 GROUP BY provider, model_id ORDER BY provider, model_id",
            )?;
            let rows = statement.query_map(params![from_ms, to_ms], |row| {
                Ok(TextUsageTotal {
                    provider: row.get(0)?,
                    model_id: row.get(1)?,
                    calls: row.get::<_, i64>(2)? as u64,
                    failures: row.get::<_, i64>(3)? as u64,
                    input_tokens: row.get::<_, i64>(4)? as u64,
                    output_tokens: row.get::<_, i64>(5)? as u64,
                })
            })?;
            Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
        })
    }

    /// The newest call recorded, if any.
    pub fn latest_text_usage_at(&self) -> Result<Option<i64>> {
        self.read(|view| Ok(view.connection().query_row("SELECT MAX(recorded_at_ms) FROM text_usage", [], |row| row.get::<_, Option<i64>>(0)).optional()?.flatten()))
    }
}
