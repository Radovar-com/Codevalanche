import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

const root = new URL('../../', import.meta.url)
const routes = [
  'codevalanche-desktop/automations',
  'codevalanche-desktop/automations/[automationId]',
  'codevalanche-desktop/automations/[automationId]/cancel',
  'codevalanche-desktop/automations/[automationId]/retry',
  'codevalanche-desktop/automations/[automationId]/run',
  'codevalanche-desktop/automations/runs',
  'codevalanche-desktop/automations/tick',
  'codevalanche-desktop/codex/windows-sandbox',
  'codevalanche-desktop/computer-use',
  'codevalanche-desktop/feature-flags',
  'codevalanche-desktop/local-servers',
  'codevalanche-desktop/settings',
  'codevalanche-desktop/terminal',
  'codevalanche-desktop/terminal-command',
  'codevalanche-desktop/terminal/[...segments]',
  'codevalanche-desktop/update/download',
  'codevalanche-desktop/update/idle',
  'codevalanche-desktop/update/status',
  'codevalanche/accounts',
  'codevalanche/accounts/admin',
  'codevalanche/accounts/adoption',
  'codevalanche/accounts/events',
  'codevalanche/accounts/feedback',
  'codevalanche/auth/desktop/oidc',
  'codevalanche/auth/dev-signin',
  'codevalanche/auth/logout',
  'codevalanche/auth/oidc/admit',
  'codevalanche/auth/oidc/session',
  'codevalanche/auth/session',
  'codevalanche/auth/web/callback',
  'codevalanche/auth/web/capabilities',
  'codevalanche/auth/web/start',
]
const inventory = routes.map(route => {
  const file = `app/api/${route}/route.ts`
  const bytes = readFileSync(new URL(file, root))
  const source = bytes.toString('utf8')
  const methods = [...source.matchAll(/export\s+(?:const\s+|(?:async\s+)?function\s+)(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)\b/g)].map(match => match[1]).sort()
  const auth = route.startsWith('codevalanche/auth/')
  const server = route === 'codevalanche/accounts/admin'
  return {
    route: `/api/${route}`, file, methods,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    classification: auth ? 'deferred-until-131' : server ? 'accounts-service-only' : 'desktop-domain',
    status: auth ? 'NERULAT: refolosire 131, fără implementare paralelă' : server ? 'retained-server' : 'pending-native-owner',
  }
})
writeFileSync(new URL('audit/FN-7/routes-baseline.json', root), `${JSON.stringify(inventory, null, 2)}\n`)
console.log(`Inventoried ${inventory.length} required routes (${inventory.filter(row => row.classification === 'deferred-until-131').length} deferred auth)`)
