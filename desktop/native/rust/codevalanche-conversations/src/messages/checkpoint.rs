use super::*;
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SegmentRef {
    revision: u64,
    batch_id: String,
    index: usize,
    rows: usize,
    chars: usize,
    last: Pointer,
    sha256: String,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    format: String,
    v: u32,
    workspace_id: String,
    conversation_id: String,
    revision: u64,
    batch_id: String,
    rows: usize,
    segments: Vec<SegmentRef>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Segment {
    format: String,
    v: u32,
    workspace_id: String,
    conversation_id: String,
    revision: u64,
    batch_id: String,
    index: usize,
    rows: Vec<Row>,
}
fn manifest(s: &Store, r: &CheckpointRef) -> Result<Manifest> {
    let m: Manifest = super::read(&s.file(
        &format!("checkpoints/{}-{}.json", r.revision, r.batch_id),
        false,
    )?)?
    .ok_or_else(|| fail("conversation_message_checkpoint_missing"))?;
    s.identity(&m.workspace_id, &m.conversation_id)?;
    if m.format != "codevalanche.conversation-messages.checkpoint"
        || m.v != 2
        || m.revision != r.revision
        || m.batch_id != r.batch_id
        || hash(serde_json::to_string(&m)?) != r.sha256
    {
        return Err(fail("conversation_message_checkpoint_mismatch"));
    }
    Ok(m)
}
pub(super) fn read(s: &Store, h: &Head, r: &CheckpointRef) -> Result<Vec<Row>> {
    if !s.committed(
        h,
        &Stamp {
            revision: r.revision,
            batch_id: r.batch_id.clone(),
        },
    )? {
        return Err(fail("conversation_message_checkpoint_uncommitted"));
    }
    let m = manifest(s, r)?;
    crate::projection::slice_witness::need_at_least(m.segments.len());
    let mut result = Vec::<Row>::new();
    let mut ids = BTreeSet::new();
    for rf in m.segments {
        let seg: Segment = super::read(&s.file(
            &format!("segments/{}-{}-{}.json", rf.revision, rf.batch_id, rf.index),
            false,
        )?)?
        .ok_or_else(|| fail("conversation_message_checkpoint_segment_missing"))?;
        s.identity(&seg.workspace_id, &seg.conversation_id)?;
        if seg.format != "codevalanche.conversation-messages.segment"
            || seg.v != 2
            || seg.revision != rf.revision
            || seg.batch_id != rf.batch_id
            || seg.index != rf.index
            || rf.revision > r.revision
            || seg.rows.len() != rf.rows
            || hash(serde_json::to_string(&seg.rows)?) != rf.sha256
        {
            return Err(fail("conversation_message_checkpoint_segment_mismatch"));
        }
        for mut row in seg.rows {
            validate(&mut row.message)?;
            if normalize_id(&row.message.conversation_id) != s.cid
                || row.order.revision > rf.revision
                || !ids.insert(row.message.id.clone())
                || result.last().is_some_and(|last| {
                    row.order.compare(&last.order) != std::cmp::Ordering::Greater
                })
            {
                return Err(fail("conversation_message_checkpoint_row_invalid"));
            }
            result.push(row)
        }
        if result.last().map(|r| &r.order) != Some(&rf.last) {
            return Err(fail("conversation_message_checkpoint_segment_mismatch"));
        }
    }
    if result.len() != m.rows {
        return Err(fail("conversation_message_checkpoint_mismatch"));
    }
    Ok(result)
}
pub(super) fn write(
    s: &Store,
    revision: u64,
    batch: &str,
    rows: &[Row],
    old: Option<&CheckpointRef>,
) -> Result<CheckpointRef> {
    let base = old
        .filter(|r| {
            s.head()
                .ok()
                .flatten()
                .is_some_and(|h| read(s, &h, r).is_ok())
        })
        .and_then(|r| manifest(s, r).ok())
        .map_or(Vec::new(), |m| m.segments);
    let serialized = rows
        .iter()
        .map(serde_json::to_string)
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let mut segments = Vec::new();
    let mut chunks = Vec::<Vec<usize>>::new();
    let mut pending = Vec::new();
    let mut cursor = 0;
    let mut reopenable: Option<Vec<usize>> = None;
    fn flush(pending: &mut Vec<usize>, chunks: &mut Vec<Vec<usize>>, serialized: &[String]) {
        let mut chunk = Vec::new();
        let mut chars = 0;
        for i in pending.drain(..) {
            let count = serialized[i].encode_utf16().count();
            if chunk.len() >= 128 || (!chunk.is_empty() && chars + count > 1 << 20) {
                chunks.push(std::mem::take(&mut chunk));
                chars = 0;
            }
            chunk.push(i);
            chars += count;
        }
        if !chunk.is_empty() {
            chunks.push(chunk)
        }
    }
    // Keep an ordered sequence of reused references and newly emitted groups.
    enum Piece {
        Reuse(SegmentRef),
        New(Vec<usize>),
    }
    let mut pieces = Vec::new();
    for rf in base {
        let mut group = Vec::new();
        while cursor < rows.len()
            && rows[cursor].order.compare(&rf.last) != std::cmp::Ordering::Greater
        {
            group.push(cursor);
            cursor += 1;
        }
        let text = format!(
            "[{}]",
            group
                .iter()
                .map(|i| serialized[*i].as_str())
                .collect::<Vec<_>>()
                .join(",")
        );
        if group.len() == rf.rows && hash(&text) == rf.sha256 {
            flush(&mut pending, &mut chunks, &serialized);
            pieces.extend(chunks.drain(..).map(Piece::New));
            reopenable = if rf.rows < 128 && rf.chars < 1 << 20 {
                Some(group)
            } else {
                None
            };
            pieces.push(Piece::Reuse(rf));
        } else {
            pending.extend(group);
            reopenable = None;
        }
    }
    if cursor < rows.len() && pending.is_empty() {
        if let Some(group) = reopenable {
            pieces.pop();
            pending.extend(group)
        }
    }
    pending.extend(cursor..rows.len());
    flush(&mut pending, &mut chunks, &serialized);
    pieces.extend(chunks.into_iter().map(Piece::New));
    let mut index = 0;
    for piece in pieces {
        match piece {
            Piece::Reuse(r) => segments.push(r),
            Piece::New(group) => {
                let vals = group.iter().map(|i| rows[*i].clone()).collect::<Vec<_>>();
                let chars = group
                    .iter()
                    .map(|i| serialized[*i].encode_utf16().count())
                    .sum();
                let rf = SegmentRef {
                    revision,
                    batch_id: batch.into(),
                    index,
                    rows: vals.len(),
                    chars,
                    last: vals.last().unwrap().order.clone(),
                    sha256: hash(serde_json::to_string(&vals)?),
                };
                super::write(
                    &s.file(&format!("segments/{revision}-{batch}-{index}.json"), true)?,
                    &Segment {
                        format: "codevalanche.conversation-messages.segment".into(),
                        v: 2,
                        workspace_id: s.wid.into(),
                        conversation_id: s.cid.into(),
                        revision,
                        batch_id: batch.into(),
                        index,
                        rows: vals,
                    },
                )?;
                segments.push(rf);
                index += 1;
            }
        }
    }
    let m = Manifest {
        format: "codevalanche.conversation-messages.checkpoint".into(),
        v: 2,
        workspace_id: s.wid.into(),
        conversation_id: s.cid.into(),
        revision,
        batch_id: batch.into(),
        rows: rows.len(),
        segments,
    };
    let r = CheckpointRef {
        revision,
        batch_id: batch.into(),
        sha256: hash(serde_json::to_string(&m)?),
    };
    super::write(
        &s.file(&format!("checkpoints/{revision}-{batch}.json"), true)?,
        &m,
    )?;
    Ok(r)
}
#[cfg(test)]
mod rollback_tests {
    use super::*;

    #[test]
    fn a_checkpoint_with_a_field_from_a_newer_version_is_still_read() {
        let segment_ref = r#"{"revision":1,"batchId":"b","index":0,"rows":0,"chars":0,"last":{"revision":1,"batchId":"b","page":0,"offset":0},"sha256":"00","addedLater":1}"#;
        let manifest = format!(
            r#"{{"format":"codevalanche.conversation-messages.checkpoint","v":2,"workspaceId":"w","conversationId":"c","revision":1,"batchId":"b","rows":0,"segments":[{segment_ref}],"addedLater":1}}"#
        );
        if let Err(error) = serde_json::from_str::<Manifest>(&manifest) {
            panic!("an older version refuses a newer checkpoint manifest: {error}");
        }
        let segment = r#"{"format":"codevalanche.conversation-messages.segment","v":2,"workspaceId":"w","conversationId":"c","revision":1,"batchId":"b","index":0,"rows":[],"addedLater":1}"#;
        if let Err(error) = serde_json::from_str::<Segment>(segment) {
            panic!("an older version refuses a newer checkpoint segment: {error}");
        }
    }
}
