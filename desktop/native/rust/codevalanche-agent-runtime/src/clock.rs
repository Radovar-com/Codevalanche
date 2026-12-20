use chrono::{SecondsFormat, Utc};
pub trait RuntimeClock: Send + Sync {
    fn now(&self) -> String;
    fn unix_ms(&self) -> u64;
}
#[derive(Default)]
pub struct RealClock;
impl RuntimeClock for RealClock {
    fn now(&self) -> String {
        Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
    }
    fn unix_ms(&self) -> u64 {
        Utc::now().timestamp_millis().max(0) as u64
    }
}
