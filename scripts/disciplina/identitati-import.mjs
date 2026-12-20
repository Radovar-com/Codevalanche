// Only consume known identities in their actual source slots. Keep every other
// occurrence on the same line visible to the normal product-name rule.
const folder = 'desktop/native/rust/codevalanche-conversations/src/imports/'

export function faraIdentitatiImport(cale, text) {
  switch (cale) {
    case folder + 'apps.rs':
      return text
        .replace(/^    \("t3-code", "T3 Code", Some\(T3_DB\), "t3code"\);/mu, '')
        .replace(/^                "synara",\r?\n                "Synara",(?=\r?\n                Some\("\.synara\/userdata\/state\.sqlite"\))/mu, '\n')
        .replace(/^                \|\| \(name == "T3 Code"\r?\n                    && \(plain_file\(root, "T3Code\/T3 Code\.exe"\)\r?\n                        \|\| plain_file\(root, "T3Code\/T3 Code \(Nightly\)\.exe"\)\)\)/mu, '\n\n')
        .replace(/^                \|\| \(name == "Synara" && plain_file\(root, "synara-desktop\/Synara\.exe"\)\)/mu, '')
    case 'app/studio/settings/_components/codevalancheDesktopImportSectionModel.ts':
      return text.replace(/^    : sourceId === "t3-code" \? "T3 Code" :/mu, '')
    case 'tests/chat/fn4-import-http.rs':
      return text.replace(/^    for marker in \[\r?\n        "T3Code\/T3 Code \(Nightly\)\.exe",\r?\n        "synara-desktop\/Synara\.exe",/mu, '\n\n')
    case folder + 'IMPORT-APPS.md':
      return text
        .replace('| [T3 Code](https://github.com/pingdotgg/t3code) |', '')
        .replace('| [Synara](https://github.com/Emanuele-web04/synara/issues/979) |', '')
        .replace('[T3 Code](https://github.com/pingdotgg/t3code/blob/HEAD/assets/prod/logo.svg)', '')
        .replace('[Synara](https://github.com/Emanuele-web04/synara/blob/HEAD/apps/desktop/resources/icon.png)', '')
    default:
      return text
  }
}
