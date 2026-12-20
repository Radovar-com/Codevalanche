import { Suspense } from 'react'
import { CodevalancheStaticStudioPage } from '@/app/studio/_components/boot/CodevalancheStudioClientBootstrap'
import { getEnvironment } from '@/lib/config/environment.ts'

export default function StaticStudioPage() {
  return <Suspense><CodevalancheStaticStudioPage parallelReads={getEnvironment().CODEVALANCHE_STUDIO_FAST_BOOT !== '0'} /></Suspense>
}
