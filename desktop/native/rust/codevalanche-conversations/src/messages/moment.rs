//! The moment a message is saved under. Every reader orders a conversation by it: the screen, the
//! history and what the next agent is told. When the computer's clock was set back, a new message
//! would be older than the ones above it; here, once, it is dated after them.
use super::{journal, AppendAuthority, Context, Message, Result};

/// `time` and a little later: 2 ms after what stands above a message, 1 ms after the question of an
/// answer, so that the answer of a stopped turn stays above the message that replaced it.
fn after(time: &str, milliseconds: i64) -> String {
    chrono::DateTime::parse_from_rfc3339(time).map_or_else(|_| time.to_owned(), |time| {
        (time.with_timezone(&chrono::Utc) + chrono::Duration::milliseconds(milliseconds))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    })
}

/// Only a conversation that already holds a message from the future of `now` is read, or one given
/// a message older than its last: that one may be written again after the clock passed the others.
/// Only what is being added is dated. Copies brought from elsewhere keep the times they had there.
pub(super) fn in_order(ctx: &Context, store: &journal::Store, mut incoming: Vec<Message>, authority: AppendAuthority) -> Result<Vec<Message>> {
    if matches!(authority, AppendAuthority::Import | AppendAuthority::Fork) {
        return Ok(incoming);
    }
    let now = ctx.now()?;
    let Some(last) = store.last_written_at()? else { return Ok(incoming) };
    let behind = last > now;
    if !behind && incoming.iter().all(|message| message.created_at >= last) {
        return Ok(incoming);
    }
    let mut rows = store.read_all()?.into_iter().map(|row| row.message).collect::<Vec<_>>();
    for message in &mut incoming {
        let run = message.run_id.as_deref().map(str::trim).filter(|run| !run.is_empty());
        if let Some(run) = run.filter(|_| message.role == "assistant") {
            let steer = format!("desktop-run-steer:{run}:");
            let asked = rows.iter()
                .filter(|row| row.role == "user" && (row.run_id.as_deref().map(str::trim) == Some(run) || behind && row.id.starts_with(&steer)))
                .map(|row| row.created_at.as_str()).max();
            if let Some(asked) = asked.filter(|asked| *asked > message.created_at.as_str()) {
                message.created_at = after(asked, 1);
            }
        } else if let Some(saved) = rows.iter().find(|row| row.id == message.id) {
            message.created_at.clone_from(&saved.created_at);
        } else if let Some(last) = rows.iter().map(|row| row.created_at.as_str()).max() {
            if last > now.as_str() && last > message.created_at.as_str() {
                message.created_at = after(last, 2);
            }
        }
        rows.push(message.clone());
    }
    Ok(incoming)
}

#[cfg(test)]
#[path = "moment_tests.rs"]
mod tests;
