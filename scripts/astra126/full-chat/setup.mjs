/** Prepare synthetic Claude credentials only under an explicitly disposable benchmark profile. */
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export async function prepareMeasurementClaude(profile) {
  if (typeof profile !== 'string' || !path.isAbsolute(profile)) throw Error('measurement profile must be an absolute disposable directory')
  const config = path.join(profile, 'claude')
  await mkdir(config, { recursive: true, mode: 0o700 })
  const credentials = path.join(config, '.credentials.json')
  await writeFile(credentials, JSON.stringify({ claudeAiOauth: { accessToken: 'astra126-synthetic-access-token', refreshToken: 'astra126-synthetic-refresh-token', expiresAt: 4102444800000, scopes: ['user:inference', 'user:profile'], subscriptionType: 'pro' } }), { mode: 0o600 })
  const executable = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url))
  await chmod(executable, 0o755)
  return { CLAUDE_CONFIG_DIR: config, CODEVALANCHE_CLAUDE_CLI_PATH: executable, CODEVALANCHE_DESKTOP_CLAUDE_VERIFICATION_PATH: path.join(profile, 'claude-verification.json') }
}
