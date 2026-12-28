import { readFileSync, writeFileSync } from "node:fs"
import { CODEVALANCHE_API_CONTENT_SECURITY_POLICY, buildCodevalancheDocumentContentSecurityPolicy } from "../../lib/security/codevalancheContentSecurityPolicy.ts"
const file = new URL("../../desktop/src-tauri/src/proxy/http_ingress/refusal.generated.json", import.meta.url)
const current = readFileSync(file, "utf8")
// The two policies follow the shared CSP authority. The page itself lives only
// in the JSON the native gate serves: edit it there.
const bytes = JSON.stringify({
  ...JSON.parse(current),
  apiPolicy: CODEVALANCHE_API_CONTENT_SECURITY_POLICY,
  documentPolicy: buildCodevalancheDocumentContentSecurityPolicy({ nonce: "@NONCE@" }),
}, null, 2) + "\n"
if (process.argv.includes("--check")) {
  if (current !== bytes) throw new Error("Native gate refusal differs from the shared policy authority.")
} else writeFileSync(file, bytes)
