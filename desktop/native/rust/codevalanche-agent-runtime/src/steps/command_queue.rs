//! `codevalancheChatStepsQueue.ts`: Claude Code asks for several commands at
//! once and runs them one after another. Only a command that has run for about
//! three seconds is announced (`task_started`), so while one is announced and
//! running, a later one that is not announced is still waiting: it has no
//! start and no duration of its own until the command before it ends.
use super::state::Step;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Queue {
    Announced,
    Waiting,
    Behind,
}

fn takes_turns(step: &Step) -> bool {
    step.kind == "command" && step.id.starts_with("claude:") && step.background.is_none()
}

fn holds_the_turn(step: &Step) -> bool {
    takes_turns(step) && step.status == "running" && step.queue == Some(Queue::Announced)
}

/// Asked for while an announced command still runs: it waits too.
pub(super) fn join(arena: &[Step], order: &[usize], mut step: Step) -> Step {
    if takes_turns(&step)
        && step.status == "running"
        && order.iter().any(|i| holds_the_turn(&arena[*i]))
    {
        step.queue = Some(Queue::Waiting);
    }
    step
}

/// Claude Code said this command runs: every later one it has not announced waits for it.
pub(super) fn announce(arena: &mut [Step], order: &[usize], index: usize) -> bool {
    if !takes_turns(&arena[index]) || arena[index].status != "running" {
        return false;
    }
    arena[index].queue = Some(Queue::Announced);
    for later in order.iter().skip_while(|i| **i != index).skip(1) {
        let step = &mut arena[*later];
        if takes_turns(step) && step.status == "running" && step.queue != Some(Queue::Announced) {
            step.queue = Some(Queue::Waiting);
        }
    }
    true
}

/// This command ended: the ones that waited behind it start now, unless another still holds the turn.
pub(super) fn release(arena: &mut [Step], order: &[usize], index: usize) {
    let at = arena[index].ended_at_ms;
    if !takes_turns(&arena[index])
        || at.is_none()
        || order.iter().any(|i| holds_the_turn(&arena[*i]))
    {
        return;
    }
    for later in order.iter().skip_while(|i| **i != index).skip(1) {
        let step = &mut arena[*later];
        if step.status == "running" && matches!(step.queue, Some(Queue::Waiting | Queue::Behind)) {
            step.started_at_ms = at;
            step.queue = Some(Queue::Behind);
        }
    }
}

/// When a step began and how long it took, as shown: a waiting command has neither.
pub(super) fn times(step: &Step) -> (Option<f64>, Option<f64>) {
    let started = step
        .started_at_ms
        .filter(|_| step.queue != Some(Queue::Waiting));
    let duration = step
        .reported_duration_ms
        .or_else(|| match (started, step.ended_at_ms) {
            (Some(s), Some(e)) if step.status != "running" && e >= s => Some(e - s),
            _ => None,
        });
    (started, duration)
}
