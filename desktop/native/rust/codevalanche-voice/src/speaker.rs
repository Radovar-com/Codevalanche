//! Whose voice is it: a speaker embedding for a stretch of microphone audio.
//!
//! Voice mode listens to a room, not to a person: a television, a song with
//! words or a colleague at the next desk are speech too, and what they said
//! reached the agent as the person's own message. CAM++ (WeSpeaker, trained on
//! VoxCeleb) turns speech into 512 numbers that stay close for one person and
//! far apart for two, in any language; the page keeps the numbers of the
//! person who started the conversation and compares.
//!
//! The front end is Kaldi's fbank exactly as WeSpeaker computes it (25 ms
//! Hamming frames every 10 ms, DC removed, pre-emphasis 0.97, a 512-point FFT,
//! 80 mel bins from 20 Hz to 8 kHz, natural log, the mean over time removed),
//! written out here so that no audio library is needed. The model is the
//! 16-bit copy the installer ships (`scripts/voice/make-natural-voice-bundle.py`):
//! its numbers match the original's to five decimals.
use crate::{
    error,
    runtime::{floats, verify_file, OrtRuntime},
    Result,
};
use ort::{session::Session, value::Tensor};
use std::path::Path;

pub const SPEAKER_RATE: usize = 16_000;
pub const SPEAKER_DIMENSIONS: usize = 512;
/// More audio than this adds nothing a comparison needs; the newest is kept.
pub const SPEAKER_MAX_SAMPLES: usize = 10 * SPEAKER_RATE;
/// Less speech than this says too little about a voice to be compared at all.
pub const SPEAKER_MIN_SPEECH_SAMPLES: usize = SPEAKER_RATE / 2;
const FRAME: usize = 400;
const SHIFT: usize = 160;
const FFT: usize = 512;
const MELS: usize = 80;
const MODEL_SIZE: u64 = 14_946_777;
const MODEL_SHA256: &str = "1dbf5113586cf8cfb2975e44df8acc696999fd601a9964613e9de1d15c508b9c";

#[derive(Debug, Clone, PartialEq)]
pub struct Voiceprint {
    /// Unit length, so the similarity of two voices is their dot product.
    pub embedding: Vec<f32>,
    /// How much of the audio was speech, which is what the numbers stand on.
    pub speech_ms: u32,
    /// How loud that speech was at the microphone (RMS, 0 to 1). The person
    /// talking to the app is usually nearer than a television: a hint for the
    /// page, never a verdict.
    pub level: f32,
}

pub struct SpeakerModel {
    model: Session,
}
impl SpeakerModel {
    pub fn load(runtime: &OrtRuntime, model: &Path) -> Result<Self> {
        if !model.is_absolute() {
            return Err(error("Speaker model path must be absolute"));
        }
        verify_file(model, MODEL_SIZE, MODEL_SHA256)?;
        Ok(Self {
            model: runtime.session(model, 2)?,
        })
    }
    /// The voice in `pcm` (16 kHz mono), or `None` when it holds too little
    /// speech to say. Silence is left out first: a pause is nobody's voice.
    pub fn embed(&mut self, pcm: &[i16]) -> Result<Option<Voiceprint>> {
        let newest = &pcm[pcm.len().saturating_sub(SPEAKER_MAX_SAMPLES)..];
        let speech = speech_samples(newest);
        if speech.len() < SPEAKER_MIN_SPEECH_SAMPLES {
            return Ok(None);
        }
        let (frames, features) = speaker_features(&speech);
        if frames == 0 {
            return Ok(None);
        }
        let outputs = self.model.run(ort::inputs![
            "feats" => Tensor::from_array(([1, frames, MELS], features))?
        ])?;
        let raw = floats(&outputs, "embs", SPEAKER_DIMENSIONS)?;
        if raw.len() != SPEAKER_DIMENSIONS {
            return Err(error("speaker_model_output"));
        }
        let norm = raw.iter().map(|v| (*v as f64).powi(2)).sum::<f64>().sqrt();
        if !(norm.is_finite() && norm > 0.) {
            return Err(error("speaker_model_output"));
        }
        let level = (speech.iter().map(|&s| (s as f64 / 32768.).powi(2)).sum::<f64>() / speech.len() as f64).sqrt();
        Ok(Some(Voiceprint {
            embedding: raw.iter().map(|v| (*v as f64 / norm) as f32).collect(),
            speech_ms: (speech.len() * 1000 / SPEAKER_RATE) as u32,
            level: level as f32,
        }))
    }
}

