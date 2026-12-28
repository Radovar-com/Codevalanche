//! The microphone stream of a voice conversation, as the native side hears
//! it: is this speech (Silero, `analyze`), and whose voice is it (`voiceprint`).
//!
//! WHOSE VOICE (11 Nov 2026). The page sends every 100 ms of microphone audio
//! here already, in order, for the speech probability. The stream now keeps the
//! last twelve seconds of it, so the page can ask for the voice of what was
//! just said without sending the audio a second time: `voiceprint` answers with
//! the speaker embedding of the last N milliseconds (`codevalanche-voice`,
//! `speaker.rs`). It never takes the stream's `busy` turn: a comparison running
//! must not make the next 100 ms of listening fail. The speaker model ships
//! inside the installer with the natural voice; where it is absent (a voice
//! downloaded by an older version) the answer is 404 and the page stops asking.
use super::{contract::parse_activity, fs, text, VoiceConfig};
use crate::{
    http::{Request, Response},
    Context, Error, Result,
};
use base64::Engine;
use codevalanche_voice::{
    neural::NeuralStream,
    runtime::OrtRuntime,
    speaker::{SpeakerModel, SPEAKER_MAX_SAMPLES},
};
use serde_json::Value;
use super::replies::{Ack, Activity, Failure, Flag, Focus, Print, Score, Silent};
use std::{
    collections::{BTreeMap, VecDeque},
    sync::{
        atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
struct Stream {
    actor: (String, String),
    sequence: AtomicI64,
    epoch: AtomicU64,
    busy: AtomicBool,
    last_used: AtomicI64,
    model: Mutex<Option<NeuralStream>>,
    /// The newest microphone audio of this stream, for `voiceprint`.
    heard: Mutex<VecDeque<i16>>,
}
/// Where the speaker model stands under the natural voice's folder.
pub const SPEAKER_MODEL: &str = "speaker/campplus.onnx";
const HEARD_SAMPLES: usize = SPEAKER_MAX_SAMPLES + 2 * 16_000;
struct Inner {
    config: Arc<VoiceConfig>,
    streams: Mutex<BTreeMap<String, Arc<Stream>>>,
    speaker: Mutex<Option<SpeakerModel>>,
    speaker_absent: AtomicBool,
    generation: AtomicU64,
    started: AtomicBool,
    disposed: AtomicBool,
}
pub struct NeuralHost {
    inner: Arc<Inner>,
}
fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}
fn err(code: &str) -> Error {
    Error::new(
        match code {
            "neural_activity_session_forbidden" => 403,
            "voiceprint_unavailable" => 404,
            "neural_activity_session_limit" => 429,
            "neural_activity_sequence" | "neural_activity_busy" | "neural_activity_closed" => 409,
            _ => 503,
        },
        "",
        code,
    )
}
impl NeuralHost {
    pub fn new(config: Arc<VoiceConfig>) -> Self {
        Self {
            inner: Arc::new(Inner {
                config,
                streams: Mutex::new(BTreeMap::new()),
                speaker: Mutex::new(None),
                speaker_absent: AtomicBool::new(false),
                generation: AtomicU64::new(0),
                started: AtomicBool::new(false),
                disposed: AtomicBool::new(false),
            }),
        }
    }
    fn start_timer(&self) {
        if self.inner.started.swap(true, Ordering::AcqRel) {
            return;
        }
        let weak = Arc::downgrade(&self.inner);
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(1));
            let Some(inner) = weak.upgrade() else { break };
            if inner.disposed.load(Ordering::Acquire) {
                break;
            }
            NeuralHost { inner }.sweep();
        });
    }
    pub fn sweep(&self) {
        let now = (self.inner.config.clock)();
        let mut streams = lock(&self.inner.streams);
        streams.retain(|_, stream| {
            stream.busy.load(Ordering::Acquire)
                || now - stream.last_used.load(Ordering::Acquire) <= 30_000
        });
        // Nobody is listening any more: the speaker model goes with the last stream, and is loaded again by
        // the next conversation's first question. `try_lock`: a comparison still running keeps it.
        if streams.is_empty() {
            if let Ok(mut speaker) = self.inner.speaker.try_lock() {
                *speaker = None;
            }
        }
    }
    pub fn close(&self, ctx: &Context, id: &str) -> Result<Activity> {
        let mut streams = lock(&self.inner.streams);
        if let Some(stream) = streams.get(id) {
            if stream.actor
                != (
                    ctx.projects.tenant_id.clone(),
                    ctx.projects.owner_id.clone(),
                )
            {
                return Err(err("neural_activity_session_forbidden"));
            }
            stream.epoch.fetch_add(1, Ordering::AcqRel);
        }
        streams.remove(id);
        Ok(Activity::Close(Ack { ok: Flag }))
    }
    fn current(&self, id: &str, stream: &Arc<Stream>, epoch: u64) -> bool {
        stream.epoch.load(Ordering::Acquire) == epoch
            && lock(&self.inner.streams)
                .get(id)
                .is_some_and(|s| Arc::ptr_eq(s, stream))
    }
    pub fn analyze(&self, ctx: &Context, request: &Value) -> Result<Activity> {
        self.sweep();
        self.start_timer();
        let id = text(request, "sessionId");
        let sequence = request["sequence"]
            .as_u64()
            .ok_or_else(|| err("neural_activity_sequence"))?;
        let actor = (
            ctx.projects.tenant_id.clone(),
            ctx.projects.owner_id.clone(),
        );
        let now = (self.inner.config.clock)();
        let stream = {
            let mut streams = lock(&self.inner.streams);
            if let Some(stream) = streams.get(id) {
                if stream.actor != actor {
                    return Err(err("neural_activity_session_forbidden"));
                }
                if stream.busy.load(Ordering::Acquire) {
                    return Err(err("neural_activity_busy"));
                }
                if sequence as i64 != stream.sequence.load(Ordering::Acquire) + 1 {
                    return Err(err("neural_activity_sequence"));
                }
                stream.clone()
            } else {
                if sequence != 0 {
                    return Err(err("neural_activity_sequence"));
                }
                if streams.values().filter(|s| s.actor == actor).count() >= 4 {
                    return Err(err("neural_activity_session_limit"));
                }
                let stream = Arc::new(Stream {
                    actor,
                    sequence: AtomicI64::new(-1),
                    epoch: AtomicU64::new(self.inner.generation.fetch_add(1, Ordering::AcqRel) + 1),
                    busy: AtomicBool::new(false),
                    last_used: AtomicI64::new(now),
                    model: Mutex::new(None),
                    heard: Mutex::new(VecDeque::new()),
                });
                streams.insert(id.into(), stream.clone());
                stream
            }
        };
        if stream
            .busy
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err(err("neural_activity_busy"));
        }
        let epoch = stream.epoch.load(Ordering::Acquire);
        stream.last_used.store(now, Ordering::Release);
        let result = (|| {
            let mut model = lock(&stream.model);
            if model.is_none() {
                let file = fs::path(
                    &self.inner.config.natural_root,
                    "vad/silero_vad.onnx",
                    false,
                )
                .map_err(|_| err("neural_activity_unavailable"))?;
                let ort = OrtRuntime::load(&self.inner.config.ort_library)
                    .map_err(|_| err("neural_activity_unavailable"))?;
                *model = Some(
                    NeuralStream::load(&ort, &file)
                        .map_err(|_| err("neural_activity_unavailable"))?,
                )
            }
            if !self.current(id, &stream, epoch) {
                return Err(err("neural_activity_closed"));
            }
            let decoder = base64::engine::GeneralPurpose::new(
                &base64::alphabet::STANDARD,
                base64::engine::GeneralPurposeConfig::new().with_decode_allow_trailing_bits(true),
            );
            let bytes = decoder
                .decode(text(request, "audioBase64"))
                .map_err(|_| err("neural_activity_unavailable"))?;
            let pcm = bytes
                .chunks_exact(2)
                .map(|s| i16::from_le_bytes([s[0], s[1]]))
                .collect::<Vec<_>>();
            {
                let mut heard = lock(&stream.heard);
                heard.extend(pcm.iter().copied());
                let extra = heard.len().saturating_sub(HEARD_SAMPLES);
                heard.drain(..extra);
            }
            let probability = model
                .as_mut()
                .unwrap()
                .analyze(&pcm)
                .map_err(|_| err("neural_activity_unavailable"))?;
            if !self.current(id, &stream, epoch) {
                return Err(err("neural_activity_closed"));
            }
            stream.sequence.store(sequence as i64, Ordering::Release);
            stream
                .last_used
                .store((self.inner.config.clock)(), Ordering::Release);
            Ok(Activity::Analyze(Score { ok: Flag, sequence, probability }))
        })();
        if result.is_err() {
            let mut streams = lock(&self.inner.streams);
            if streams.get(id).is_some_and(|s| Arc::ptr_eq(s, &stream)) {
                streams.remove(id);
            }
        }
        stream.busy.store(false, Ordering::Release);
        result
    }
    /// The voice of the last `milliseconds` this stream heard: a unit-length
    /// embedding, how much speech it stands on and how loud that speech was,
    /// or `null` when there was too little speech to say (or the stream is new
    /// and has heard nothing).
    pub fn voiceprint(&self, ctx: &Context, request: &Value) -> Result<Activity> {
        const NOTHING: fn() -> Activity = || Activity::Silent(Silent { ok: Flag, speech_ms: 0, embedding: () });
        if self.inner.speaker_absent.load(Ordering::Acquire) {
            return Err(err("voiceprint_unavailable"));
        }
        let stream = lock(&self.inner.streams)
            .get(text(request, "sessionId"))
            .cloned();
        let Some(stream) = stream else {
            return Ok(NOTHING());
        };
        if stream.actor
            != (
                ctx.projects.tenant_id.clone(),
                ctx.projects.owner_id.clone(),
            )
        {
            return Err(err("neural_activity_session_forbidden"));
        }
        let wanted = request["milliseconds"].as_u64().unwrap_or(0) as usize * 16;
        let pcm: Vec<i16> = {
            let heard = lock(&stream.heard);
            let take = wanted.min(heard.len()).min(SPEAKER_MAX_SAMPLES);
            heard.iter().skip(heard.len() - take).copied().collect()
        };
        stream
            .last_used
            .store((self.inner.config.clock)(), Ordering::Release);
        let mut model = lock(&self.inner.speaker);
        if model.is_none() {
            let loaded = fs::path(&self.inner.config.natural_root, SPEAKER_MODEL, false)
                .ok()
                .and_then(|file| {
                    let ort = OrtRuntime::load(&self.inner.config.ort_library).ok()?;
                    SpeakerModel::load(&ort, &file).ok()
                });
            let Some(loaded) = loaded else {
                self.inner.speaker_absent.store(true, Ordering::Release);
                return Err(err("voiceprint_unavailable"));
            };
            *model = Some(loaded);
        }
        let print = model
            .as_mut()
            .unwrap()
            .embed(&pcm)
            .map_err(|_| err("neural_activity_unavailable"))?;
        Ok(match print {
            Some(print) => {
                Activity::Print(Print { ok: Flag, speech_ms: print.speech_ms, level: print.level, embedding: print.embedding })
            }
            None => NOTHING(),
        })
    }
    pub fn resident_sessions(&self) -> usize {
        lock(&self.inner.streams)
            .values()
            .filter(|s| lock(&s.model).is_some())
            .count()
    }
    pub fn dispose(&self) {
        self.inner.disposed.store(true, Ordering::Release);
        let mut streams = lock(&self.inner.streams);
        for stream in streams.values() {
            stream.epoch.fetch_add(1, Ordering::AcqRel);
        }
        streams.clear();
        *lock(&self.inner.speaker) = None;
    }
    pub fn handle(&self, ctx: &Context, request: &Request<'_>) -> Result<Response> {
        if request.method != "POST" {
            return Err(Error::new(405, "", "Method not allowed."));
        }
        let failure = |message: &str, status| Activity::Failed(Failure::new(message)).send(status);
        if request
            .header("content-length")
            .and_then(|s| s.parse::<u64>().ok())
            .is_some_and(|n| n > 9000)
        {
            return failure("neural_activity_invalid_input", 413);
        }
        if request.body.is_empty() || request.body.len() > 9000 {
            return failure("neural_activity_invalid_input", 400);
        }
        let parsed = serde_json::from_slice::<Value>(request.body)
            .ok()
            .map(|v| parse_activity(&v))
            .unwrap_or(Value::Null);
        if parsed.is_null() {
            return failure("neural_activity_invalid_input", 400);
        }
        if parsed["action"] == "mediaFocus" {
            #[cfg(windows)]
            let supported = super::media_focus::set(ctx, text(&parsed, "sessionId"), parsed["active"] == true);
            #[cfg(not(windows))]
            let supported = false;
            return Activity::Focus(Focus { ok: Flag, supported }).send(200);
        }
        let result = if parsed["action"] == "close" {
            self.close(ctx, text(&parsed, "sessionId"))
        } else if parsed["action"] == "voiceprint" {
            self.voiceprint(ctx, &parsed)
        } else {
            self.analyze(ctx, &parsed)
        };
        match result {
            Ok(value) => value.send(200),
            Err(error) => failure(&error.message, error.status),
        }
    }
}
