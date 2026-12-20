import LegacyAccountPage from './LegacyAccountPage.tsx'
import AccountV2Page from './AccountV2Page.tsx'
import { resolveProductAccountBackend } from '../../lib/codevalanche/accounts/productAccountBackend.ts'

export const dynamic = 'force-dynamic'

/** The shipped provider selection does not activate the new account surface. */
export default function AccountPage() {
  return resolveProductAccountBackend(process.env) === 'supabase'
    ? <AccountV2Page />
    : <LegacyAccountPage />
}
