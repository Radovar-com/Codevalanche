//! The same declaration supplies the Rust fields, public names and JS field order.
use serde::Serialize;

macro_rules! view {
    ($name:ident { $($(#[$attr:meta])* $field:ident : $ty:ty => $wire:literal,)+ }) => {
        #[derive(Serialize)]
        pub(crate) struct $name {
            $($(#[$attr])* #[serde(rename = $wire)] pub(crate) $field: $ty,)+
        }
        impl $name {
            pub(crate) const FIELDS: &'static [&'static str] = &[$($wire,)+];
        }
    };
}

view!(Subject {
    #[serde(skip_serializing_if = "Option::is_none")]
    tenant_id: Option<String> => "tenantId",
    #[serde(skip_serializing_if = "Option::is_none")]
    user_id: Option<String> => "userId",
});
view!(Stats {
    total_runs: Option<u64> => "totalRuns",
    total_tokens: Option<f64> => "totalTokens",
    active_days: Option<usize> => "activeDays",
    current_streak_days: Option<u64> => "currentStreakDays",
    longest_streak_days: Option<u64> => "longestStreakDays",
    first_activity_date: Option<String> => "firstActivityDate",
    last_activity_date: Option<String> => "lastActivityDate",
});
view!(Day {
    date: String => "date",
    tokens: f64 => "tokens",
    runs: u64 => "runs",
    unreported_runs: u64 => "unreportedRuns",
});
view!(Driver {
    driver_id: String => "driverId",
    tokens: f64 => "tokens",
    runs: u64 => "runs",
    unreported_runs: u64 => "unreportedRuns",
});
view!(ModelTotals {
    driver_id: String => "driverId",
    model_id: String => "modelId",
    tokens: f64 => "tokens",
    runs: u64 => "runs",
    unreported_runs: u64 => "unreportedRuns",
    percent_of_tokens: f64 => "percentOfTokens",
});
view!(Snapshot {
    kind: String => "kind",
    stage: String => "stage",
    stats: Stats => "stats",
    heatmap: Vec<Day> => "heatmap",
    providers: Vec<Driver> => "providers",
});
view!(Unreported {
    driver_id: String => "driverId",
    runs: u64 => "runs",
});
view!(Coverage {
    counting_since: Option<String> => "countingSince",
    earlier_until: Option<String> => "earlierUntil",
    unreported_runs: u64 => "unreportedRuns",
    unreported_by: Vec<Unreported> => "unreportedBy",
});
view!(TopDriver {
    driver_id: String => "driverId",
    tokens: f64 => "tokens",
    runs: u64 => "runs",
    percent_of_tokens: f64 => "percentOfTokens",
});
view!(Peak {
    date: String => "date",
    tokens: f64 => "tokens",
    runs: u64 => "runs",
});
view!(MostWorked {
    title: String => "title",
    prompt_count: usize => "promptCount",
});
view!(Reasoning {
    effort: String => "effort",
    percent: f64 => "percent",
});
view!(Insights {
    top_provider: Option<TopDriver> => "topProvider",
    peak_day: Option<Peak> => "peakDay",
    most_active_hour: Option<u32> => "mostActiveHour",
    most_worked_project: Option<MostWorked> => "mostWorkedProject",
    top_reasoning: Option<Reasoning> => "topReasoning",
    total_threads: Option<usize> => "totalThreads",
    total_prompts: Option<u64> => "totalPrompts",
});
view!(Profile {
    subject: Subject => "subject",
    snapshot: Snapshot => "snapshot",
    coverage: Coverage => "coverage",
    models: Vec<ModelTotals> => "models",
    insights: Insights => "insights",
});
view!(Reply {
    ok: bool => "ok",
    profile: Profile => "profile",
});

pub(super) const KIND: &str = "ready";
pub(super) const STAGE: &str = "full";