/// The 10 ms pieces that carry sound: louder than 3% of the loudest one.
pub fn speech_samples(pcm: &[i16]) -> Vec<i16> {
    const PIECE: usize = SPEAKER_RATE / 100;
    let levels: Vec<f64> = pcm
        .chunks_exact(PIECE)
        .map(|piece| (piece.iter().map(|&s| (s as f64).powi(2)).sum::<f64>() / PIECE as f64).sqrt())
        .collect();
    let loudest = levels.iter().copied().fold(0., f64::max);
    if loudest <= 0. {
        return vec![];
    }
    pcm.chunks_exact(PIECE)
        .zip(&levels)
        .filter(|(_, &level)| level > 0.03 * loudest)
        .flat_map(|(piece, _)| piece.iter().copied())
        .collect()
}

fn mel(hz: f64) -> f64 {
    1127. * (1. + hz / 700.).ln()
}

/// In-place radix-2 FFT of `FFT` points.
fn fft(re: &mut [f64; FFT], im: &mut [f64; FFT]) {
    let mut j = 0;
    for i in 1..FFT {
        let mut bit = FFT >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut size = 2;
    while size <= FFT {
        let angle = -2. * std::f64::consts::PI / size as f64;
        let (step_re, step_im) = (angle.cos(), angle.sin());
        for start in (0..FFT).step_by(size) {
            let (mut w_re, mut w_im) = (1., 0.);
            for k in 0..size / 2 {
                let (a, b) = (start + k, start + k + size / 2);
                let (t_re, t_im) = (re[b] * w_re - im[b] * w_im, re[b] * w_im + im[b] * w_re);
                re[b] = re[a] - t_re;
                im[b] = im[a] - t_im;
                re[a] += t_re;
                im[a] += t_im;
                let next = w_re * step_re - w_im * step_im;
                w_im = w_re * step_im + w_im * step_re;
                w_re = next;
            }
        }
        size <<= 1;
    }
}

/// Kaldi fbank with the mean over time removed: `(frames, frames x 80 values)`.
pub fn speaker_features(samples: &[i16]) -> (usize, Vec<f32>) {
    if samples.len() < FRAME {
        return (0, vec![]);
    }
    let frames = 1 + (samples.len() - FRAME) / SHIFT;
    let window: Vec<f64> = (0..FRAME)
        .map(|n| 0.54 - 0.46 * (2. * std::f64::consts::PI * n as f64 / (FRAME - 1) as f64).cos())
        .collect();
    // Triangles on the mel scale over the bins below Nyquist, as Kaldi lays them.
    let bins = FFT / 2;
    let (low, high) = (mel(20.), mel(SPEAKER_RATE as f64 / 2.));
    let delta = (high - low) / (MELS + 1) as f64;
    let bin_mel: Vec<f64> = (0..bins).map(|i| mel(SPEAKER_RATE as f64 / FFT as f64 * i as f64)).collect();
    let filters: Vec<Vec<(usize, f64)>> = (0..MELS)
        .map(|m| {
            let (left, center, right) = (low + m as f64 * delta, low + (m + 1) as f64 * delta, low + (m + 2) as f64 * delta);
            bin_mel
                .iter()
                .enumerate()
                .filter_map(|(bin, &at)| {
                    let weight = ((at - left) / (center - left)).min((right - at) / (right - center));
                    (weight > 0.).then_some((bin, weight))
                })
                .collect()
        })
        .collect();
    let mut values = vec![0f64; frames * MELS];
    let (mut re, mut im) = ([0f64; FFT], [0f64; FFT]);
    for frame in 0..frames {
        let piece = &samples[frame * SHIFT..frame * SHIFT + FRAME];
        let mean = piece.iter().map(|&s| s as f64).sum::<f64>() / FRAME as f64;
        re.fill(0.);
        im.fill(0.);
        let mut previous = piece[0] as f64 - mean;
        for (n, &sample) in piece.iter().enumerate() {
            let current = sample as f64 - mean;
            re[n] = (current - 0.97 * previous) * window[n];
            previous = current;
        }
        fft(&mut re, &mut im);
        for (m, filter) in filters.iter().enumerate() {
            let energy: f64 = filter.iter().map(|&(bin, weight)| weight * (re[bin] * re[bin] + im[bin] * im[bin])).sum();
            values[frame * MELS + m] = energy.max(f32::EPSILON as f64).ln();
        }
    }
    for m in 0..MELS {
        let mean = (0..frames).map(|frame| values[frame * MELS + m]).sum::<f64>() / frames as f64;
        for frame in 0..frames {
            values[frame * MELS + m] -= mean;
        }
    }
    (frames, values.into_iter().map(|v| v as f32).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One second of three tones under a slow swell; the same formula made the reference numbers.
    fn tones() -> Vec<i16> {
        (0..SPEAKER_RATE)
            .map(|n| {
                let t = n as f64 / SPEAKER_RATE as f64;
                let tau = 2. * std::f64::consts::PI;
                let v = (0.6 + 0.4 * (tau * 3. * t).sin())
                    * (0.3 * (tau * 220. * t).sin() + 0.2 * (tau * 1330. * t + 0.5).sin() + 0.1 * (tau * 3100. * t).sin());
                (v * 20000. + 0.5).floor() as i16
            })
            .collect()
    }

    #[test]
    fn the_features_are_kaldi_fbank_as_wespeaker_computes_it() {
        // Reference: torchaudio.compliance.kaldi.fbank(num_mel_bins=80, frame_length=25, frame_shift=10, dither=0,
        // window_type="hamming", use_energy=False) minus its mean over time, reproduced in numpy (11 Nov 2026).
        let pcm = tones();
        assert_eq!(&pcm[1..6], &[3487, 3803, 2453, 1298, 1351]);
        let (frames, values) = speaker_features(&pcm);
        assert_eq!((frames, values.len()), (98, 98 * 80));
        let expected = [
            (0, [2.10231, 0.77457, -0.57990, 1.24565]),
            (50, [1.33310, 0.00967, -0.56185, 1.18082]),
            (97, [0.40125, -0.24066, -1.30614, -0.22348]),
        ];
        for (frame, row) in expected {
            for (value, bin) in row.iter().zip([0, 10, 40, 79]) {
                let got = values[frame * 80 + bin] as f64;
                assert!((got - value).abs() < 2e-4, "frame {frame} bin {bin}: {got} != {value}");
            }
        }
        let total: f64 = values.iter().map(|v| v.abs() as f64).sum();
        assert!((total - 8201.0353).abs() < 0.05, "{total}");
    }

    #[test]
    fn silence_is_nobodys_voice() {
        // A pause between words is left out; a clip that is only a pause has no speech at all.
        assert!(speech_samples(&[0; 16_000]).is_empty());
        let mut clip = vec![0i16; 8_000];
        clip.extend(tones().iter().take(4_800));
        clip.extend(vec![0i16; 3_200]);
        assert_eq!(speech_samples(&clip).len(), 4_800);
        assert_eq!(speaker_features(&[0; 399]).0, 0);
    }
}
