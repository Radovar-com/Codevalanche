use serde::{Deserialize, Serialize};
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Frame {
    #[serde(default)]
    pub samples: Vec<i16>,
    pub rms: f64,
    #[serde(default)]
    pub peak: f64,
    #[serde(default)]
    pub speech_probability: Option<f64>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub phase: String,
    pub noise_floor: f64,
    pub phase_frames: u32,
    pub calibration_frames: u32,
    pub has_detected_speech: bool,
    pub silence_frames_since_speech: u32,
}
impl Default for State {
    fn default() -> Self {
        Self {
            phase: "calibrating".into(),
            noise_floor: 0.,
            phase_frames: 0,
            calibration_frames: 0,
            has_detected_speech: false,
            silence_frames_since_speech: 0,
        }
    }
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub silence_ms: Option<u32>,
}
#[derive(Debug, Clone, Serialize)]
pub struct Step {
    pub state: State,
    pub event: Event,
    pub retain: bool,
}
#[derive(Debug, Clone)]
pub struct Options {
    pub attack_ratio: f64,
    pub release_ratio: f64,
    pub attack_frames: u32,
    pub release_frames: u32,
    pub calibration_frames: u32,
    pub absolute_floor: f64,
}
impl Default for Options {
    fn default() -> Self {
        Self {
            attack_ratio: 3.5,
            release_ratio: 1.8,
            attack_frames: 3,
            release_frames: 30,
            calibration_frames: 10,
            absolute_floor: 0.005,
        }
    }
}
fn step(state: State, kind: &'static str, retain: bool) -> Step {
    Step {
        state,
        event: Event {
            kind,
            silence_ms: None,
        },
        retain,
    }
}
fn level(frame: &Frame) -> f64 {
    if frame.rms.is_finite() {
        frame.rms.max(0.)
    } else {
        0.
    }
}
pub fn reduce(state: &State, frame: &Frame, options: &Options) -> Step {
    let mut next = state.clone();
    let level = level(frame);
    if state.phase == "calibrating" {
        let seen = state.calibration_frames + 1;
        next.noise_floor += (level - state.noise_floor) / seen as f64;
        next.calibration_frames = seen;
        if seen < options.calibration_frames {
            next.phase_frames = seen;
            return step(next, "calibrating", true);
        }
        next.phase = "silence".into();
        next.phase_frames = 0;
        next.silence_frames_since_speech = 0;
        return step(next, "silence", true);
    }
    let neural = frame
        .speech_probability
        .filter(|v| v.is_finite() && (0.0..=1.0).contains(v));
    let audible = level >= options.absolute_floor * 0.2;
    let attack = neural
        .map(|v| v >= 0.5 && audible)
        .unwrap_or(level > (state.noise_floor * options.attack_ratio).max(options.absolute_floor));
    let release = neural.map(|v| v >= 0.35 && audible).unwrap_or(
        level > (state.noise_floor * options.release_ratio).max(options.absolute_floor * 0.6),
    );
    if state.phase == "silence" {
        if attack {
            next.phase_frames += 1;
            if next.phase_frames >= options.attack_frames {
                next.phase = "speech".into();
                next.phase_frames = 0;
                next.has_detected_speech = true;
                next.silence_frames_since_speech = 0;
                return step(next, "speech-started", true);
            }
            return step(next, "silence", true);
        }
        next.noise_floor += (level - state.noise_floor)
            * if level < state.noise_floor {
                0.25
            } else {
                0.02
            };
        next.phase_frames = 0;
        next.silence_frames_since_speech = if state.has_detected_speech {
            state.silence_frames_since_speech + 1
        } else {
            0
        };
        return step(next, "silence", false);
    }
    if release {
        next.phase_frames = 0;
        next.silence_frames_since_speech = 0;
        return step(next, "speech", true);
    }
    next.phase_frames += 1;
    next.silence_frames_since_speech = next.phase_frames;
    if next.phase_frames >= options.release_frames {
        let silence = next.phase_frames * 20;
        next.phase = "silence".into();
        next.phase_frames = 0;
        let mut out = step(next, "speech-ended", true);
        out.event.silence_ms = Some(silence);
        return out;
    }
    step(next, "speech", true)
}
pub fn turn_ended(state: &State, silence_ms: f64) -> bool {
    state.has_detected_speech
        && silence_ms.is_finite()
        && silence_ms > 0.
        && state.silence_frames_since_speech as f64 * 20. >= silence_ms
}
pub fn select_speech(frames: &[Frame], options: &Options) -> (Vec<Frame>, bool) {
    let mut state = seed_offline(frames, options);
    let mut retained = vec![];
    for frame in frames {
        let out = reduce(&state, frame, options);
        state = out.state;
        if out.retain {
            retained.push(frame.clone());
        }
    }
    if state.has_detected_speech {
        (retained, true)
    } else {
        (vec![], false)
    }
}
fn seed_offline(frames: &[Frame], options: &Options) -> State {
    let mut state = State::default();
    let count = options.calibration_frames as usize;
    if count == 0 || frames.len() < count {
        return state;
    }
    let levels: Vec<f64> = frames.iter().map(level).collect();
    let lead = levels[..count].iter().sum::<f64>() / count as f64;
    let mut sorted = levels.clone();
    sorted.sort_by(f64::total_cmp);
    let quiet = sorted[(sorted.len() as f64 * 0.1).floor() as usize];
    let loud = lead > (quiet * 3.5).max(0.005);
    state.noise_floor = if loud && !opening_periodicity(frames, count) {
        lead
    } else {
        lead.min(quiet)
    };
    state.phase = "silence".into();
    state.calibration_frames = count as u32;
    state
}
fn opening_periodicity(frames: &[Frame], count: usize) -> bool {
    let samples: Vec<f64> = frames[..count]
        .iter()
        .flat_map(|f| f.samples.iter().map(|&s| s as f64))
        .collect();
    if samples.len() < 400 {
        return false;
    }
    let mean = samples.iter().sum::<f64>() / samples.len() as f64;
    for lag in (32..=200).step_by(4) {
        let (mut cross, mut left, mut right) = (0., 0., 0.);
        for i in lag..samples.len() {
            let a = samples[i] - mean;
            let b = samples[i - lag] - mean;
            cross += a * b;
            left += a * a;
            right += b * b;
        }
        if left > 0. && right > 0. && cross / (left * right).sqrt() > 0.55 {
            return true;
        }
    }
    false
}
