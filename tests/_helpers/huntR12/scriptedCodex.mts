import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"

function jwt(label: string, accountId: string) {
  const header = Buffer.from(JSON.stringify({ alg: "test" })).toString("base64url")
  const claims = Buffer.from(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + 7200, sub: `subject-${label}`,
    "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_plan_type: "plus", chatgpt_user_id: `user-${label}` },
  })).toString("base64url")
  return `${header}.${claims}.${Buffer.from(`sig-${label}`).toString("base64url")}`
}

export function nativeHome(root: string, accountId = "acct_l5") {
  const home = path.join(root, "codex-home")
  mkdirSync(home, { recursive: true })
  const authFile = path.join(home, "auth.json")
  writeFileSync(authFile, JSON.stringify({
    auth_mode: "chatgpt", OPENAI_API_KEY: null,
    tokens: { id_token: jwt("l5", accountId), access_token: jwt("l5", accountId), refresh_token: "l5-refresh", account_id: accountId },
    last_refresh: new Date().toISOString(),
  }))
  chmodSync(authFile, 0o600)
  return home
}
