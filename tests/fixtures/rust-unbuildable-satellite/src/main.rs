//! Deliberately does not compile. See ../Cargo.toml for why.
//!
//! The type error below is the point: the harness must surface rustc's own
//! complaint in the failure message, so an agent who trips it can act on it.

fn main() {
    let deliberate_type_error: u32 = "the harness must report this build failure, not skip it";
    println!("{deliberate_type_error}");
}
