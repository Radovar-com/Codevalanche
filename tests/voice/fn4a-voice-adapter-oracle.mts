/** The live speech projection (tests/voice/fn4a-voice-dialogue.rs), read from stdin. */
import "../_helpers/declareTestRuntime.mts"
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import {readFileSync} from "node:fs"
import {prepareCodevalancheVoiceSpeechText} from "../../lib/codevalanche/voice/codevalancheVoiceSpeechSynthesis.ts"
const request=JSON.parse(readFileSync(0,"utf8"))
process.stdout.write(JSON.stringify(request.cases.map((item:{markdown:string;maxChars:number})=>prepareCodevalancheVoiceSpeechText(item.markdown,{maxChars:item.maxChars}))))
