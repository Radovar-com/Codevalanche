import { execFileSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import path from "node:path"

/**
 * Samples Windows process-tree CPU usage (% of 1 logical core) for `rootPid`
 * (including child WebView2/sidecar processes) over `durationSeconds`.
 */
export function sampleWindowsIdleCpu(rootPid, durationSeconds = 10) {
  if (process.platform !== "win32" || !Number.isInteger(rootPid) || rootPid <= 0) {
    return { skipped: true, reason: "unsupported_platform_or_pid" }
  }
  const script = `
    $root = ${rootPid}
    function Get-TreeCpuSec($pidRoot) {
      $all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId
      $ids = New-Object 'System.Collections.Generic.HashSet[int]'
      [void]$ids.Add($pidRoot)
      $changed = $true
      while ($changed) {
        $changed = $false
        foreach ($p in $all) {
          if ($ids.Contains([int]$p.ParentProcessId) -and -not $ids.Contains([int]$p.ProcessId)) {
            [void]$ids.Add([int]$p.ProcessId)
            $changed = $true
          }
        }
      }
      $sum = 0.0
      foreach ($id in $ids) {
        try {
          $proc = Get-Process -Id $id -ErrorAction Stop
          $sum += [double]$proc.TotalProcessorTime.TotalSeconds
        } catch {}
      }
      return @{ cpuSec = $sum; count = $ids.Count }
    }
    $t0 = [System.Diagnostics.Stopwatch]::StartNew()
    $a = Get-TreeCpuSec $root
    Start-Sleep -Seconds ${Math.max(1, Math.min(60, Math.round(durationSeconds)))}
    $b = Get-TreeCpuSec $root
    $elapsed = $t0.Elapsed.TotalSeconds
    $pct = if ($elapsed -gt 0) { (($b.cpuSec - $a.cpuSec) / $elapsed) * 100.0 } else { 0.0 }
    [PSCustomObject]@{
      elapsedSec = [Math]::Round($elapsed, 2)
      cpuPercentOfOneCore = [Math]::Round($pct, 3)
      processCount = $b.count
    } | ConvertTo-Json -Compress
  `
  const raw = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", timeout: (durationSeconds + 20) * 1000 },
  ).trim()
  return { skipped: false, ...JSON.parse(raw) }
}

/**
 * Connects over CDP to a running Codevalanche WebView2 / Chromium window and
 * verifies core UI invariants without touching or redesigning the composer.
 */
export async function runCdpUiProbes({ cdpUrl, screenshotDir }) {
  const { chromium } = await import("playwright")
  const findings = []
  const metrics = { cdpUrl, url: null, composerRect: null, sendRect: null, overlapDetected: false, screenshots: [] }

  const browser = await chromium.connectOverCDP(cdpUrl)
  try {
    const context = browser.contexts()[0]
    const page = context?.pages()[0]
    if (!page) {
      findings.push({ code: "cdp_no_page", severity: "fail", message: `No page found at CDP endpoint ${cdpUrl}` })
      return { passed: false, findings, metrics }
    }
    metrics.url = page.url()

    const geometry = await page.evaluate(() => {
      const textarea = document.querySelector("textarea")
      const editorRow = document.querySelector('[data-testid="codevalanche-composer-editor-row"]')
      const sendBtn = document.querySelector('[data-testid="codevalanche-composer-send-button"], button[type="submit"]')
      const rectOf = (el) => {
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
      }
      const tr = rectOf(textarea)
      const sr = rectOf(sendBtn)
      const overlap = Boolean(
        tr && sr && tr.width > 0 && sr.width > 0 &&
        tr.x < sr.x + sr.width && tr.x + tr.width > sr.x &&
        tr.y < sr.y + sr.height && tr.y + tr.height > sr.y,
      )
      return {
        title: document.title,
        hasEditorRow: Boolean(editorRow),
        composerRect: tr,
        sendRect: sr,
        overlapDetected: overlap,
        composerInert: Boolean(textarea?.closest("[inert]")),
        composerValueLen: textarea ? textarea.value.length : -1,
      }
    })
    Object.assign(metrics, geometry)

    if (!geometry.composerRect || geometry.composerRect.width < 80) {
      findings.push({
        code: "composer_not_visible",
        severity: "fail",
        message: `Composer textarea missing or collapsed (${JSON.stringify(geometry.composerRect)})`,
      })
    }
    if (geometry.overlapDetected) {
      findings.push({
        code: "composer_send_overlap",
        severity: "fail",
        message: `Composer textarea overlaps Send button (${JSON.stringify(geometry.composerRect)} vs ${JSON.stringify(geometry.sendRect)})`,
      })
    }
    if (geometry.composerInert) {
      findings.push({
        code: "composer_locked_inert",
        severity: "fail",
        message: "Composer textarea is locked inside an [inert] overlay",
      })
    }

    if (screenshotDir) {
      mkdirSync(screenshotDir, { recursive: true })
      const shot = path.join(screenshotDir, "sentinel-live-ui.png")
      await page.screenshot({ path: shot, fullPage: false })
      metrics.screenshots.push(shot)
    }
  } finally {
    await browser.close()
  }

  return {
    passed: findings.every((f) => f.severity !== "fail"),
    findings,
    metrics,
  }
}
