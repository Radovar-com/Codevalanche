// The index fixes the request and its identity independently of the response.
// "invalid" includes a transport that deliberately ignores a JSON body.
// Only a positive baseline may stay positive after a field mutation.
export const sampleCases = [
  ["workspaces.close", "runs::workspace_close::mutations", "recovery-close", 4, [0], [], 25, 0],
  ["admissions.receipt", "runs::admission_receipt::tests", "steer-admission", 9, [2], [0, 1, 3, 4, 5, 6, 7, 8], 210, 23],
  ["chatAttachments.read", "metadata::attachments::read_contract::read_tests", "detail-attachment", 7, [], [0, 1, 2, 3, 4, 5, 6], 73, 0],
  ["runs.input", "runs::service::input_contract::mutations", "commands", 4, [0], [], 43, 2],
  ["runs.recoveryState", "runs::recover::read", "recovery-close", 3, [0, 1], [], 27, 8],
  ["runs.steer", "runs::controls::steer_reply::tests", "steer-admission", 11, [4, 9], [0, 1, 2, 3, 6, 7, 8], 143, 6],
  ["runs.events.detail", "runs::reads::detail_contract::emission", "detail-attachment", 13, [0, 1], [], 208, 8],
  ["runs.read", "runs::service::state_contract::tests", "passive-history", 7, [0, 1], [], 76, 15],
  ["runs.observe", "runs::observation::contract", "events-upload", 6, [], [], 42, 0],
  ["runs.execute", "runs::execution::run_contract::tests", "commands", 5, [0], [], 53, 2],
  ["runs.list", "runs::listing::history_contract::tests", "passive-history", 4, [0, 1], [], 64, 10],
  ["chatAttachments.upload", "metadata::attachments::upload_contract::tests", "events-upload", 13, [0, 1], [], 208, 4],
  ["runs.start", "runs::start::reply_tests", "commands", 22, [0, 1, 2, 3], [], 397, 107],
  ["runs.events", "runs::reads::events_tests", "events-upload", 8, [0, 1, 2, 6], [7], 267, 173],
].map(([id, path, reader, count, ok, invalid, mutations, maximumAccepted]) => ({
  id, test: "http::" + path + "::export_message_samples", reader, count, ok, invalid, mutations, maximumAccepted,
}))
