use super::*;
fn conflict() -> Error {
    Error::new(
        409,
        "conversation_turn_conflict",
        "Conversation turn conflicts with its durable ledger binding.",
    )
}
fn same(a: &Message, b: &Message, terminal: bool) -> bool {
    a.id == b.id
        && a.conversation_id == b.conversation_id
        && a.role == b.role
        && a.title == b.title
        && a.body == b.body
        && a.model_id == b.model_id
        && a.run_id == b.run_id
        && if terminal {
            a.run_status == b.run_status
        } else {
            a.run_status.is_none()
        }
}
fn inspect(rows: &[Message], user: &Message) -> Result<Option<(Message, Option<Message>)>> {
    let turn = rows
        .iter()
        .filter(|m| m.conversation_id == user.conversation_id && m.run_id == user.run_id)
        .collect::<Vec<_>>();
    let found = turn.iter().find(|m| m.role == "user");
    let answer = turn.iter().find(|m| m.role == "assistant");
    if found.is_none() && answer.is_none() {
        return Ok(None);
    }
    let found = found
        .filter(|m| same(m, user, false))
        .ok_or_else(conflict)?;
    if answer.is_some_and(|m| m.run_status.is_none()) {
        return Err(conflict());
    }
    Ok(Some(((*found).clone(), answer.map(|m| (*m).clone()))))
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TurnState {
    state: String,
    user_message: Option<Message>,
    assistant_message: Option<Message>,
    activity_projected: bool,
}
/// Lossless CAS response; the Value convenience wrapper rejects isolated surrogates.
fn begin_turn_raw_inner(
    ctx: &Context,
    wid: &str,
    cid: &str,
    user: &Message,
    create_if_missing: bool,
) -> Result<String> {
    let root = ctx.metadata_root(wid, "workspace.read")?;
    let cid = normalize_id(cid);
    assert_visible(&root, &cid)?;
    let mut user = user.clone();
    user.conversation_id = cid.clone();
    user.role = "user".into();
    user.run_status = None;
    validate(&mut user)?;
    let run = user
        .run_id
        .clone()
        .filter(|s| !s.is_empty())
        .ok_or_else(conflict)?;
    let m = super::migration::ensure(ctx, &root, wid)?;
    let store = journal::Store::new(&root, wid, &cid, &m.store_id)?;
    let state = store.update_turn(ctx, &run, &[&user.id], |rows| {
        if let Some((u, a)) = inspect(&rows, &user)? {
            let state = TurnState {
                state: if a.is_some() {
                    "terminal"
                } else {
                    "in_progress"
                }
                .into(),
                user_message: Some(u),
                assistant_message: a,
                activity_projected: false,
            };
            return Ok((rows, state));
        }
        if !create_if_missing {
            return Ok((
                rows,
                TurnState {
                    state: "missing".into(),
                    user_message: None,
                    assistant_message: None,
                    activity_projected: false,
                },
            ));
        }
        let mut next = rows;
        next.push(user.clone());
        Ok((
            next,
            TurnState {
                state: "started".into(),
                user_message: Some(user.clone()),
                assistant_message: None,
                activity_projected: false,
            },
        ))
    })?;
    project(ctx, wid, &cid, state)
}
fn commit_turn_raw_inner(
    ctx: &Context,
    wid: &str,
    cid: &str,
    expected_user: &Message,
    assistant: &Message,
) -> Result<String> {
    let root = ctx.metadata_root(wid, "workspace.read")?;
    let cid = normalize_id(cid);
    assert_visible(&root, &cid)?;
    let mut user = expected_user.clone();
    user.conversation_id = cid.clone();
    user.role = "user".into();
    user.run_status = None;
    let mut answer = assistant.clone();
    answer.conversation_id = cid.clone();
    answer.role = "assistant".into();
    validate(&mut user)?;
    validate(&mut answer)?;
    let run = user
        .run_id
        .clone()
        .filter(|s| {
            !s.is_empty() && answer.run_id.as_ref() == Some(s) && answer.run_status.is_some()
        })
        .ok_or_else(conflict)?;
    let m = super::migration::ensure(ctx, &root, wid)?;
    let state = journal::Store::new(&root, wid, &cid, &m.store_id)?.update_turn(
        ctx,
        &run,
        &[&user.id, &answer.id],
        |rows| {
            let (u, a) = inspect(&rows, &user)?.ok_or_else(conflict)?;
            if let Some(a) = a {
                if !same(&a, &answer, true) {
                    return Err(conflict());
                }
                return Ok((
                    rows,
                    TurnState {
                        state: "replayed".into(),
                        user_message: Some(u),
                        assistant_message: Some(a),
                        activity_projected: false,
                    },
                ));
            }
            let mut next = rows;
            next.push(answer.clone());
            Ok((
                next,
                TurnState {
                    state: "committed".into(),
                    user_message: Some(u),
                    assistant_message: Some(answer.clone()),
                    activity_projected: false,
                },
            ))
        },
    )?;
    project(ctx, wid, &cid, state)
}
fn project(ctx: &Context, wid: &str, cid: &str, mut state: TurnState) -> Result<String> {
    if let Some(message) = state
        .assistant_message
        .as_ref()
        .or(state.user_message.as_ref())
    {
        state.activity_projected = crate::conversations::touch(ctx, wid, cid, message).is_ok();
    }
    Ok(serde_json::to_string(&state)?)
}
pub fn begin_turn(
    ctx: &Context,
    wid: &str,
    cid: &str,
    user: &Message,
    create_if_missing: bool,
) -> Result<Value> {
    Ok(serde_json::from_str(&begin_turn_raw(
        ctx,
        wid,
        cid,
        user,
        create_if_missing,
    )?)?)
}
pub fn commit_turn(
    ctx: &Context,
    wid: &str,
    cid: &str,
    user: &Message,
    assistant: &Message,
) -> Result<Value> {
    Ok(serde_json::from_str(&commit_turn_raw(
        ctx, wid, cid, user, assistant,
    )?)?)
}

pub fn begin_turn_raw(
    ctx: &Context,
    wid: &str,
    cid: &str,
    user: &Message,
    create_if_missing: bool,
) -> Result<String> {
    crate::search::mutate(ctx, wid, || {
        begin_turn_raw_inner(ctx, wid, cid, user, create_if_missing)
    })
}
pub fn commit_turn_raw(
    ctx: &Context,
    wid: &str,
    cid: &str,
    user: &Message,
    assistant: &Message,
) -> Result<String> {
    crate::search::mutate(ctx, wid, || {
        commit_turn_raw_inner(ctx, wid, cid, user, assistant)
    })
}
