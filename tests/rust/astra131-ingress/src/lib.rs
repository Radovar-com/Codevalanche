// Compile the unchanged transport tests against the actual production proxy.
// The existing harness excludes unrelated GUI authorities only.
pub use astra129_demand::{fn7_auth, fn7_host, host_capability, proxy, sidecar_supervisor};
pub use astra129_demand::spawn_evidence_node;
pub mod commands {
    pub mod authorities {
        pub use astra129_demand::sidecar_http;
    }
}

pub use astra129_demand::{
    combine_headless_census, contained_process, request_node_census, sidecar,
};
pub use astra129_demand::{private_census, private_mutation};
