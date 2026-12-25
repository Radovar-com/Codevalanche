//! Time zones whose law changed after chrono-tz's data (IANA 2025b).
//!
//! The page asks the web view, whose ICU already has these changes (IANA
//! 2026e), so without them the two sides name different instants for the same
//! "every day at 09:00". Each zone here stops changing its clock: from `since`
//! on it keeps one offset. Remove a row once chrono-tz itself carries it;
//! `tests/_fixtures/automation-zone-rules.json` is read by both sides.
use chrono::{NaiveDateTime, TimeZone};
use chrono_tz::Tz;

/// The first instant (ms) from which chrono-tz differs, and the fixed zone the law keeps.
fn settled(zone: Tz) -> Option<(i64, Tz)> {
    Some(match zone {
        // Morocco left +01 on 20 September 2026 and stays on GMT.
        Tz::Africa__Casablanca | Tz::Africa__El_Aaiun => (1_789_866_000_000, Tz::Etc__GMT),
        // Canada, 1 November 2026: these stay on their summer time.
        Tz::America__Vancouver | Tz::Canada__Pacific => (1_793_523_600_000, Tz::Etc__GMTPlus7),
        Tz::America__Edmonton | Tz::America__Inuvik | Tz::America__Yellowknife | Tz::Canada__Mountain => {
            (1_793_520_000_000, Tz::Etc__GMTPlus6)
        }
        Tz::America__Winnipeg | Tz::America__Rainy_River | Tz::Canada__Central => {
            (1_793_516_400_000, Tz::Etc__GMTPlus5)
        }
        _ => return None,
    })
}

/// The zone whose rules hold at an instant.
pub(crate) fn zone_at(zone: Tz, utc_ms: i64) -> Tz {
    settled(zone).filter(|(since, _)| utc_ms >= *since).map_or(zone, |(_, fixed)| fixed)
}

/// The zone whose rules turn a wall-clock time into an instant.
pub(crate) fn zone_for_wall(zone: Tz, wall: &NaiveDateTime) -> Tz {
    settled(zone)
        .filter(|(since, fixed)| {
            fixed.from_local_datetime(wall).earliest().is_some_and(|at| at.timestamp_millis() >= *since)
        })
        .map_or(zone, |(_, fixed)| fixed)
}
