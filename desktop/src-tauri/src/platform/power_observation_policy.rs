//! Numeric conversion at the IOKit / Quartz boundary.

pub(super) fn idle_seconds(seconds: f64) -> u64 {
    if seconds.is_finite() && seconds >= 0.0 {
        seconds as u64
    } else {
        0
    }
}

pub(super) fn capacity_percent(current: i64, maximum: i64) -> u8 {
    if current < 0 || maximum <= 0 {
        return 255;
    }
    ((i128::from(current) * 100 / i128::from(maximum)).min(100)) as u8
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_time_preserves_elapsed_whole_seconds_and_rejects_invalid_readings() {
        assert_eq!(idle_seconds(123.75), 123);
        for reading in [-1.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert_eq!(idle_seconds(reading), 0);
        }
    }

    #[test]
    fn capacity_is_relative_to_the_reported_maximum_not_assumed_to_be_percent() {
        assert_eq!(capacity_percent(24, 100), 24);
        assert_eq!(capacity_percent(1_350, 3_000), 45);
        assert_eq!(capacity_percent(0, 3_000), 0);
    }

    #[test]
    fn absent_or_invalid_capacity_is_unknown_and_charge_is_bounded() {
        assert_eq!(capacity_percent(10, 0), 255);
        assert_eq!(capacity_percent(-1, 100), 255);
        assert_eq!(capacity_percent(100, -1), 255);
        assert_eq!(capacity_percent(101, 100), 100);
        assert_eq!(capacity_percent(i64::MAX, i64::MAX), 100);
    }
}
