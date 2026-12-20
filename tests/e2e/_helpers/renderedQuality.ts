import AxeBuilder from "@axe-core/playwright"
import type { Page } from "@playwright/test"

export type CodevalancheRenderedQualityCheck = {
  actual: unknown
  expected: unknown
  id: string
  label: string
  passed: boolean
}

export type CodevalancheRenderedQualityReport = {
  checks: CodevalancheRenderedQualityCheck[]
  score: number
  status: "fail" | "pass"
}

export async function evaluateCodevalancheRenderedQuality(
  page: Page,
  input: { minVisibleTextLength?: number } = {},
): Promise<CodevalancheRenderedQualityReport> {
  const minVisibleTextLength = input.minVisibleTextLength ?? 24
  const [axeResults, metrics] = await Promise.all([
    new AxeBuilder({ page }).analyze(),
    page.evaluate(() => {
      const isIgnoredForRenderedQuality = (element: Element) => {
        if (!(element instanceof HTMLElement)) {
          return false
        }
        if (element.closest('[aria-hidden="true"], [inert]')) {
          return true
        }
        if (element.classList.contains("sr-only")) {
          return true
        }
        const style = window.getComputedStyle(element)
        return style.clipPath !== "none" || style.clip !== "auto"
      }
      const bodyText = document.body.innerText.trim().replace(/\s+/g, " ")
      const interactive = Array.from(
        document.querySelectorAll("button,a,input,textarea,select,[role='button'],[role='link']"),
      )
      const unnamedInteractive = interactive
        .filter((element) => !isIgnoredForRenderedQuality(element))
        .filter((element) => {
          const text = [
            element.getAttribute("aria-label"),
            element.getAttribute("aria-labelledby"),
            element.getAttribute("title"),
            element.textContent,
          ].filter(Boolean).join(" ").trim()
          return text.length === 0
        })
        .map((element) => element.tagName.toLowerCase())
      const clippedTextElements = Array.from(document.body.querySelectorAll("*"))
        .filter((element): element is HTMLElement => element instanceof HTMLElement)
        .filter((element) => !isIgnoredForRenderedQuality(element))
        .filter((element) => {
          const text = element.innerText.trim().replace(/\s+/g, " ")
          if (text.length === 0) {
            return false
          }
          const rect = element.getBoundingClientRect()
          if (rect.width <= 0 || rect.height <= 0) {
            return false
          }
          const style = window.getComputedStyle(element)
          const clipsOverflow = [style.overflow, style.overflowX, style.overflowY]
            .some((value) => value === "hidden" || value === "clip")
          if (!clipsOverflow) {
            return false
          }
          const horizontalOnly = element.scrollWidth > element.clientWidth + 2 &&
            element.scrollHeight <= element.clientHeight + 2
          if (horizontalOnly && style.textOverflow === "ellipsis" && style.whiteSpace === "nowrap") {
            // Deliberate single-line ellipsis truncation is an affordance, not
            // a clip; hard clips (no ellipsis) and vertical cuts still fail.
            return false
          }
          return element.scrollWidth > element.clientWidth + 2 ||
            element.scrollHeight > element.clientHeight + 2
        })
        .slice(0, 8)
        .map((element) => ({
          tagName: element.tagName.toLowerCase(),
          text: element.innerText.trim().replace(/\s+/g, " ").slice(0, 80),
        }))
      const contentRects = Array.from(document.body.querySelectorAll("*"))
        .filter((element): element is HTMLElement => element instanceof HTMLElement)
        .filter((element) => !isIgnoredForRenderedQuality(element))
        .filter((element) => {
          const rect = element.getBoundingClientRect()
          const style = window.getComputedStyle(element)
          if (rect.width <= 0 || rect.height <= 0 || style.visibility === "hidden" || style.display === "none") {
            return false
          }
          const hasDirectVisibleText = Array.from(element.childNodes)
            .some((node) => node.nodeType === Node.TEXT_NODE && (node.textContent || "").trim().length > 0)
          const isInteractive = element.matches("button,a,input,textarea,select,[role='button'],[role='link']")
          return hasDirectVisibleText || isInteractive
        })
        .map((element) => element.getBoundingClientRect())
      const contentBounds = contentRects.reduce<{
        bottom: number
        left: number
        right: number
        top: number
      } | null>((bounds, rect) => {
        if (!bounds) {
          return {
            bottom: rect.bottom,
            left: rect.left,
            right: rect.right,
            top: rect.top,
          }
        }
        return {
          bottom: Math.max(bounds.bottom, rect.bottom),
          left: Math.min(bounds.left, rect.left),
          right: Math.max(bounds.right, rect.right),
          top: Math.min(bounds.top, rect.top),
        }
      }, null)
      const viewportArea = Math.max(1, window.innerWidth * window.innerHeight)
      const contentFootprintRatio = contentBounds
        ? Math.max(0, contentBounds.right - contentBounds.left) *
          Math.max(0, contentBounds.bottom - contentBounds.top) /
          viewportArea
        : 0
      const visibleElementCount = Array.from(document.body.querySelectorAll("*"))
        .filter((element) => !isIgnoredForRenderedQuality(element))
        .filter((element) => {
          const rect = element.getBoundingClientRect()
          const style = window.getComputedStyle(element)
          return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none"
        }).length

      return {
        bodyTextLength: bodyText.length,
        clientWidth: document.documentElement.clientWidth,
        clippedTextElements,
        contentFootprintRatio,
        scrollWidth: document.documentElement.scrollWidth,
        unnamedInteractive,
        visibleElementCount,
      }
    }),
  ])

  const selectors = axeResults.violations.flatMap((violation) =>
    violation.nodes.slice(0, 5).map((node) => String(node.target[0] || "")),
  ).filter(Boolean)
  const targetDiagnostics = await page.evaluate((targets) => Object.fromEntries(targets.map((selector) => {
    try {
      const element = document.querySelector(selector)
      return [selector, element ? {
        html: element.outerHTML.slice(0, 1_200),
        text: element.textContent?.trim().replace(/\s+/g, " ").slice(0, 240) || "",
      } : null]
    } catch {
      return [selector, null]
    }
  })), selectors)
  const axeViolationSummary = axeResults.violations.map((violation) => ({
    id: violation.id,
    impact: violation.impact,
    nodes: violation.nodes.slice(0, 5).map((node) => ({
      target: node.target,
      failureSummary: node.failureSummary,
      element: targetDiagnostics[String(node.target[0] || "")] ?? null,
    })),
  }))
  const checks: CodevalancheRenderedQualityCheck[] = [
    check(
      "axe-violations",
      "Axe reports no accessibility violations.",
      axeViolationSummary,
      [],
      axeResults.violations.length === 0,
    ),
    check(
      "visible-content",
      "Viewport contains visible product content.",
      metrics.visibleElementCount,
      "> 0",
      metrics.visibleElementCount > 0,
    ),
    check(
      "non-empty-copy",
      "Rendered body text is not effectively blank.",
      metrics.bodyTextLength,
      `>= ${minVisibleTextLength}`,
      metrics.bodyTextLength >= minVisibleTextLength,
    ),
    check(
      "content-footprint",
      "Visible product content occupies a meaningful viewport area.",
      Number(metrics.contentFootprintRatio.toFixed(3)),
      ">= 0.05",
      metrics.contentFootprintRatio >= 0.05,
    ),
    check(
      "no-horizontal-overflow",
      "Document does not create horizontal viewport overflow.",
      metrics.scrollWidth,
      `<= ${metrics.clientWidth + 2}`,
      metrics.scrollWidth <= metrics.clientWidth + 2,
    ),
    check(
      "no-clipped-text",
      "Visible text is not clipped by fixed containers.",
      metrics.clippedTextElements,
      [],
      metrics.clippedTextElements.length === 0,
    ),
    check(
      "named-interactive-controls",
      "Interactive controls expose an accessible name.",
      metrics.unnamedInteractive,
      [],
      metrics.unnamedInteractive.length === 0,
    ),
  ]
  const passedCount = checks.filter((item) => item.passed).length
  const score = checks.length === 0 ? 0 : passedCount / checks.length

  return {
    checks,
    score,
    status: checks.every((item) => item.passed) ? "pass" : "fail",
  }
}

function check(
  id: string,
  label: string,
  actual: unknown,
  expected: unknown,
  passed: boolean,
): CodevalancheRenderedQualityCheck {
  return { actual, expected, id, label, passed }
}
