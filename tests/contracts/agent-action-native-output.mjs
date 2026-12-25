// Deliberately independent of the production selector and parser.
export function nativeOutput(document) {
  return [
    "running 4 tests",
    "test http::runs::action_routes::tests::export_agent_action_contracts ...",
    "CV_AGENT_ACTIONS_WIRE " + JSON.stringify(document),
    "ok",
    "test http::runs::approve::tests::legacy_wire_is_the_precise_contracts_existing_projection ... ok",
    "test http::runs::cancel::tests::cancel_declaration_matches_the_native_edge_and_message_projection ... ok",
    "test http::runs::question::tests::policy_separates_counts_bytes_scalars_and_waits ... ok",
    "test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 844 filtered out; finished in 0.01s",
  ].join("\n") + "\n"
}
