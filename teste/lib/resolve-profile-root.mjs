import fs from 'node:fs'

// Keep JavaScript out of PowerShell's native-argument quote translation.
// The caller performs the unchanged location/reparse/production-name guards.
const [candidate, userProfile] = process.argv.slice(2)
if (!candidate || !userProfile) throw new Error('Lipsesc căile pentru profilul fizic de test.')
process.stdout.write(JSON.stringify({ root: fs.realpathSync.native(candidate), user: fs.realpathSync.native(userProfile) }))
