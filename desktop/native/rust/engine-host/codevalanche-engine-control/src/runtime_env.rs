//! Scoped thread-local configuration. No process environment is ever changed.
use std::{cell::RefCell, collections::BTreeMap, sync::Arc};
thread_local! {static ENVIRONMENT:RefCell<Option<Arc<BTreeMap<String,String>>>>=const{RefCell::new(None)};}
pub struct Guard(Option<Arc<BTreeMap<String, String>>>);
pub fn enter(environment: Arc<BTreeMap<String, String>>) -> Guard {
    Guard(ENVIRONMENT.with(|slot| slot.replace(Some(environment))))
}
impl Drop for Guard {
    fn drop(&mut self) {
        ENVIRONMENT.with(|slot| {
            slot.replace(self.0.take());
        });
    }
}
pub fn var(name: &str) -> Result<String, std::env::VarError> {
    ENVIRONMENT.with(|slot| match slot.borrow().as_ref() {
        Some(env) => env.get(name).cloned().ok_or(std::env::VarError::NotPresent),
        None => std::env::var(name),
    })
}
pub fn apply(command: &mut std::process::Command) {
    ENVIRONMENT.with(|slot| {
        if let Some(env) = slot.borrow().as_ref() {
            command.env_clear().envs(env.iter());
        }
    });
}
