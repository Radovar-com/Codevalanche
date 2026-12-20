import fs from 'node:fs'
import path from 'node:path'

/** Keep the existing repo-relative NSIS fingerprint contract, for the same bytes. */
export function playlistInstallerSourceAlias(repoRoot, templatePath, enabled) {
  if(!enabled)return templatePath
  const alias=path.join(repoRoot,'.playlist-build','dist',path.basename(templatePath))
  if(fs.realpathSync.native(alias).toLowerCase()!==fs.realpathSync.native(templatePath).toLowerCase()){
    throw new Error('Șablonul installerului nu corespunde aliasului de build izolat.')
  }
  return alias
}
