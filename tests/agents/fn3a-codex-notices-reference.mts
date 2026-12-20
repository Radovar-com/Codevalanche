import "../_helpers/codevalancheTestSandboxIsolate.mts"
import { replayStartupNotices } from "../../scripts/fn3/codex-recordings.mjs"

process.stdout.write(JSON.stringify(await replayStartupNotices(process.stdin)))
