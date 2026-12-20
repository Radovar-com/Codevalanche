use super::*;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Marker {
    pub format: String,
    pub v: u32,
    pub workspace_id: String,
    pub store_id: String,
    pub legacy: Option<Legacy>,
}
#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Legacy {
    sha256: String,
    bytes: usize,
    backup: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Document {
    workspace_id: String,
    messages: Vec<Message>,
}
pub(super) enum Format {
    Absent,
    Legacy {
        bytes: Vec<u8>,
        messages: Vec<Message>,
    },
    Store(Marker),
}
fn marker(wid: &str, source: &str, legacy: Option<Legacy>) -> Marker {
    Marker {
        format: "codevalanche.conversation-messages".into(),
        v: 2,
        workspace_id: wid.into(),
        store_id: journal::key(&format!("conversation-messages-v2\0{wid}\0{source}")),
        legacy,
    }
}
pub(super) fn classify(root: &Path, wid: &str) -> Result<Format> {
    let file = path(root, ".creator/conversation-messages.json", false)?;
    let bytes = match std::fs::read(file) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            crate::projection::slice_witness::refuse();
            return recover(root, wid);
        }
        Err(e) => return Err(e.into()),
    };
    if bytes.iter().all(u8::is_ascii_whitespace) {
        crate::projection::slice_witness::refuse();
        return recover(root, wid);
    }
    // RawValue allows typed message fields to retain isolated UTF-16 units.
    let raw: std::collections::BTreeMap<String, Box<serde_json::value::RawValue>> =
        serde_json::from_slice(&bytes)
            .map_err(|_| fail("conversation_messages_ledger_malformed"))?;
    if raw.contains_key("v") || raw.contains_key("format") {
        let m: Marker = serde_json::from_slice(&bytes)
            .map_err(|_| fail("conversation_messages_ledger_unknown_format"))?;
        if m.format != "codevalanche.conversation-messages"
            || m.v != 2
            || !journal::valid_key(&m.store_id)
            || m.legacy.as_ref().is_some_and(|l| {
                l.sha256.len() != 64
                    || l.bytes == 0
                    || l.backup != format!(".creator/conversation-messages.v1-{}.json", l.sha256)
            })
        {
            return Err(fail("conversation_messages_ledger_unknown_format"));
        }
        if m.workspace_id != wid {
            return Err(fail("conversation_messages_ledger_workspace_mismatch"));
        }
        return Ok(Format::Store(m));
    }
    let mut doc: Document = serde_json::from_slice(&bytes)
        .map_err(|_| fail("conversation_messages_ledger_malformed"))?;
    if doc.workspace_id.is_empty() {
        return Err(fail("conversation_messages_ledger_malformed"));
    }
    for m in &mut doc.messages {
        validate(m).map_err(|_| fail("conversation_messages_ledger_malformed"))?;
    }
    Ok(Format::Legacy {
        bytes,
        messages: doc.messages,
    })
}
fn names(directory: &Path) -> Result<Vec<String>> {
    match std::fs::read_dir(directory) {
        Ok(r) => r
            .map(|e| Ok(e?.file_name().to_string_lossy().into_owned()))
            .collect(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e.into()),
    }
}
fn recover(root: &Path, wid: &str) -> Result<Format> {
    let generations = names(&path(root, ".creator/conversation-messages-v2", false)?)?
        .into_iter()
        .filter(|s| journal::valid_key(s))
        .collect::<Vec<_>>();
    if generations.is_empty() {
        return Ok(Format::Absent);
    }
    let mut candidates = vec![marker(wid, "empty", None)];
    for name in names(&path(root, ".creator", false)?)? {
        if let Some(hash) = name
            .strip_prefix("conversation-messages.v1-")
            .and_then(|s| s.strip_suffix(".json"))
            .filter(|s| {
                s.len() == 64
                    && s.bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            })
        {
            let backup = format!(".creator/{name}");
            let bytes = std::fs::read(path(root, &backup, false)?)?;
            if journal::hash(&bytes) == hash {
                candidates.push(marker(
                    wid,
                    hash,
                    Some(Legacy {
                        sha256: hash.into(),
                        bytes: bytes.len(),
                        backup,
                    }),
                ))
            }
        }
    }
    let matching = candidates
        .into_iter()
        .filter(|m| generations.contains(&m.store_id))
        .collect::<Vec<_>>();
    if generations.len() == 1 && matching.len() == 1 {
        Ok(Format::Store(matching.into_iter().next().unwrap()))
    } else {
        Err(fail("conversation_messages_marker_lost"))
    }
}
pub(super) fn ensure(ctx: &Context, root: &Path, wid: &str) -> Result<Marker> {
    let ledger = path(root, ".creator/conversation-messages.json", false)?;
    if ledger.exists()
        && std::fs::read(&ledger)?
            .iter()
            .any(|b| !b.is_ascii_whitespace())
    {
        if let Format::Store(m) = classify(root, wid)? {
            return Ok(m);
        }
    }
    let lease = codevalanche_projects::files::lease::DirectoryLease::acquire(
        &ctx.projects,
        root,
        ".creator/conversation-messages.json.lock",
        "conversation_messages_lock_held",
    )?;
    let m = match classify(root, wid)? {
        Format::Store(m) => m,
        Format::Absent => marker(wid, "empty", None),
        Format::Legacy { bytes, messages } => {
            let hash = journal::hash(&bytes);
            let backup = format!(".creator/conversation-messages.v1-{hash}.json");
            let file = path(root, &backup, true)?;
            if !file.exists() {
                codevalanche_projects::fs::write_atomic(&file, &bytes)?;
            }
            if std::fs::read(&file)? != bytes {
                return Err(fail("conversation_messages_legacy_backup_mismatch"));
            }
            let m = marker(
                wid,
                &hash,
                Some(Legacy {
                    sha256: hash.clone(),
                    bytes: bytes.len(),
                    backup,
                }),
            );
            let mut partitions = std::collections::BTreeMap::<String, Vec<Message>>::new();
            let mut order = Vec::new();
            for message in messages {
                let cid = normalize_id(&message.conversation_id);
                if !partitions.contains_key(&cid) {
                    order.push(cid.clone())
                }
                partitions.entry(cid).or_default().push(message);
            }
            for cid in order {
                // Messages of the retired General (or of no chat) are not carried over.
                if cid.is_empty() || is_retired_general(&cid) {
                    continue;
                }
                journal::Store::new(root, wid, &cid, &m.store_id)?
                    .seed(ctx, partitions.remove(&cid).unwrap())?;
            }
            m
        }
    };
    write(
        &path(root, ".creator/conversation-messages.json", true)?,
        &m,
    )?;
    lease.finish()?;
    Ok(m)
}
