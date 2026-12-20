import { constants, copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'

// Only for build inputs that consumers never modify. An executable patched by
// a bundler must instead use copyCodevalancheBuildSnapshot.
export function linkCodevalancheBuildTree(source, destination, options = {}) {
  cpSync(source, destination, {
    ...options,
    recursive: true,
    filter: (entry, target) => {
      if (options.filter && !options.filter(entry, target)) return false
      const stats = options.dereference ? statSync(entry) : lstatSync(entry)
      if (!stats.isFile()) return true
      mkdirSync(path.dirname(target), {recursive:true})
      if (existsSync(target)) rmSync(target)
      if (options.canLink && !options.canLink(entry)) {
        copyCodevalancheBuildSnapshot(entry, target)
        return false
      }
      try {
        linkSync(options.dereference ? realpathSync(entry) : entry, target)
      } catch (error) {
        // A staging parent may be on another volume or a filesystem without
        // hard links. Clone when supported; copyFile falls back to a real copy.
        if (!['EXDEV','EPERM','EACCES','ENOTSUP','EOPNOTSUPP','EMLINK','EINVAL'].includes(error.code)) throw error
        copyCodevalancheBuildSnapshot(entry, target)
      }
      return false
    },
  })
}

export function copyCodevalancheBuildSnapshot(source, destination) {
  copyFileSync(source, destination, constants.COPYFILE_FICLONE)
}
