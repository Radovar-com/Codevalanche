//! Both shell platforms use the same receipts. The command adapter alone
//! decides when a refusal applies.
use super::*;

choices!(Gender { Female => "female", Male => "male", Unknown => "unknown", });
choices!(HostError {
    Unauthorized => "unauthorized_sender",
    Worker => "voice_synthesis_worker_failed",
    Unsupported => "voice_synthesis_unsupported_platform",
});
choices!(UnavailableCode { Unavailable => "voice_synthesis_unavailable", });
choices!(InvalidCode { Invalid => "voice_synthesis_request_invalid", });

record!(HostVoice {
    id: String => "id", display_name: String => "displayName", language: String => "language", gender: Gender => "gender",
});
record!(Listed {
    ok: Flag<true> => "ok", voices: Vec<HostVoice> => "voices", default_voice_id: String => "defaultVoiceId",
});
record!(Spoken {
    ok: Flag<true> => "ok", voice_id: String => "voiceId", bytes: usize => "bytes", wav_base64: String => "wavBase64",
});
record!(HostFailure { ok: Flag<false> => "ok", error: HostError => "error", });
record!(HostUnavailable {
    ok: Flag<false> => "ok", error: UnavailableCode => "error", detail: String => "detail",
});
record!(Invalid { ok: Flag<false> => "ok", error: InvalidCode => "error", });
replies!(ListVoices { Listed(Listed), Failed(HostFailure), Unavailable(HostUnavailable), });
replies!(Speak { Spoken(Spoken), Failed(HostFailure), Unavailable(HostUnavailable), Invalid(Invalid), });

impl ListVoices {
    pub fn wire(self) -> Value {
        json!(self)
    }
}
impl Speak {
    pub fn wire(self) -> Value {
        json!(self)
    }
}
