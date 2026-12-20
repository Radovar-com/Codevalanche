import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { WebRemoteAccountAuth } from './auth.mjs'
import { WebRemoteKeyStore } from './keyStore.mjs'
import { WebRemoteClient } from './client.mjs'
import { readWebRemotePublicConfig } from './publicConfig.mjs'
import { WebRemoteApp } from './ui/WebRemoteApp'
import { takeWebRemoteOAuthCallback } from './ui/callback'
import type { WebRemoteRuntime } from './ui/types'
import type { WebRemoteCopyKey } from './localization'
import { CodevalancheStyleNonceContext } from '../lib/ui/codevalancheStyleNonce'
import '../app/globals.css'

// Webpack's nonce is read by the EXE's react-style-singleton/get-nonce dependency.
// It authorizes trusted dynamic styles only; script-src still requires external self assets.
declare let __webpack_nonce__: string
const styleNonce = typeof document === 'undefined' ? null : document.querySelector<HTMLMetaElement>('meta[name="web-remote-style-nonce"]')?.content
if (typeof document !== 'undefined') {
  if (!styleNonce || !/^[A-Za-z0-9+/]{43}=$/.test(styleNonce)) throw Error('web_remote_style_nonce_required')
  __webpack_nonce__ = styleNonce
}

const callbackUrl = typeof window === 'undefined' ? null : takeWebRemoteOAuthCallback(window.location, window.history)
async function readConfig(signal: AbortSignal) {
  const response = await fetch('/web-remote-config.json', { signal, cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' })
  if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('application/json')) throw Error('web_remote_setup_required')
  const reader = response.body?.getReader()
  if (!reader) throw Error('web_remote_setup_required')
  const chunks: Uint8Array[] = []; let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 16_384) { await reader.cancel(); throw Error('web_remote_setup_required') }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  const bytes = new Uint8Array(size); let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  return readWebRemotePublicConfig(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
}
export function WebRemoteBrowser() {
  const [runtime, setRuntime] = useState<WebRemoteRuntime | null>(null), [pending, setPending] = useState(true)
  const [initialNotice, setInitialNotice] = useState<WebRemoteCopyKey | null>(null), [setupError, setSetupError] = useState<WebRemoteCopyKey>('webRemote.setupRequired')
  useEffect(() => {
    const controller = new AbortController(), deadline = setTimeout(() => controller.abort(), 5_000)
    let cancelled = false, auth: WebRemoteAccountAuth | undefined, client: WebRemoteClient | undefined, keyStore: WebRemoteKeyStore | undefined
    void (async () => {
      try {
        const config = await readConfig(controller.signal)
        if (cancelled || config.setupRequired || config.viewerOrigin !== location.origin) return
        clearTimeout(deadline)
        keyStore = new WebRemoteKeyStore()
        auth = new WebRemoteAccountAuth({ ...config, keyStore })
        client = new WebRemoteClient({ auth, keyStore, config: { relayOrigin: config.relayOrigin } })
        if (callbackUrl) { try { await auth.completeOAuthCallback(callbackUrl) } catch { if (!cancelled) setInitialNotice('webRemote.signInFailed') } }
        if (!cancelled) setRuntime({ auth, client })
      } catch { if (!cancelled) setSetupError(keyStore ? 'webRemote.unavailable' : 'webRemote.setupRequired') }
      finally { clearTimeout(deadline); if (!cancelled) setPending(false) }
    })()
    return () => { cancelled = true; clearTimeout(deadline); controller.abort(); client?.dispose(); auth?.dispose(); keyStore?.close() }
  }, [])
  return <WebRemoteApp runtime={runtime} pending={pending} setupError={setupError} initialNotice={initialNotice} />
}
const container = typeof document === 'undefined' ? null : document.getElementById('root')
if (container) createRoot(container).render(<CodevalancheStyleNonceContext.Provider value={styleNonce ?? undefined}><WebRemoteBrowser /></CodevalancheStyleNonceContext.Provider>)
