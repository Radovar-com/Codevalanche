import { verifyBrowserRemoteHostPrerequisites, verifyBrowserRemoteIdbPrerequisites } from '../../tests/_helpers/browserRemoteTestPrerequisites.mjs'

try {
  if (process.argv.includes('--idb')) verifyBrowserRemoteIdbPrerequisites()
  else verifyBrowserRemoteHostPrerequisites()
  process.stdout.write('Browser host prerequisites supplied; Chrome/build/TLS tests still require execution.\n')
} catch (error) {
  process.stderr.write(`${error.message}\n`)
  process.exitCode = 2
}
