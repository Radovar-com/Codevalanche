//! The four pressure signals and their thresholds, with hysteresis: a level
//! is reached only after its entering threshold held for `hold_up`, and left
//! only after the value stayed clearly under it (the looser exit threshold)
//! for `hold_down`. Pure: time comes in as ms.
use crate::snapshot::{Level, Signal};

const GB: u64 = 1024 * 1024 * 1024;

/// One signal's state across samples.
#[derive(Clone, Debug)]
pub struct Hysteresis {
    level: Level,
    since: Option<i64>,
    hold_up_ms: i64,
    hold_down_ms: i64,
    /// Since when the entering threshold of elevated / severe holds.
    entering: [Option<i64>; 2],
    /// Since when the value is under the exit threshold of elevated / severe.
    leaving: [Option<i64>; 2],
}

fn slot(level: Level) -> Option<usize> {
    match level {
        Level::None => None,
        Level::Elevated => Some(0),
        Level::Severe => Some(1),
    }
}

impl Hysteresis {
    pub fn new(hold_up_ms: i64, hold_down_ms: i64) -> Self {
        Self { level: Level::None, since: None, hold_up_ms, hold_down_ms, entering: [None; 2], leaving: [None; 2] }
    }

    pub fn signal(&self) -> Signal {
        Signal { level: self.level, since: self.since }
    }

    /// `enter`: the level the value reaches under the entering thresholds;
    /// `stay`: the level it still holds under the exit thresholds (`stay >= enter`).
    pub fn update(&mut self, now: i64, enter: Level, stay: Level) -> Signal {
        for level in [Level::Elevated, Level::Severe] {
            let Some(i) = slot(level) else { continue };
            self.entering[i] = if enter >= level { Some(self.entering[i].unwrap_or(now)) } else { None };
            self.leaving[i] = if stay < level { Some(self.leaving[i].unwrap_or(now)) } else { None };
        }
        let held = |since: Option<i64>, hold: i64| since.is_some_and(|at| now - at >= hold);
        let mut next = self.level;
        for level in [Level::Severe, Level::Elevated] {
            if level > self.level && slot(level).is_some_and(|i| held(self.entering[i], self.hold_up_ms)) {
                next = level;
                break;
            }
        }
        if next == self.level {
            while let Some(i) = slot(next) {
                if !held(self.leaving[i], self.hold_down_ms) {
                    break;
                }
                next = if next == Level::Severe { Level::Elevated } else { Level::None };
            }
        }
        if next != self.level {
            self.level = next;
            self.since = (next != Level::None).then_some(now);
        }
        self.signal()
    }
}

fn pick(severe: bool, elevated: bool) -> Level {
    if severe {
        Level::Severe
    } else if elevated {
        Level::Elevated
    } else {
        Level::None
    }
}

/// Processor, from the idle share of the whole machine (Windows has no load
/// average): elevated under 10% idle, severe under 3%; exit at 20% / 6%.
pub fn cpu_levels(used_percent: f64) -> (Level, Level) {
    let idle = 100.0 - used_percent;
    (pick(idle < 3.0, idle < 10.0), pick(idle < 6.0, idle < 20.0))
}
pub const CPU_HOLD_UP_MS: i64 = 10_000;
pub const CPU_HOLD_DOWN_MS: i64 = 10_000;

/// Memory, from the available share and the commit charge.
pub fn memory_levels(available_bytes: u64, total_bytes: u64, commit_percent: Option<f64>) -> (Level, Level) {
    let available = if total_bytes == 0 { 100.0 } else { available_bytes as f64 * 100.0 / total_bytes as f64 };
    let commit = commit_percent.unwrap_or(0.0);
    (
        pick(available < 5.0 || commit > 95.0, available < 10.0 || commit > 90.0),
        pick(available < 7.0 || commit > 92.0, available < 15.0 || commit > 85.0),
    )
}
pub const MEMORY_HOLD_UP_MS: i64 = 6_000;
pub const MEMORY_HOLD_DOWN_MS: i64 = 10_000;

/// Free space on a drive Codevalanche uses: elevated under min(20 GB, 15%),
/// severe under min(5 GB, 5%); it leaves a level only 10% above its line.
pub fn disk_levels(free_bytes: u64, total_bytes: u64) -> (Level, Level) {
    let line = |bytes: u64, percent: f64| (bytes as f64).min(total_bytes as f64 * percent / 100.0);
    let free = free_bytes as f64;
    let (elevated, severe) = (line(20 * GB, 15.0), line(5 * GB, 5.0));
    (pick(free < severe, free < elevated), pick(free < severe * 1.1, free < elevated * 1.1))
}
pub const DISK_HOLD_UP_MS: i64 = 0;
pub const DISK_HOLD_DOWN_MS: i64 = 0;

