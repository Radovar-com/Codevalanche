use super::{assert_visible, canonical, journal, migration, normalize_id, Context, Result};

/// Confirms the body already shown for one admitted Send. Only indexed FN4
/// rows carry this confirmation; older stores retain their usual sync path.
pub fn send_assistant_body_sha256(
    ctx: &Context,
    wid: &str,
    cid: &str,
    run: &str,
) -> Result<Option<String>> {
    let root = ctx.metadata_root(wid, "workspace.read")?;
    let cid = normalize_id(cid);
    assert_visible(&root, &cid)?;
    let migration::Format::Store(marker) = migration::classify(&root, wid)? else {
        return Ok(None);
    };
    let id = format!("desktop-run-assistant:{run}");
    let store = journal::Store::new(&root, wid, &cid, &marker.store_id)?;
    store.inspect_turn(ctx, run, &[&id], |rows| {
        Ok(rows
            .into_iter()
            .find(|m| {
                m.id == id && m.conversation_id == cid && m.role == "assistant" && canonical(m)
            })
            .map(|m| {
                let bytes: Vec<u8> = m
                    .body
                    .units()
                    .iter()
                    .flat_map(|unit| unit.to_le_bytes())
                    .collect();
                journal::hash(bytes)
            }))
    })
}
