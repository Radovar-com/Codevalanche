use super::answer::REMOVED;
use super::{
    normalize_comparable, path_report, pending, removal, sort_reports, ResetError, ResetPlan,
    ResetReport, ResetRequest, REMOVED_AT_NEXT_START,
};
use std::fs;

pub(super) fn apply(
    request: &ResetRequest,
    plan: &ResetPlan,
    mut report: ResetReport,
) -> Result<ResetReport, ResetError> {
    // The journal leaves first, in one step: what fails after that is deleted at
    // the next start, and what fails before it stops a reset that deleted nothing.
    let journal = request.state_root.join(removal::JOURNAL);
    let mut past_return = fs::symlink_metadata(&journal).is_err();
    // A journal the plan refuses or protects stays: nothing waits for its move.
    let journal_stays = !past_return
        && !plan
            .targets
            .iter()
            .any(|target| normalize_comparable(&target.path) == normalize_comparable(&journal));
    past_return = past_return || journal_stays;
    let (_applying, digest) = pending::write(&request.state_root, &plan.targets, journal_stays)?;
    for target in removal::in_order(&plan.targets) {
        let mut outcome = if target.at_next_start {
            Err(REMOVED_AT_NEXT_START.into())
        } else {
            removal::remove_unchanged(&request.state_root, target)
        };
        if outcome.is_ok()
            && target.kind == "directory"
            && normalize_comparable(&target.path) == normalize_comparable(&journal)
        {
            past_return = true;
            outcome = pending::finish_move(&request.state_root, &digest);
        }
        past_return = past_return || fs::symlink_metadata(&journal).is_err();
        match outcome {
            Ok(()) => report.removed.push(path_report(
                target.path.clone(),
                Some(target.category),
                REMOVED,
            )),
            Err(_) if past_return => {
                report.removed.push(path_report(
                    target.path.clone(),
                    Some(target.category),
                    REMOVED_AT_NEXT_START,
                ));
            }
            Err(reason) => {
                pending::withdraw(&request.state_root);
                report.completed = false;
                report.refused.push(path_report(
                    target.path.clone(),
                    Some(target.category),
                    reason,
                ));
                break;
            }
        }
    }
    sort_reports(&mut report.preserved);
    sort_reports(&mut report.refused);
    Ok(report)
}
