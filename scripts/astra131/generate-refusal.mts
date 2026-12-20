import { readFileSync, writeFileSync } from "node:fs"
import { buildCodevalancheDesktopGateRefusalDocument } from "../../lib/codevalanche/identity/desktopGateRefusalDocument.ts"
import { CODEVALANCHE_API_CONTENT_SECURITY_POLICY, buildCodevalancheDocumentContentSecurityPolicy } from "../../lib/security/codevalancheContentSecurityPolicy.ts"
const file = new URL("../../desktop/src-tauri/src/proxy/http_ingress/refusal.generated.json", import.meta.url)
const bytes = JSON.stringify({
  apiPolicy: CODEVALANCHE_API_CONTENT_SECURITY_POLICY,
  documentPolicy: buildCodevalancheDocumentContentSecurityPolicy({ nonce: "@NONCE@" }),
  document: buildCodevalancheDesktopGateRefusalDocument({ reason: "@REASON@", requestId: "@REQUEST_ID@" }),
}, null, 2) + "\n"
if (process.argv.includes("--check")) {
  if (readFileSync(file, "utf8") !== bytes) throw new Error("Native gate refusal differs from the shared policy/document authority.")
} else writeFileSync(file, bytes)
