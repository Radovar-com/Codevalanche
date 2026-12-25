import type { DesktopHostArgs, DesktopHostResult } from "../../lib/generated/contracts/desktop-host/index.ts"
import type { CodevalancheRemotePcsClient } from "../../lib/desktop/codevalancheRemotePcs.ts"
import type {
  CodevalancheDesktopHostRemotePcsFollowResult,
  CodevalancheDesktopHostRemotePcsWriteAnswer,
} from "../../lib/desktop/host-contract/codevalancheDesktopHostRemotePcsSchemas.ts"

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2)
  ? (<T>() => T extends B ? 1 : 2) extends (<T>() => T extends A ? 1 : 2) ? true : false
  : false
type Expect<T extends true> = T
type Flatten<T> = { [K in keyof T]: T[K] }
type Run = { readonly pcId: string; readonly runId: string }
type Decision = "allowOnce" | "allowAlways" | "deny"
type Answers = Readonly<Record<string, { readonly selectedOptionIds?: readonly string[]; readonly freeText?: string }>>
type Approval = Flatten<Run & { readonly approvalId: string; readonly decision: Decision }>
type Question = Flatten<Run & { readonly requestId: string; readonly answers: Answers }>
type Write = CodevalancheDesktopHostRemotePcsWriteAnswer
type Follow = CodevalancheDesktopHostRemotePcsFollowResult

// Exact equality also rejects any, unknown, widened decisions and extra optional fields.
export type RemoteRunChecks = [
  Expect<Equal<Flatten<DesktopHostArgs<"remote_pcs_answer_approval">["request"]>, Approval>>,
  Expect<Equal<Flatten<DesktopHostArgs<"remote_pcs_answer_question">["request"]>, Question>>,
  Expect<Equal<DesktopHostArgs<"remote_pcs_stop">, { request: Run }>>,
  Expect<Equal<DesktopHostArgs<"remote_pcs_follow_run">, { request: Run }>>,
  Expect<Equal<DesktopHostResult<"remote_pcs_answer_approval">, Write>>,
  Expect<Equal<DesktopHostResult<"remote_pcs_answer_question">, Write>>,
  Expect<Equal<DesktopHostResult<"remote_pcs_stop">, Write>>,
  Expect<Equal<DesktopHostResult<"remote_pcs_follow_run">, Follow>>,
  Expect<Equal<CodevalancheRemotePcsClient["stop"], (pcId: string, runId: string) => Promise<Write>>>,
  Expect<Equal<CodevalancheRemotePcsClient["followRun"], (pcId: string, runId: string) => Promise<Follow>>>,
  Expect<Equal<CodevalancheRemotePcsClient["answerApproval"], (pcId: string, runId: string, approvalId: string, decision: Decision) => Promise<Write>>>,
  Expect<Equal<CodevalancheRemotePcsClient["answerQuestion"], (pcId: string, runId: string, requestId: string, answers: Answers) => Promise<Write>>>,
]
