#!/usr/bin/env node
// "Published" means four public places show the same version: the source, the
// downloads, the website and the update the installed app reads. Read-only.
//
//   node scripts/release/public-release-check.mjs <version>
import path from "node:path"
import { fileURLToPath } from "node:url"
import { CODEVALANCHE_DESKTOP_DEFAULT_RELEASE_REPO, codevalancheDesktopChannelFeedUrl } from "../codevalanche-desktop-release-destination.mjs"
import { PUBLIC_SOURCE_REPO } from "./public-source-gate.mjs"

const SITE = "https://codevalanche.com/"
const RAW = `https://raw.githubusercontent.com/${PUBLIC_SOURCE_REPO}/main`

async function read(fetcher, url, method = "GET") {
  const response = await fetcher(url, { method, redirect: "follow", cache: "no-store", signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`)
  return response
}

/** Each place on its own, so one report names everything that is behind. */
export async function checkPublicRelease(version, fetcher = fetch) {
  const downloads = `https://github.com/${CODEVALANCHE_DESKTOP_DEFAULT_RELEASE_REPO}/releases/download/v${version}`
  const text = async (url) => (await read(fetcher, url)).text()
  const expect = (found, place) => { if (found !== version) throw new Error(`${place} is ${found}`) }
  const checks = {
    source: async () => {
      expect(JSON.parse(await text(`${RAW}/package.json`)).version, "package.json")
      if (!(await text(`${RAW}/README.md`)).includes(`/releases/download/v${version}/`)) throw new Error("README.md offers another version")
    },
    downloads: async () => {
      for (const name of [`Codevalanche-Setup-${version}.exe`, `codevalanche_${version}-1_amd64.deb`, "SHA256SUMS.txt"]) {
        await read(fetcher, `${downloads}/${name}`, "HEAD")
      }
    },
    site: async () => {
      const found = [...new Set((await text(SITE)).match(/\b\d+\.\d+\.\d+(?=[-_/."'< ])/gu) ?? [])]
      if (!found.includes(version)) throw new Error(`the page does not show ${version}`)
    },
    update: async () => {
      const feed = JSON.parse(await text(codevalancheDesktopChannelFeedUrl(CODEVALANCHE_DESKTOP_DEFAULT_RELEASE_REPO, "stable")))
      expect(feed.version, "the update feed")
      if (!feed.feedSignature?.signature) throw new Error("the update feed is not signed")
      const size = Number((await read(fetcher, feed.installer.url, "HEAD")).headers.get("content-length"))
      if (size !== feed.installer.sizeBytes) throw new Error(`the installer has ${size} bytes, the feed says ${feed.installer.sizeBytes}`)
    },
  }
  const results = await Promise.all(Object.entries(checks).map(async ([place, check]) => {
    try { await check(); return { place, ok: true, detail: version } } catch (error) { return { place, ok: false, detail: String(error?.message || error) } }
  }))
  return { ok: results.every((result) => result.ok), results }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = process.argv[2]
  if (!/^\d+\.\d+\.\d+$/u.test(version ?? "")) {
    console.error("Usage: node scripts/release/public-release-check.mjs <x.y.z>")
    process.exitCode = 2
  } else {
    const report = await checkPublicRelease(version)
    for (const { place, ok, detail } of report.results) console.log(`${ok ? "OK    " : "BEHIND"}  ${place}: ${detail}`)
    process.exitCode = report.ok ? 0 : 1
  }
}
