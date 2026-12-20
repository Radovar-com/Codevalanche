import { fileURLToPath } from 'node:url'
import config from '../../postcss.config.mjs'

const stripVitrina = fileURLToPath(new URL('../../scripts/astra129/strip-static-studio-vitrina-css.cjs', import.meta.url))

// Tailwind first expands the imports in app/globals.css.
export default { ...config, plugins: { ...config.plugins, [stripVitrina]: {} } }
