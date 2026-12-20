import { findCodevalanchePageProposals } from "./codevalanchePageProposals.ts"

self.onmessage = ({ data: [previous, next] }: MessageEvent<[string, string]>) => {
  self.postMessage(findCodevalanchePageProposals(previous, next))
}
