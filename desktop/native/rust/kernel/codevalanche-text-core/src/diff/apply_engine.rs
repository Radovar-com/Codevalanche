//! Shared bounded hunk application; optional EOF state belongs only to a parsed diff.
use super::*;

pub(super) fn apply_hunks_with_eof(
    target: &str,
    hunks: &[Hunk],
    options: &ApplyOptions,
    limits: &TextLimits,
    eof_terminator: Option<bool>,
) -> TextResult<ApplyOutcome> {
    limits.check_document(target.len())?;
    if hunks.len() > limits.max_hunks {
        return Err(TextError::limit_exceeded(format!(
            "patch has {} hunks, limit is {}",
            hunks.len(),
            limits.max_hunks
        )));
    }

    let mut lines: Vec<String> = split_lines(target).iter().map(|line| (*line).to_owned()).collect();
    limits.check_lines(lines.len())?;
    for (index, line) in lines.iter().enumerate() {
        limits.check_line_bytes(line.len(), index)?;
    }

    // The hunks are as attacker-controlled as the target is: a diff that claims
    // to carry a billion lines must be refused before anything is allocated for
    // it, not after.
    let mut payload = 0usize;
    for hunk in hunks {
        payload = payload.saturating_add(hunk.lines.len());
        for line in &hunk.lines {
            limits.check_line_bytes(line.text.len(), 0)?;
        }
    }
    if payload > limits.max_lines {
        return Err(TextError::limit_exceeded(format!("patch carries {payload} lines, limit is {}", limits.max_lines)));
    }

    // Whether the document ends with a newline is a property of its last line,
    // so it is inherited from the target — except when the patch supplies that
    // last line itself. Every line a unified diff carries is newline-terminated
    // unless the diff says otherwise, and the "\ No newline at end of file"
    // marker lives in the parse layer, not in a `Hunk`. An empty target has no
    // last line to inherit from at all, so a document created by this patch
    // gets a terminator.
    let mut trailing_newline = target.is_empty() || target.ends_with('\n');

    let mut applications: Vec<HunkApplication> = Vec::with_capacity(hunks.len());
    let mut delta: i128 = 0;

    for (index, original) in hunks.iter().enumerate() {
        let reversed;
        let hunk = if options.reverse {
            reversed = reverse_hunk(original);
            &reversed
        } else {
            original
        };

        match place(&lines, hunk, delta, options) {
            Some(placement) => {
                let inserted = placement.inserted.len();
                let removed = placement.removed;
                let reaches_eof = placement.at + removed == lines.len();
                lines.splice(placement.at..placement.at + removed, placement.inserted);
                if placement.tail_is_inserted && placement.at + inserted == lines.len() {
                    trailing_newline = true;
                }
                if index + 1 == hunks.len() && reaches_eof {
                    if let Some(terminator) = eof_terminator {
                        trailing_newline = terminator;
                    }
                }
                delta += inserted as i128 - removed as i128;
                applications.push(HunkApplication::Applied {
                    hunk_index: index,
                    applied_at_line: placement.at,
                    offset: placement.offset,
                    fuzz: placement.fuzz,
                });
            }
            None => applications.push(HunkApplication::Rejected {
                hunk_index: index,
                reason: TextErrorCode::ContextMismatch,
                detail: describe_mismatch(&lines, hunk, delta, options),
            }),
        }
    }

    // Size the result before materializing it: refusing after the allocation
    // would defeat the point of having a document budget.
    let bytes: usize = lines.iter().map(|line| line.len() + 1).sum();
    limits.check_document(bytes.saturating_sub(usize::from(!trailing_newline)))?;

    let borrowed: Vec<&str> = lines.iter().map(String::as_str).collect();
    let text = join_lines(&borrowed, trailing_newline);
    let applied = applications.iter().filter(|entry| entry.is_applied()).count();
    Ok(ApplyOutcome { text, applied, rejected: applications.len() - applied, applications })
}
