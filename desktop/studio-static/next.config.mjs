import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveProductAccountBackend } from '../../lib/codevalanche/accounts/productAccountBackend.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

/** The desktop document has no API handlers or request-time server imports. */
export default {
  agentRules: false,
  output: 'export',
  distDir: process.env.CODEVALANCHE_PLAYLIST_BUILD === '1' ? '../../.playlist-build/static-export' : '.next-studio-static',
  images: { unoptimized: true },
  env: { CODEVALANCHE_ACCOUNT_V2_ENABLED: process.env.CODEVALANCHE_ACCOUNT_V2_ENABLED === '1' ? '1' : '0',
    CODEVALANCHE_STATIC_ACCOUNT_BACKEND: resolveProductAccountBackend(process.env) === 'supabase' ? 'supabase' : 'legacy-oidc' },
  outputFileTracingRoot: root,
  experimental: { externalDir: true },
  webpack(config, { isServer } = {}) {
    if (isServer === false) {
      config.module.rules.push({
        test: /[\\/]pdfjs-dist[\\/]build[\\/]pdf\.mjs$/u,
        loader: path.join(root, 'scripts/astra129/browser-pdf.cjs'),
      })
    }
    config.resolve.alias['zod$'] = path.join(root, 'desktop/studio-static/components/staticStudioZodRuntime.ts')
    if (config.cache?.type === 'filesystem') {
      config.cache.buildDependencies.staticStudioPostcss = [
        path.join(root, 'desktop/studio-static/postcss.config.mjs'),
        path.join(root, 'scripts/astra129/strip-static-studio-vitrina-css.cjs'),
      ]
    }
    return config
  },
}
