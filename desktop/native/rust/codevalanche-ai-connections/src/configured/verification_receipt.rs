//! Public envelope only. The existing nested writer retains its exact encoding.
use super::json_string;

pub(super) struct VerificationReceipt<'a, F> {
    pub connection_id: &'a str,
    pub catalog_state: &'a str,
    pub verification: F,
}

impl<F: FnOnce(&mut String)> VerificationReceipt<'_, F> {
    pub(super) fn body(self) -> String {
        let mut out = String::new();
        out.push('{');
        json_string(&mut out, "ok");
        out.push_str(":true,");
        json_string(&mut out, "connectionId");
        out.push(':');
        json_string(&mut out, self.connection_id);
        out.push(',');
        json_string(&mut out, "catalogState");
        out.push(':');
        json_string(&mut out, self.catalog_state);
        out.push(',');
        json_string(&mut out, "verification");
        out.push(':');
        (self.verification)(&mut out);
        out.push('}');
        out
    }
}
