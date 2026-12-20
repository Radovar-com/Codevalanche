//! Snapshot comparison projected into browser conversation entries.
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
fn hash(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}
fn parts(parts: &[String]) -> String {
    let mut h = Sha256::new();
    for p in parts {
        h.update(format!("{}:", p.len()));
        h.update(p.as_bytes());
        h.update(";");
    }
    format!("{:x}", h.finalize())
}
fn hunk_id(path: &str, core: &str, n: usize) -> String {
    format!(
        "hunk_{}",
        &parts(&[
            "codevalanche.diff_hunk.v1".into(),
            path.into(),
            core.into(),
            n.to_string()
        ])[..32]
    )
}
fn lines(text: &str) -> Vec<String> {
    text.split('\n')
        .map(|v| v.strip_suffix('\r').unwrap_or(v).to_owned())
        .collect()
}
fn count(text: Option<&str>) -> usize {
    text.filter(|t| !t.is_empty())
        .map(|t| {
            let a = lines(t);
            a.len() - usize::from(a.last().is_some_and(|v| v.is_empty()))
        })
        .unwrap_or(0)
}
#[derive(Clone)]
struct Line {
    kind: &'static str,
    text: String,
    old: usize,
    new: usize,
}
impl Line {
    fn json(&self) -> Value {
        json!({"type":self.kind,"value":self.text})
    }
}
fn trim(raw: &[Line]) -> Vec<Value> {
    let mut out = vec![];
    let mut i = 0;
    while i < raw.len() {
        if raw[i].kind != "context" {
            out.push(raw[i].json());
            i += 1;
            continue;
        }
        let mut end = i;
        while end < raw.len() && raw[end].kind == "context" {
            end += 1
        }
        let block = &raw[i..end];
        if i == 0 || end == raw.len() {
            out.extend(
                block[block.len().saturating_sub(3)..]
                    .iter()
                    .map(Line::json),
            )
        } else if block.len() <= 6 {
            out.extend(block.iter().map(Line::json))
        } else {
            out.extend(block[..3].iter().map(Line::json));
            out.push(json!({"type":"context","value":"..."}));
            out.extend(block[block.len() - 3..].iter().map(Line::json))
        }
        i = end;
    }
    out.truncate(120);
    out
}
pub(crate) fn build(path: &str, before: Option<&str>, after: Option<&str>) -> Value {
    let status = if before == after {
        "unchanged"
    } else if before.is_none() {
        "added"
    } else if after.is_none() {
        "removed"
    } else {
        "modified"
    };
    let old_count = count(before);
    let new_count = count(after);
    let before_hash = before.map(hash);
    let after_hash = after.map(hash);
    let digest = parts(&[
        "codevalanche.file_diff.v1".into(),
        path.into(),
        status.into(),
        before_hash.clone().unwrap_or("absent".into()),
        after_hash.clone().unwrap_or("absent".into()),
    ]);
    let mut preview = vec![];
    let mut hunks = vec![];
    if status == "added" || status == "removed" {
        let text = if status == "added" {
            after.unwrap_or("")
        } else {
            before.unwrap_or("")
        };
        let logical = lines(text);
        let kind = if status == "added" { "add" } else { "remove" };
        preview = logical
            .iter()
            .take(120)
            .map(|v| json!({"type":kind,"value":v}))
            .collect();
        let old_start = usize::from(status == "removed");
        let new_start = usize::from(status == "added");
        let core = parts(&[kind.into(), parts(&logical)]);
        hunks.push(json!({"id":hunk_id(path,&core,0),"header":format!("@@ -{old_start},{old_count} +{new_start},{new_count} @@"),"oldStart":old_start,"oldCount":old_count,"newStart":new_start,"newCount":new_count,"lines":logical.iter().take(1024).map(|v|json!({"type":kind,"value":v})).collect::<Vec<_>>(),"truncated":logical.len()>1024}));
    } else if status == "modified" {
        let old = lines(before.unwrap_or(""));
        let new = lines(after.unwrap_or(""));
        let mut prefix = 0;
        while prefix < old.len().min(new.len()) && old[prefix] == new[prefix] {
            prefix += 1
        }
        let mut suffix = 0;
        while suffix < old.len().min(new.len()) - prefix
            && old[old.len() - suffix - 1] == new[new.len() - suffix - 1]
        {
            suffix += 1
        }
        let kept_prefix = prefix.saturating_sub(3);
        let kept_suffix = suffix.saturating_sub(3);
        let a = &old[kept_prefix..old.len() - kept_suffix];
        let b = &new[kept_prefix..new.len() - kept_suffix];
        if a.len() + b.len() > 1000 {
            preview.extend(
                old.iter()
                    .take(20)
                    .map(|v| json!({"type":"remove","value":v})),
            );
            preview.push(json!({"type":"context","value":"... diff preview truncated ..."}));
            preview.extend(new.iter().take(20).map(|v| json!({"type":"add","value":v})));
            hunks.push(json!({"id":hunk_id(path,&parts(&[before_hash.clone().unwrap_or_default(),after_hash.clone().unwrap_or_default()]),0),"header":format!("@@ -1,{old_count} +1,{new_count} @@"),"oldStart":usize::from(old_count>0),"oldCount":old_count,"newStart":usize::from(new_count>0),"newCount":new_count,"lines":preview,"truncated":true}));
        } else {
            let mut table = vec![vec![0usize; b.len() + 1]; a.len() + 1];
            for i in (0..a.len()).rev() {
                for j in (0..b.len()).rev() {
                    table[i][j] = if a[i] == b[j] {
                        table[i + 1][j + 1] + 1
                    } else {
                        table[i + 1][j].max(table[i][j + 1])
                    }
                }
            }
            let (mut i, mut j) = (0, 0);
            let mut raw = vec![];
            while i < a.len() || j < b.len() {
                let kind = if i < a.len() && j < b.len() && a[i] == b[j] {
                    "context"
                } else if j == b.len() || (i < a.len() && table[i + 1][j] >= table[i][j + 1]) {
                    "remove"
                } else {
                    "add"
                };
                let text = if kind == "remove" {
                    a[i].clone()
                } else {
                    b[j].clone()
                };
                raw.push(Line {
                    kind,
                    text,
                    old: kept_prefix + i + 1,
                    new: kept_prefix + j + 1,
                });
                if kind != "add" {
                    i += 1
                }
                if kind != "remove" {
                    j += 1
                }
            }
            preview = trim(&raw);
            let mut ranges: Vec<(usize, usize)> = vec![];
            for (i, line) in raw.iter().enumerate() {
                if line.kind == "context" {
                    continue;
                }
                let candidate = (i.saturating_sub(3), (i + 4).min(raw.len()));
                if let Some(last) = ranges.last_mut()
                    && candidate.0 <= last.1
                {
                    last.1 = last.1.max(candidate.1);
                    continue;
                }
                ranges.push(candidate)
            }
            let mut occurrences: HashMap<String, usize> = HashMap::new();
            let mut remaining = 1024usize;
            for (index, (start, end)) in ranges.iter().copied().enumerate() {
                if hunks.len() >= 64 || remaining == 0 {
                    break;
                }
                let complete = &raw[start..end];
                let displayed = &complete[..complete.len().min(remaining)];
                let oc = complete.iter().filter(|v| v.kind != "add").count();
                let nc = complete.iter().filter(|v| v.kind != "remove").count();
                let os = if oc > 0 {
                    complete
                        .iter()
                        .find(|v| v.kind != "add")
                        .map(|v| v.old)
                        .unwrap_or(complete[0].old)
                } else {
                    complete[0].old - 1
                };
                let ns = if nc > 0 {
                    complete
                        .iter()
                        .find(|v| v.kind != "remove")
                        .map(|v| v.new)
                        .unwrap_or(complete[0].new)
                } else {
                    complete[0].new - 1
                };
                let core = parts(
                    &complete
                        .iter()
                        .filter(|v| v.kind != "context")
                        .flat_map(|v| [v.kind.to_owned(), v.text.clone()])
                        .collect::<Vec<_>>(),
                );
                let occurrence = *occurrences.get(&core).unwrap_or(&0);
                occurrences.insert(core.clone(), occurrence + 1);
                hunks.push(json!({"id":hunk_id(path,&core,occurrence),"header":format!("@@ -{os},{oc} +{ns},{nc} @@"),"oldStart":os,"oldCount":oc,"newStart":ns,"newCount":nc,"lines":displayed.iter().map(Line::json).collect::<Vec<_>>(),"truncated":displayed.len()<complete.len()||(index<ranges.len()-1&&hunks.len()==63)}));
                remaining -= displayed.len();
            }
            if ranges.len() > hunks.len()
                && let Some(last) = hunks.last_mut()
            {
                last["truncated"] = json!(true)
            }
        }
    }
    json!({"path":path,"status":status,"beforeLineCount":old_count,"afterLineCount":new_count,"lineDelta":new_count as i64-old_count as i64,"previewLines":preview,"beforeSha256":before_hash,"afterSha256":after_hash,"diffSha256":digest,"hunks":hunks})
}
