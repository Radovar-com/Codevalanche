//! Filtered regex collection shares one VM and its cumulative step budget.
use super::*;

impl Regex {
    /// Retains accepted spans only, without renewing work budget or changing cursor rules.
    pub fn find_all_filtered(
        &self,
        subject: &str,
        limits: &TextLimits,
        mut accept: impl FnMut(ByteSpan) -> bool,
    ) -> TextResult<Scan> {
        limits.check_document(subject.len())?;
        let budget = limits.regex_step_budget(subject.len());
        let mut vm = Vm::new(&self.prog, subject, budget);
        let mut matches: Vec<Match> = Vec::new();
        let mut termination = MatchTermination::Exhausted;
        let mut start = 0usize;

        loop {
            if matches.len() >= limits.max_matches {
                termination = MatchTermination::MatchCapReached;
                break;
            }
            if start > subject.len() {
                break;
            }
            let outcome = vm.run(start, self.anchored);
            if outcome.exhausted {
                termination = MatchTermination::StepBudgetReached;
                break;
            }
            let Some(caps) = outcome.matched else { break };
            let Some(found) = build_match(&caps, self.group_count) else { break };
            let span = found.span;
            if accept(span) {
                matches.push(found);
            } else {
                // Search again after the rejected start, under the same VM budget.
                match subject[span.start..].chars().next() {
                    Some(c) => start = span.start + c.len_utf8(),
                    None => break,
                }
                continue;
            }
            if span.end > span.start {
                start = span.end;
                continue;
            }
            match subject[span.end..].chars().next() {
                Some(c) => start = span.end + c.len_utf8(),
                None => break,
            }
        }

        Ok(Scan { matches, termination, steps: vm.steps })
    }
}
