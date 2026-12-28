import { readFileSync } from "node:fs"
import { nativeMessageDeclarations } from "../../scripts/contracts/message-operations.mjs"

const root = new URL("../../", import.meta.url)
const messages = nativeMessageDeclarations(file => readFileSync(new URL(file, root), "utf8").replaceAll("\r", ""))
export const actionOwners = ["approve", "question", "cancel"].map(owner => ({
  id: "runs." + owner,
  tag: owner.toUpperCase(),
  owner,
  method: "POST",
  path: "/api/codevalanche-desktop/agent/runs/{runId}/" + owner,
  native: "/api/codevalanche-desktop/agent/runs/[runId]/" + owner,
  action: "agent.run",
}))

// Deliberately independent of the production selector and parser.
export function nativeOutput(document) {
  return [
    "running 11 tests",
    "test http::runs::action_routes::tests::export_agent_action_contracts ...",
    "CV_AGENT_ACTIONS_WIRE " + JSON.stringify({ messages, actionOwners, ...document }),
    "ok",
    "test http::runs::approve::tests::legacy_wire_is_the_precise_contracts_existing_projection ... ok",
    "test http::runs::cancel::tests::cancel_declaration_matches_the_native_edge_and_message_projection ... ok",
    "test http::runs::question::tests::policy_separates_counts_bytes_scalars_and_waits ... ok",
    "test http::runs::approve::tests::approval_terminal_owner_code_is_distinct_from_the_prefix ... ok",
    "test http::runs::cancel::tests::cancel_issue_catalog_matches_the_real_edge ... ok",
    "test http::runs::question::tests::question_reader_failures_are_declared_before_dispatch ... ok",
    "test http::runs::action_routes::tests::declarations_cannot_omit_a_wire_or_policy_section ... ok",
    "test http::runs::action_routes::tests::action_wire_projection_matches_the_existing_message_contract ... ok",
    "test http::runs::action_routes::tests::a_new_or_replaced_native_route_requires_a_declaration ... ok",
    "test http::runs::start::contract::start_body_matches_the_native_parser ... ok",
    "test result: ok. 11 passed; 0 failed; 0 ignored; 0 measured; 844 filtered out; finished in 0.01s",
  ].join("\n") + "\n"
}
