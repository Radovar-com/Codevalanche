use crate::activity::Frame;
use crate::{error, Result};

pub fn encode_pcm16(samples: &[f32]) -> Vec<i16> {
    samples
        .iter()
        .map(|&s| {
            let v = (s as f64).clamp(-1., 1.);
            (if v < 0. { v * 32768. } else { v * 32767. }) as i16
        })
        .collect()
}
pub fn decode_pcm16(samples: &[i16]) -> Vec<f32> {
    samples
        .iter()
        .map(|&s| (s as f64 / if s < 0 { 32768. } else { 32767. }) as f32)
        .collect()
}
pub fn rms(samples: &[f32]) -> f64 {
    if samples.is_empty() {
        0.
    } else {
        (samples
            .iter()
            .map(|&v| {
                let v = v as f64;
                v * v
            })
            .sum::<f64>()
            / samples.len() as f64)
            .sqrt()
    }
}
pub fn peak(samples: &[f32]) -> f64 {
    samples
        .iter()
        .map(|&v| (v as f64).abs())
        .fold(0., f64::max)
        .min(1.)
}
fn rates(source: f64, target: f64) -> Result<()> {
    if !source.is_finite() || source <= 0. || !target.is_finite() || target <= 0. {
        Err(error("Sample rates must be positive and finite"))
    } else {
        Ok(())
    }
}
pub fn resample(samples: &[f32], source: f64, target: f64) -> Result<Vec<f32>> {
    rates(source, target)?;
    if source == target || samples.is_empty() {
        return Ok(samples.to_vec());
    }
    let ratio = source / target;
    let len = ((samples.len() as f64 / ratio).floor() as usize).max(1);
    Ok((0..len)
        .map(|i| {
            let pos = i as f64 * ratio;
            let left = pos.floor() as usize;
            let weight = pos - left as f64;
            let a = samples.get(left).copied().unwrap_or(0.) as f64;
            let b = samples.get(left + 1).map(|v| *v as f64).unwrap_or(a);
            (a + (b - a) * weight) as f32
        })
        .collect())
}
pub struct Resampler {
    pending: Vec<f32>,
    source_offset: usize,
    source_count: usize,
    output_count: usize,
    source: f64,
    target: f64,
}
impl Resampler {
    pub fn new(source: f64, target: f64) -> Result<Self> {
        rates(source, target)?;
        Ok(Self {
            pending: vec![],
            source_offset: 0,
            source_count: 0,
            output_count: 0,
            source,
            target,
        })
    }
    pub fn push(&mut self, samples: &[f32]) -> Vec<f32> {
        if self.source == self.target {
            return samples.to_vec();
        }
        self.pending.extend_from_slice(samples);
        self.source_count += samples.len();
        self.read(false)
    }
    pub fn flush(&mut self) -> Vec<f32> {
        let tail = self.read(true);
        self.reset();
        tail
    }
    pub fn reset(&mut self) {
        self.pending.clear();
        self.source_offset = 0;
        self.source_count = 0;
        self.output_count = 0;
    }
    fn read(&mut self, final_block: bool) -> Vec<f32> {
        let wanted = (self.source_count as f64 * self.target / self.source).floor() as usize;
        let mut out = Vec::with_capacity(wanted - self.output_count);
        while self.output_count < wanted {
            let pos = self.output_count as f64 * self.source / self.target;
            let absolute_left = pos.floor() as usize;
            let left = absolute_left.saturating_sub(self.source_offset);
            let weight = pos - absolute_left as f64;
            if !final_block && weight > 0. && left + 1 >= self.pending.len() {
                break;
            }
            let a = self.pending.get(left).copied().unwrap_or(0.) as f64;
            let b = self.pending.get(left + 1).map(|v| *v as f64).unwrap_or(a);
            out.push((a + (b - a) * weight) as f32);
            self.output_count += 1;
        }
        let consumed = self.pending.len().min(
            (self.output_count as f64 * self.source / self.target).floor() as usize
                - self.source_offset,
        );
        self.pending.drain(..consumed);
        self.source_offset += consumed;
        out
    }
}
pub struct FrameAssembler {
    carry: Vec<f32>,
    frame_samples: usize,
}
impl Default for FrameAssembler {
    fn default() -> Self {
        Self {
            carry: vec![],
            frame_samples: 320,
        }
    }
}
impl FrameAssembler {
    pub fn new(frame_samples: usize) -> Result<Self> {
        if frame_samples == 0 {
            return Err(error("Frame size must be positive"));
        }
        Ok(Self {
            carry: vec![],
            frame_samples,
        })
    }
    pub fn push(&mut self, samples: &[f32]) -> Vec<Frame> {
        self.carry.extend_from_slice(samples);
        let count = self.carry.len() / self.frame_samples;
        let frames = self.carry[..count * self.frame_samples]
            .chunks(self.frame_samples)
            .map(frame)
            .collect();
        self.carry.drain(..count * self.frame_samples);
        frames
    }
    pub fn flush(&mut self) -> Option<Frame> {
        if self.carry.is_empty() {
            return None;
        }
        self.carry.resize(self.frame_samples, 0.);
        let out = frame(&self.carry);
        self.carry.clear();
        Some(out)
    }
    pub fn reset(&mut self) {
        self.carry.clear();
    }
    pub fn pending_samples(&self) -> usize {
        self.carry.len()
    }
}
fn frame(samples: &[f32]) -> Frame {
    Frame {
        samples: encode_pcm16(samples),
        rms: rms(samples),
        peak: peak(samples),
        speech_probability: None,
    }
}
pub(crate) fn wav_header(samples: usize, rate: u32) -> Vec<u8> {
    let size = (samples * 2) as u32;
    let mut out = Vec::with_capacity(44 + size as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + size).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&size.to_le_bytes());
    out
}
pub fn encode_wav(frames: &[Frame], rate: u32) -> Result<Vec<u8>> {
    if rate == 0 {
        return Err(error("Invalid WAV sample rate"));
    }
    let mut out = wav_header(frames.iter().map(|f| f.samples.len()).sum(), rate);
    for sample in frames.iter().flat_map(|f| &f.samples) {
        out.extend_from_slice(&sample.to_le_bytes());
    }
    Ok(out)
}
