import "../_helpers/codevalancheTestSandboxIsolate.mts"
import { replaySubagentThreads } from "../../scripts/fn3/codex-recordings.mjs"

process.stdout.write(JSON.stringify(await replaySubagentThreads(process.stdin)))
