'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { usePathname } from 'next/navigation'
import { GlobalProviders } from '@/app/_components/GlobalProviders'
import { ErrorState } from '@/components/ui/screen-states'
import messageContract from '@/lib/generated/contracts/agent-message/manifest.json'
import contractCopy from '@/lib/localization/codevalancheStudioMessageContractCopy.json'
import { useCodevalancheStudioLocalization } from '@/lib/localization/codevalancheStudioLocalization'
import { ThemeProvider } from '@/lib/theme-provider'
import { StaticStudioBootstrapProvider } from './StaticStudioBootstrapProvider'
import { StaticStudioRendererPreferencesGate } from './StaticStudioRendererPreferencesGate'
import { staticApplicationRoute, staticPageNeedsStudioPreferences } from './staticPageRoutes'
import { StaticStudioHistoryNavigation } from './StaticStudioHistoryNavigation'
import { compatibleMessageContractFingerprint, contractFingerprint, contractFingerprintHeader } from './messageContractFingerprint'

const contractHeader = 'x-codevalanche-message-contract'
const messagePath = /^\/api\/(?:codevalanche|creator)-desktop\/agent\/(?:runs(?:\/|$)|admissions\/receipt$)/u
// One in-flight GET per window, including provider remounts. The marker stays out
// of cookies and shared browser storage.
type ContractStatus = 'compatible' | 'incompatible' | 'unavailable'
let negotiation: Promise<ContractStatus> | undefined

async function negotiateMessageContract(): Promise<ContractStatus> {
  const fetchBeforeNegotiation = window.fetch.bind(window)
  const revision = String(messageContract.revision)
  const response = await fetchBeforeNegotiation('/api/codevalanche-desktop/agent/message-contract', {
    headers: { [contractHeader]: revision, [contractFingerprintHeader]: contractFingerprint },
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  })
  if (response.status === 409 || (response.status === 404 && await response.text() === 'native_route_not_found')) {
    return 'incompatible'
  }
  const marker = response.headers.get(contractHeader)
  if (response.status !== 204 || !marker?.startsWith(`${revision}.`) || marker.length <= revision.length + 1) {
    return 'unavailable'
  }
  if (!compatibleMessageContractFingerprint(response.headers.get(contractFingerprintHeader))) return 'incompatible'
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, document.baseURI)
    if (url.origin !== window.location.origin || !messagePath.test(url.pathname)) {
      return fetchBeforeNegotiation(input, init)
    }
    const request = new Request(input, init)
    request.headers.set(contractHeader, marker)
    return fetchBeforeNegotiation(request)
  }
  return 'compatible'
}

function readMessageContract() {
  return negotiation ??= negotiateMessageContract().catch(() => 'unavailable' as const).then(status => {
    if (status === 'unavailable') negotiation = undefined
    return status
  })
}

function MessageContractGate({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<ContractStatus | null>(null)
  const [attempt, setAttempt] = useState(0)
  const { translator, t } = useCodevalancheStudioLocalization()
  useEffect(() => {
    let mounted = true
    void readMessageContract().then(result => {
      if (mounted) setStatus(result)
    })
    return () => { mounted = false }
  }, [attempt])
  if (status === null) return null
  if (status === 'incompatible') return <p role="alert" className="p-6">{contractCopy[translator.locale]}</p>
  if (status === 'unavailable') return <ErrorState
    message={t('studio.failure.connection')}
    retryLabel={t('studio.core.tryAgain')}
    onRetry={() => {
      setStatus(null)
      setAttempt(previous => previous + 1)
    }}
  />
  return children
}

/** Standalone windows keep the same immediate provider tree as their originals. */
export function StaticApplicationProviders({ children, fastBoot }: { children: ReactNode; fastBoot: boolean }) {
  const pathname = usePathname()
  const content = <ThemeProvider><GlobalProviders>{children}</GlobalProviders></ThemeProvider>
  if (!staticPageNeedsStudioPreferences(pathname)) return content
  const prepared = <StaticStudioHistoryNavigation><StaticStudioBootstrapProvider enabled={fastBoot}>
    <StaticStudioRendererPreferencesGate>{content}</StaticStudioRendererPreferencesGate>
  </StaticStudioBootstrapProvider></StaticStudioHistoryNavigation>
  return staticApplicationRoute(pathname) === '/studio'
    ? <MessageContractGate>{prepared}</MessageContractGate>
    : prepared
}
