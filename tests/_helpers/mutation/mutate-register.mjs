import { register } from 'node:module'
import { pathToFileURL } from 'node:url'
register('./mutate-hook.mjs', pathToFileURL(import.meta.filename))
