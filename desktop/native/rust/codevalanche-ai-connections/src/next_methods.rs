//! What the app router answers when a route is asked with a method it does not
//! export: the rules of `autoImplementMethods` and `resolveHandler`, pinned by
//! `scripts/fn7/next-method-errors-oracle.mts` against Next's own code.
//!
//! A method outside the seven the router knows is a 400 with no body; an
//! exported method is served; HEAD is served as the route's GET when only GET
//! is exported; OPTIONS answers 204 with the sorted `Allow` list; everything
//! else is a 405 with no body and no headers.
use crate::Response;
use std::collections::BTreeMap;

const KNOWN: [&str; 7] = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "DELETE", "PATCH"];

pub enum Verdict {
    /// The route answers; the method to dispatch it as (`GET` for a HEAD).
    Serve(&'static str),
    /// The router's own answer.
    Reply(Response),
}

fn bare(status: u16, headers: BTreeMap<String, String>) -> Response {
    Response { status, headers, body: Vec::new() }
}

/// The router's decision for `method` on a route exporting `exported`.
pub fn resolve(exported: &[&str], method: &str) -> Verdict {
    let Some(known) = KNOWN.iter().find(|name| **name == method) else {
        return Verdict::Reply(bare(400, BTreeMap::new()));
    };
    if exported.contains(known) {
        return Verdict::Serve(known);
    }
    match *known {
        "HEAD" if exported.contains(&"GET") => Verdict::Serve("GET"),
        "OPTIONS" => {
            let mut allow: Vec<&str> = vec!["OPTIONS"];
            allow.extend(KNOWN.iter().filter(|name| exported.contains(name)));
            if !exported.contains(&"HEAD") && exported.contains(&"GET") {
                allow.push("HEAD");
            }
            allow.sort_unstable();
            Verdict::Reply(bare(204, BTreeMap::from([("allow".to_owned(), allow.join(", "))])))
        }
        _ => Verdict::Reply(bare(405, BTreeMap::new())),
    }
}

#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/adapters/l7c-next-methods.rs"
    ));
}