/// Disk activity: the busiest physical disk's active time (100 - % Idle
/// Time, Task Manager's "Active time"): elevated from 80%, severe from 95%;
/// exit under 60% / 85%.
pub fn io_levels(active_percent: f64) -> (Level, Level) {
    (pick(active_percent >= 95.0, active_percent >= 80.0), pick(active_percent >= 85.0, active_percent >= 60.0))
}
pub const IO_HOLD_UP_MS: i64 = 15_000;
pub const IO_HOLD_DOWN_MS: i64 = 15_000;

#[cfg(test)]
mod tests {
    use super::*;

    fn cpu() -> Hysteresis {
        Hysteresis::new(CPU_HOLD_UP_MS, CPU_HOLD_DOWN_MS)
    }

    fn feed(h: &mut Hysteresis, from: i64, to: i64, used: f64) -> Signal {
        let mut last = h.signal();
        let mut t = from;
        while t <= to {
            let (enter, stay) = cpu_levels(used);
            last = h.update(t, enter, stay);
            t += 2_000;
        }
        last
    }

    #[test]
    fn a_short_spike_does_not_raise_the_level() {
        let mut h = cpu();
        assert_eq!(feed(&mut h, 0, 8_000, 99.0).level, Level::None);
        assert_eq!(feed(&mut h, 10_000, 12_000, 10.0).level, Level::None);
    }

    #[test]
    fn a_held_load_rises_and_names_since_when() {
        let mut h = cpu();
        let signal = feed(&mut h, 0, 10_000, 95.0);
        assert_eq!(signal, Signal { level: Level::Elevated, since: Some(10_000) });
        let signal = feed(&mut h, 12_000, 22_000, 99.0);
        assert_eq!(signal, Signal { level: Level::Severe, since: Some(22_000) });
    }

    #[test]
    fn it_comes_down_only_when_clearly_under_the_line_for_the_hold() {
        let mut h = cpu();
        feed(&mut h, 0, 10_000, 95.0);
        // 85% busy = 15% idle: out of the entering band, still inside the exit band.
        assert_eq!(feed(&mut h, 12_000, 60_000, 85.0).level, Level::Elevated);
        // 70% busy = 30% idle: clearly under; down after 10 s.
        assert_eq!(feed(&mut h, 62_000, 70_000, 70.0).level, Level::Elevated);
        let signal = feed(&mut h, 72_000, 72_000, 70.0);
        assert_eq!(signal, Signal { level: Level::None, since: None });
    }

    #[test]
    fn severe_falls_straight_to_none_when_the_load_is_gone() {
        let mut h = cpu();
        feed(&mut h, 0, 10_000, 99.0);
        assert_eq!(h.signal().level, Level::Severe);
        assert_eq!(feed(&mut h, 12_000, 22_000, 5.0).level, Level::None);
    }

    #[test]
    fn the_thresholds_are_the_ones_in_the_brief() {
        assert_eq!(cpu_levels(91.0).0, Level::Elevated);
        assert_eq!(cpu_levels(97.5).0, Level::Severe);
        assert_eq!(cpu_levels(85.0), (Level::None, Level::Elevated));
        assert_eq!(memory_levels(9, 100, None).0, Level::Elevated);
        assert_eq!(memory_levels(50, 100, Some(96.0)).0, Level::Severe);
        assert_eq!(memory_levels(12, 100, Some(50.0)), (Level::None, Level::Elevated));
        // 1 TB drive: lines are 20 GB / 5 GB (the smaller of size and share).
        let tb = 1024 * GB;
        assert_eq!(disk_levels(19 * GB, tb).0, Level::Elevated);
        assert_eq!(disk_levels(4 * GB, tb).0, Level::Severe);
        assert_eq!(disk_levels(21 * GB, tb), (Level::None, Level::Elevated));
        // 100 GB drive: 15 GB / 5 GB.
        assert_eq!(disk_levels(14 * GB, 100 * GB).0, Level::Elevated);
        assert_eq!(io_levels(81.0).0, Level::Elevated);
        assert_eq!(io_levels(96.0).0, Level::Severe);
        assert_eq!(io_levels(70.0), (Level::None, Level::Elevated));
    }

    #[test]
    fn a_zero_hold_signal_moves_at_once() {
        let mut h = Hysteresis::new(DISK_HOLD_UP_MS, DISK_HOLD_DOWN_MS);
        let (enter, stay) = disk_levels(GB, 100 * GB);
        assert_eq!(h.update(1, enter, stay).level, Level::Severe);
        let (enter, stay) = disk_levels(50 * GB, 100 * GB);
        assert_eq!(h.update(2, enter, stay), Signal { level: Level::None, since: None });
    }
}
