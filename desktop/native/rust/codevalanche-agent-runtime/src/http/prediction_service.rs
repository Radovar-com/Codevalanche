use super::prediction;
use crate::{AgentContext, AgentResult};
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc,
    },
    time::{Duration, Instant},
};
pub const PREDICTION_BUDGET_MS: u64 = 299;
pub trait ReadyPredictionEngine: Send + Sync {
    fn status(&self, cancelled: &AtomicBool, deadline: Instant) -> AgentResult<Value>;
    fn infer_ready(
        &self,
        body: &Value,
        cancelled: &AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Value>;
}
pub trait PredictionNativeOwner: Send + Sync {
    fn preference(&self, ctx: &AgentContext) -> AgentResult<Option<bool>>;
    fn installed_tags(&self, ctx: &AgentContext) -> AgentResult<Vec<String>>;
    /// Read-only acquisition; must never launch an engine, load weights or use a provider.
    fn engine(&self, ctx: &AgentContext) -> AgentResult<Option<Arc<dyn ReadyPredictionEngine>>>;
}
pub struct PredictionService {
    pub owner: Arc<dyn PredictionNativeOwner>,
}
impl PredictionService {
    pub fn handle(
        &self,
        ctx: &AgentContext,
        method: &str,
        content_type: Option<&str>,
        body: Option<&[u8]>,
        cancelled: Arc<AtomicBool>,
    ) -> codevalanche_projects::http::NativeResponse {
        use codevalanche_projects::http::NativeResponse;
        let empty = |status| NativeResponse::json(status, json!({"action":null}));
        let mut response = if method == "GET" {
            NativeResponse::json(200, self.available(ctx))
        } else if method != "POST" {
            NativeResponse::empty(405)
        } else if !content_type.is_some_and(|value| value.starts_with("application/json")) {
            empty(415)
        } else {
            match body {
                None => empty(400),
                Some(bytes) if bytes.len() > 512 => empty(413),
                Some(bytes) => match prediction::parse(&String::from_utf8_lossy(bytes)) {
                    None => empty(400),
                    Some(facts) => NativeResponse::json(
                        200,
                        json!({"action":self.predict(ctx,&facts,cancelled)}),
                    ),
                },
            }
        };
        response
            .headers
            .insert("cache-control".into(), "no-store".into());
        response
    }
    pub fn available(&self, ctx: &AgentContext) -> Value {
        match self.owner.preference(ctx).and_then(|preference| {
            self.owner
                .installed_tags(ctx)
                .map(|tags| (preference, tags))
        }) {
            Ok((preference, tags)) => prediction::availability(preference, &tags),
            Err(_) => json!({"installed":false,"enabled":false}),
        }
    }
    pub fn predict(
        &self,
        ctx: &AgentContext,
        facts: &Value,
        cancelled: Arc<AtomicBool>,
    ) -> Option<String> {
        if cancelled.load(Ordering::Acquire) {
            return None;
        }
        let facts = prediction::parse(&codevalanche_projects::fs::json_stringify(facts, false))?;
        let deadline = Instant::now() + Duration::from_millis(PREDICTION_BUDGET_MS);
        let owner = self.owner.clone();
        let ctx = ctx.clone();
        let stop = Arc::new(AtomicBool::new(false));
        let worker_stop = stop.clone();
        struct Stop(Arc<AtomicBool>);
        impl Drop for Stop {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Release);
            }
        }
        let _stop = Stop(stop);
        let (tx, rx) = mpsc::sync_channel(1);
        std::thread::spawn(move || {
            let result = (|| -> AgentResult<Option<String>> {
                let preference = owner.preference(&ctx)?;
                let tags = owner.installed_tags(&ctx)?;
                if preference == Some(false)
                    || tags.is_empty()
                    || worker_stop.load(Ordering::Acquire)
                    || Instant::now() >= deadline
                {
                    return Ok(None);
                }
                let predicted =
                    ready_prediction(owner.as_ref(), &ctx, &facts, &tags, &worker_stop, deadline)
                        .unwrap_or(Value::Null);
                if worker_stop.load(Ordering::Acquire) || Instant::now() >= deadline {
                    return Ok(None);
                }
                Ok(Some(prediction::resolve(&facts, &predicted).into()))
            })()
            .unwrap_or(None);
            let _ = tx.send(result);
        });
        loop {
            if cancelled.load(Ordering::Acquire) {
                return None;
            }
            let remaining = deadline.checked_duration_since(Instant::now())?;
            match rx.recv_timeout(remaining.min(Duration::from_millis(10))) {
                Ok(value) => {
                    return if cancelled.load(Ordering::Acquire) || Instant::now() >= deadline {
                        None
                    } else {
                        value
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => return None,
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        }
    }
}
fn ready_prediction(
    owner: &dyn PredictionNativeOwner,
    ctx: &AgentContext,
    facts: &Value,
    tags: &[String],
    cancelled: &AtomicBool,
    deadline: Instant,
) -> AgentResult<Value> {
    let Some(engine) = owner.engine(ctx)? else {
        return Ok(Value::Null);
    };
    let status = engine.status(cancelled, deadline)?;
    let runtime = &status["runtime"];
    let tag = runtime["tag"].as_str();
    if status["readyOnlyPrediction"] != true
        || runtime["status"] != "ready"
        || runtime["modelReady"] != true
        || runtime["modelLoaded"] != true
        || runtime["activeRequests"].as_f64() != Some(0.0)
        || tag.is_none_or(|tag| !tags.iter().any(|known| known == tag))
        || cancelled.load(Ordering::Acquire)
        || Instant::now() >= deadline
    {
        return Ok(Value::Null);
    }
    let body = json!({"model":tag,"codevalanche_ready_only":true,"stream":false,"max_tokens":12,"temperature":0,"messages":[
        {"role":"system","content":"Choose the next coding action. Reply with exactly one code: fix_tests, run_tests, commit, review. Failed tests: fix_tests. Changed files without passed tests: run_tests. Changed files with passed tests: commit. Otherwise: review."},
        {"role":"user","content":codevalanche_projects::fs::json_stringify(facts,false)}
    ]});
    let response = engine.infer_ready(&body, cancelled, deadline)?;
    Ok(response["choices"][0]["message"]["content"].clone())
}
