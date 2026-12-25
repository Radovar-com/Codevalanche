// Serviciul de conturi fals, pentru conectarea după Guest. Răspunde la exact cererile pe care le face aplicația:
// descoperirea, schimbul codului pe chei, verificarea sesiunii și pagina contului. Contul nu există nicăieri,
// iar aplicația ajunge aici numai pe Linux, unde inspector-linux.c îi întoarce adresa serviciului spre 127.0.0.1.
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import https from 'node:https'
import path from 'node:path'

import { certificatDeProba } from './certificat.mjs'

const OM = '3f2b6c1e-8a4d-4e7b-9c10-5d6e7f809a1b'
const SESIUNE = '7a9c1d2e-4b3f-4a68-8d57-0e1f2a3b4c5d'
const EMAIL = 'proba@example.invalid'

const sumar = () => ({
  user: { id: OM, email: EMAIL, displayName: 'Om de proba', bio: '', emailVerified: true },
  principal: { userId: OM, sessionId: SESIUNE, clientId: null, aal: 'aal1', mfaVerifiedAt: null, emailVerified: true },
  policy: { status: 'active', suspendedUntil: null, policyVersion: 1, limits: { enabled: true, maxHosts: 2, maxControllers: 2, maxConcurrentRuns: 2 } },
  signInMethods: [{ id: 'proba', provider: 'email', createdAt: null }],
  sessions: [{ id: SESIUNE, createdAt: null, lastSeenAt: null, userAgent: null, current: true }],
  deletion: null, analyticsConsent: false, consentGeneration: 1,
})

/** `exe` spune la ce serviciu se conectează aplicația: adresa e pecetluită în ea. */
export async function pornesteServiciulDeConturi(exe) {
  const pecetluit = path.join(path.dirname(exe), 'resources', 'app', 'lib', 'desktop', 'runtime-shared', 'creator-desktop-auth-config.json')
  if (!existsSync(pecetluit)) throw new Error('aplicația construită nu are configurația conturilor')
  const { oidc } = JSON.parse(readFileSync(pecetluit, 'utf8'))
  const emitent = oidc.issuerUrl.replace(/\/$/u, ''), gazda = new URL(emitent).hostname
  const { ca, cert, key } = certificatDeProba(gazda)
  const cereri = []
  let nonce = null
  const server = https.createServer({ cert, key }, (request, response) => {
    const bucati = []
    request.on('data', bucata => bucati.push(bucata))
    request.on('end', () => {
      const cale = new URL(request.url, emitent).pathname, corp = Buffer.concat(bucati).toString('utf8')
      cereri.push(`${request.method} ${cale}`)
      const raspunde = (date, stare = 200) => response.writeHead(stare, { 'content-type': 'application/json' }).end(JSON.stringify(date))
      if (cale.endsWith('/.well-known/openid-configuration')) return raspunde({ issuer: emitent, authorization_endpoint: `${emitent}/oauth/authorize`, token_endpoint: `${emitent}/oauth/token`, jwks_uri: `${emitent}/.well-known/jwks.json` })
      if (cale.endsWith('/oauth/token')) {
        const parte = value => Buffer.from(JSON.stringify(value)).toString('base64url')
        const cheie = `${parte({ alg: 'none' })}.${parte({ iss: emitent, sub: OM, sid: SESIUNE, email: EMAIL, name: 'Om de proba', ...(nonce ? { nonce } : {}), jti: randomUUID(), exp: 4_102_444_800 })}.proba`
        return raspunde({ access_token: cheie, id_token: cheie, refresh_token: 'fara-valoare', token_type: 'bearer', expires_in: 3600 })
      }
      if (cale.endsWith('/functions/v1/codevalanche-account')) {
        if (request.method === 'GET') return raspunde({ sub: OM, id: OM, session_id: SESIUNE, email: EMAIL, email_verified: true })
        const { action, requestId } = JSON.parse(corp)
        return raspunde({ apiVersion: 2, requestId, ok: true, data: action === 'account.overview' ? sumar() : { ok: true, accepted: true } })
      }
      return raspunde({ error: 'serviciul de proba nu are ruta aceasta' }, 404)
    })
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return {
    ca, gazda, port: server.address().port, cereri,
    /** Ce face omul în browser: pagina de conectare îl trimite înapoi în aplicație cu un cod. */
    async conecteaza(adresa) {
      const cerute = new URL(adresa).searchParams
      nonce = cerute.get('nonce')
      const inapoi = new URL(cerute.get('redirect_uri'))
      inapoi.searchParams.set('code', 'cod-de-proba')
      inapoi.searchParams.set('state', cerute.get('state'))
      return (await fetch(inapoi, { redirect: 'manual' })).status
    },
    opreste: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }),
  }
}
