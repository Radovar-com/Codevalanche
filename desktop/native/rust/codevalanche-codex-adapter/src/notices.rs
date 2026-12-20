use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{cell::RefCell, rc::Rc};
#[derive(Default, Clone)]
pub struct StartupNoticeRegistry(Rc<RefCell<Vec<(String, Vec<String>)>>>);
pub struct StartupNoticeFilter {
    registry: StartupNoticeRegistry,
    conversation: Option<String>,
    run_only: Vec<String>,
    repeated: u64,
}
impl StartupNoticeFilter {
    pub fn new(registry: StartupNoticeRegistry, workspace: &str, conversation: &str) -> Self {
        Self {
            registry,
            conversation: if workspace.trim().is_empty() || conversation.trim().is_empty() {
                None
            } else {
                Some(format!("{workspace}\0{conversation}"))
            },
            run_only: Vec::new(),
            repeated: 0,
        }
    }
    pub fn repeated_count(&self) -> u64 {
        self.repeated
    }
    pub fn repeats(&mut self, method: &str, params: &Value, turn_started: bool) -> bool {
        if method != "configWarning"
            && method != "deprecationNotice"
            && (method != "warning" || turn_started)
        {
            return false;
        }
        let text = |key: &str| params[key].as_str().unwrap_or("").trim();
        let message = if method == "configWarning" || method == "deprecationNotice" {
            [text("summary"), text("details")]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n")
        } else {
            text("message").to_string()
        };
        if message.is_empty() {
            return false;
        }
        let key = format!(
            "{:x}",
            Sha256::digest(
                message
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    .as_bytes()
            )
        );
        let repeated = if let Some(conversation) = &self.conversation {
            let mut registry = self.registry.0.borrow_mut();
            let index = registry.iter().position(|(id, _)| id == conversation);
            let mut notices = index.map(|i| registry.remove(i).1).unwrap_or_default();
            let repeated = remember(&mut notices, key);
            registry.push((conversation.clone(), notices));
            if registry.len() > 256 {
                registry.remove(0);
            }
            repeated
        } else {
            remember(&mut self.run_only, key)
        };
        if repeated {
            self.repeated += 1;
        }
        repeated
    }
}
fn remember(notices: &mut Vec<String>, key: String) -> bool {
    if notices.contains(&key) {
        return true;
    }
    if notices.len() >= 32 {
        notices.remove(0);
    }
    notices.push(key);
    false
}
