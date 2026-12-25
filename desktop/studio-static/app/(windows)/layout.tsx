import type { ReactNode } from 'react'
import { StaticWindowCompanions } from '../../components/StaticWindowCompanions'

/**
 * The small windows of their own: the Computer Use Stop pill and mini-window,
 * and Quick Ask. They sit outside `studio/` in this folder so that they do not
 * load the Studio's chrome, which never drew anything in them. The addresses
 * are the same.
 *
 * Import here only client components the Studio layout does not import: Next
 * looks both layouts up by address, `/studio`, and would send this one the
 * Studio layout's scripts for a component they share.
 */
export default function StaticWindowLayout({ children }: { children: ReactNode }) {
  return <><StaticWindowCompanions />{children}</>
}
