//! Scoped identity authority for a native caller composing durable operations.
use crate::ProjectsResult;
use std::{cell::RefCell, sync::Arc};
use uuid::Uuid;

pub type UuidSource = Arc<dyn Fn() -> ProjectsResult<Uuid> + Send + Sync>;
thread_local! { static SOURCE: RefCell<Option<UuidSource>> = RefCell::new(None); }
struct Restore(Option<UuidSource>);
impl Drop for Restore {
    fn drop(&mut self) { SOURCE.with(|slot| *slot.borrow_mut() = self.0.take()); }
}
pub fn with_source<T>(source: UuidSource, operation: impl FnOnce() -> ProjectsResult<T>) -> ProjectsResult<T> {
    let previous = SOURCE.with(|slot| slot.borrow_mut().replace(source));
    let _restore = Restore(previous);
    operation()
}
pub(crate) fn next_uuid() -> ProjectsResult<Uuid> {
    let source = SOURCE.with(|slot| slot.borrow().clone());
    match source { Some(source) => source(), None => Ok(Uuid::new_v4()) }
}
