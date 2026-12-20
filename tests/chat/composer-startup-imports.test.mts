import assert from "node:assert/strict"
import test from "node:test"
import { build } from "esbuild"

test("the composer language menu does not load the Settings search catalogue on startup", async () => {
  const { metafile } = await build({
    entryPoints: ["app/studio/_components/useCodevalancheComposerVoiceMenuState.ts"],
    bundle: true, write: false, metafile: true, packages: "external",
    external: ["*.css"], logLevel: "silent", platform: "browser",
    plugins: [{
      name: "startup",
      setup(build) {
        build.onResolve({ filter: /.*/ }, args => args.kind === "dynamic-import" ? { path: args.path, external: true } : undefined)
      },
    }],
  })
  const inputs = Object.keys(metafile.inputs)
  const menu = metafile.inputs["app/studio/_components/codevalancheVoiceDictationLanguageOptions.ts"]
  assert.ok(menu.imports.some(entry => entry.path === "lib/desktop/voice/index.ts"))
  assert.ok(!menu.imports.some(entry => entry.path.startsWith("lib/codevalanche/voice/")))
  assert.ok(inputs.includes("lib/codevalanche/voice/codevalancheVoiceTranscriptionContract.ts"))
  const catalogues = inputs.filter(name => /\/settingsLocaleKeys\/|\/codevalancheSettingsLocaleKeys\.ts$/u.test(name))
  assert.deepEqual(catalogues, [])
})
