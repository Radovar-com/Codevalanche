//! Silero streaming recurrence: 64 context + 512 new samples, 2×1×128 state.
use crate::{
    error,
    runtime::{floats, verify_file, OrtRuntime},
    Result,
};
use ort::{session::Session, value::Tensor};
use std::path::Path;

pub struct NeuralStream {
    model: Session,
    state: Vec<f32>,
    context: Vec<f32>,
    pending: Vec<f32>,
}
impl NeuralStream {
    pub fn load(runtime: &OrtRuntime, model: &Path) -> Result<Self> {
        if !model.is_absolute() {
            return Err(error("Neural activity model path must be absolute"));
        }
        verify_file(
            model,
            2327524,
            "1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3",
        )?;
        Ok(Self {
            model: runtime.session(model, 1)?,
            state: vec![0.; 256],
            context: vec![0.; 64],
            pending: vec![],
        })
    }
    pub fn pending_samples(&self) -> usize {
        self.pending.len()
    }
    pub fn reset(&mut self) {
        self.state.fill(0.);
        self.context.fill(0.);
        self.pending.clear();
    }
    pub fn analyze(&mut self, pcm: &[i16]) -> Result<Option<f64>> {
        if pcm.is_empty() || pcm.len() > 3200 {
            return Err(error("neural_activity_invalid_pcm"));
        }
        let mut samples = std::mem::take(&mut self.pending);
        samples.extend(pcm.iter().map(|&sample| (sample as f64 / 32768.) as f32));
        let mut offset = 0;
        let mut probability: Option<f64> = None;
        while offset + 512 <= samples.len() {
            let mut input = self.context.clone();
            input.extend_from_slice(&samples[offset..offset + 512]);
            let outputs = self.model.run(ort::inputs![
                "input"=>Tensor::from_array(([1,576],input))?,
                "state"=>Tensor::from_array(([2,1,128],self.state.clone()))?,
                "sr"=>Tensor::from_array((Vec::<usize>::new(),vec![16000i64]))?
            ])?;
            let score = floats(&outputs, "output", 1)?[0] as f64;
            let state = floats(&outputs, "stateN", 256)?;
            if state.len() != 256 {
                return Err(error("neural_activity_output"));
            }
            probability = Some(probability.unwrap_or(0.).max(score.clamp(0., 1.)));
            self.state.copy_from_slice(state);
            self.context
                .copy_from_slice(&samples[offset + 448..offset + 512]);
            offset += 512;
        }
        self.pending = samples[offset..].to_vec();
        Ok(probability)
    }
}
