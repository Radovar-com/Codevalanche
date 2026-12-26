// n10_reguli (poarta finală, 15 Nov 2026, REGULI-MAINTAINER-ACOPERIRE row 20). Maintainer's rule: every local
// server the app starts listens on 127.0.0.1 only. One exception, approved by Maintainer ("Da, ca la
// Claude"): the paired phone's bridge listens on the network ONLY with a TLS identity the phone
// pins; without one it stays on 127.0.0.1. Rust twin: `n10_maintainer_rules_reguli_tests.rs` (src-tauri),
// which proves the speech engine refuses any other address.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { CODEVALANCHE_CONNECTOR_LOOPBACK_HOST } from "../../lib/desktop/codevalancheDesktopConnectorLoopback.ts"
import { ROOT, shippedText, sourceFiles } from "./_n10RegulScan.mts"

const LOOPBACK = /127\.0\.0\.1|Ipv4Addr::LOCALHOST|Ipv6Addr::LOCALHOST|\[127,\s*0,\s*0,\s*1\]|random_loopback_host\(\)/

// `gh --hostname github.com` names GitHub, not an address to listen on; a quoted flag next is a list
// of the flags the app reserves for itself (no one may re-declare them).
const NOT_A_SERVER = /^\s*["']github\.com["']|^\s*["']--?[a-z]/

// A Rust test that exists, is not ignored, and holds the given check in its own body.
function rustTest(path: string, name: string, check: RegExp): boolean {
  const text = readFileSync(new URL(path, ROOT), "utf8")
  const start = text.search(new RegExp(`#\\[(?:tokio::)?test\\]\\s*(?:async\\s+)?fn ${name}\\(`))
  if (start < 0) return false
  const attributes = text.slice(0, start).slice(text.lastIndexOf("}", start) + 1)
  if (/#\[ignore/.test(attributes)) return false
  const next = text.slice(start + 1).search(/#\[(?:tokio::)?test\]|#\[ignore/)
  return check.test(next < 0 ? text.slice(start) : text.slice(start, start + 1 + next))
}

// Binds whose address is a variable, each with what proves the variable is loopback.
const CHECKED_ELSEWHERE: Record<string, (text: string) => boolean> = {
  // The Studio origin reuses the address it recorded, and reads back only one it minted on 127.x.
  "desktop/src-tauri/src/proxy/origin.rs": (text) => /is_minted_host\(record\.address\)/.test(text) && /fn is_minted_host[\s\S]{0,200}127/.test(text),
  // The phone bridge listener binds the address its runtime hands it: the LAN only with a TLS
  // identity a phone can pin, 127.0.0.1 without one, and nothing at all while phone access is off.
  // The address is proven by behaviour, not by spelling: the Rust tests named here run in the
  // rust fleet and check the address chosen with and without TLS, and the socket a runtime
  // started without TLS really bound.
  "desktop/native/rust/codevalanche-phone-bridge/src/listener/server.rs": (text) =>
    /TcpListener::bind\(SocketAddr::new\(config\.host, config\.port\)\)/.test(text)
    && rustTest("desktop/native/rust/codevalanche-phone-bridge/src/listener/bind.rs", "without_tls_the_bridge_listens_only_on_this_computer",
      /bind_address_for\(false\)[\s\S]*is_loopback\(\)[\s\S]*bind_address_for\(true\)\.is_unspecified\(\)/)
    && rustTest("desktop/native/rust/codevalanche-phone-bridge/tests/listener_runtime.rs", "keeps_a_bridge_with_no_identity_on_loopback_and_refuses_to_pair_it",
      /runtime\.local_addr\(\)[\s\S]*\.ip\(\)\.is_loopback\(\)/),
}

test("n10_reguli: fiecare server Rust al aplicației ascultă doar pe 127.0.0.1", () => {
  const offenders: string[] = [], variables = new Set<string>()
  const dirs = ["desktop/src-tauri/src", "desktop/native/rust", "desktop/domains"]
  let seen = 0
  for (const path of dirs.flatMap((dir) => sourceFiles(dir, /\.rs$/))) {
    const text = shippedText(path)
    for (const match of text.matchAll(/\b(?:TcpListener|UdpSocket|TcpSocket)::bind\(([^;]{0,160})/g)) {
      seen++
      if (LOOPBACK.test(match[1])) continue
      if (CHECKED_ELSEWHERE[path]?.(text)) { variables.add(path); continue }
      offenders.push(`${path}: ${match[0].split("\n")[0]}`)
    }
    // A child server (a framework's dev server, the speech engine) is told its address on the command line.
    for (const match of text.matchAll(/"--host(?:name)?"(?:\.into\(\))?\s*(?:,|\}\s*,)\s*([^\n]{0,60})/g)) {
      if (!LOOPBACK.test(match[1]) && !NOT_A_SERVER.test(match[1]) && !/^host\.into\(\)/.test(match[1].trim())) offenders.push(`${path}: ${match[0]}`)
    }
  }
  assert.ok(seen > 10, `the scan reads the Rust servers (${seen})`)
  assert.deepEqual(offenders, [], "a Rust server listens beyond 127.0.0.1")
  assert.deepEqual([...variables].sort(), Object.keys(CHECKED_ELSEWHERE).sort())
})

test("n10_reguli: fiecare server Node al aplicației ascultă doar pe 127.0.0.1", () => {
  assert.equal(CODEVALANCHE_CONNECTOR_LOOPBACK_HOST, "127.0.0.1")
  const named: Record<string, RegExp> = {
    "lib/desktop/codevalancheDesktopConnectorLoopback.ts": /host: CODEVALANCHE_CONNECTOR_LOOPBACK_HOST/,
  }
  const offenders: string[] = []
  let seen = 0
  for (const path of ["lib", "app", "components", "desktop/bridge"].flatMap((dir) => sourceFiles(dir, /\.(ts|tsx|mts|mjs|js)$/))) {
    const text = readFileSync(new URL(path, ROOT), "utf8")
    for (const match of text.matchAll(/\.listen\(([^\n]{0,120})/g)) {
      seen++
      if (/["']127\.0\.0\.1["']/.test(match[1]) || named[path]?.test(match[0])) continue
      offenders.push(`${path}: ${match[0]}`)
    }
    for (const match of text.matchAll(/["']--host(?:name)?["']\s*,\s*([^,\]\n]+)/g)) {
      if (!/["']127\.0\.0\.1["']|^\s*loopback\s*$/.test(match[1]) && !NOT_A_SERVER.test(match[1])) offenders.push(`${path}: ${match[0]}`)
    }
  }
  assert.ok(seen >= 1, `the scan reads the Node servers (${seen})`)
  assert.deepEqual(offenders, [], "a Node server listens beyond 127.0.0.1")
})

test("n10_reguli: puntea telefonului iese în rețea doar cu TLS, altfel stă pe 127.0.0.1", () => {
  // The bridge host is the Rust crate in process (the Node host.mjs is gone): the shell
  // hands it 0.0.0.0 only when a certificate was minted.
  const shell = shippedText("desktop/src-tauri/src/commands/authorities/mobile_bridge/host_bring_up.rs")
  const lan = [...shell.matchAll(/"0\.0\.0\.0"/g)]
  assert.equal(lan.length, 1, "the shell names the LAN once")
  assert.match(shell.slice(Math.max(0, lan[0].index! - 160), lan[0].index), /if tls\.is_some\(\)/, "and only under TLS")
})
