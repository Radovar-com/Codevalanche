import LegacyAccountPage from '@/app/account/LegacyAccountPage'
import AccountV2Page from '@/app/account/AccountV2Page'

/** Only the public backend selection is frozen into the application export. */
export default function StaticAccountPage() {
  return process.env.CODEVALANCHE_STATIC_ACCOUNT_BACKEND === 'supabase' ? <AccountV2Page /> : <LegacyAccountPage />
}
