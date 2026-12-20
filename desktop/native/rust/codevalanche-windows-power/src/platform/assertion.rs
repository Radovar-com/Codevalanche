//! Ownership of a process-scoped idle-sleep assertion, independent of its FFI.

pub(super) trait AssertionApi {
    fn create(&self, reason: &str) -> Result<u32, String>;
    fn release(&self, id: u32);
}

pub(super) struct Assertion<A: AssertionApi> {
    api: A,
    id: Option<u32>,
}

impl<A: AssertionApi> Assertion<A> {
    pub(super) fn acquire(api: A, reason: &str) -> Result<Self, String> {
        let id = api.create(reason)?;
        if id == 0 {
            return Err("power_request_create_failed".to_string());
        }
        Ok(Self { api, id: Some(id) })
    }

    pub(super) fn release(&mut self) {
        if let Some(id) = self.id.take() {
            self.api.release(id);
        }
    }
}

impl<A: AssertionApi> Drop for Assertion<A> {
    fn drop(&mut self) {
        self.release();
    }
}

#[cfg(test)]
mod tests {
    use super::{Assertion, AssertionApi};
    use std::cell::RefCell;
    use std::rc::Rc;

    #[derive(Default)]
    struct Calls {
        reasons: Vec<String>,
        released: Vec<u32>,
    }

    struct Api {
        calls: Rc<RefCell<Calls>>,
        result: Result<u32, String>,
    }

    impl AssertionApi for Api {
        fn create(&self, reason: &str) -> Result<u32, String> {
            self.calls.borrow_mut().reasons.push(reason.to_string());
            self.result.clone()
        }

        fn release(&self, id: u32) {
            self.calls.borrow_mut().released.push(id);
        }
    }

    #[test]
    fn a_live_assertion_is_owned_until_drop() {
        let calls = Rc::new(RefCell::new(Calls::default()));
        let api = Api {
            calls: calls.clone(),
            result: Ok(17),
        };
        let held = Assertion::acquire(api, "one active task").expect("acquire assertion");
        assert_eq!(calls.borrow().reasons, ["one active task"]);
        assert!(calls.borrow().released.is_empty());
        drop(held);
        assert_eq!(calls.borrow().released, [17]);
    }

    #[test]
    fn explicit_release_and_drop_release_the_id_once() {
        let calls = Rc::new(RefCell::new(Calls::default()));
        let api = Api {
            calls: calls.clone(),
            result: Ok(42),
        };
        let mut held = Assertion::acquire(api, "task").expect("acquire assertion");
        held.release();
        held.release();
        drop(held);
        assert_eq!(calls.borrow().released, [42]);
    }

    #[test]
    fn a_failed_create_is_never_reported_as_a_hold_or_released() {
        let calls = Rc::new(RefCell::new(Calls::default()));
        let api = Api {
            calls: calls.clone(),
            result: Err("os_refused".to_string()),
        };
        assert!(matches!(Assertion::acquire(api, "task"), Err(error) if error == "os_refused"));
        assert_eq!(calls.borrow().reasons, ["task"]);
        assert!(calls.borrow().released.is_empty());
    }

    #[test]
    fn a_null_assertion_id_is_refused() {
        let calls = Rc::new(RefCell::new(Calls::default()));
        let api = Api {
            calls: calls.clone(),
            result: Ok(0),
        };
        assert!(
            matches!(Assertion::acquire(api, "task"), Err(error) if error == "power_request_create_failed")
        );
        assert!(calls.borrow().released.is_empty());
    }
}
