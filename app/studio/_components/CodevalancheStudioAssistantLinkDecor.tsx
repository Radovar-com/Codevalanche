"use client"

import { useState, type MouseEvent, type ReactNode } from "react"
import { YouTubeBrand, Figma, FileText, GitHubBrand, Gitlab, Globe, Linkedin, Mail, Package, Slack } from "@/components/ui/icons"

import { buildCodevalancheStudioExternalImageProxyUrl } from "./codevalancheStudioAssistantMarkdownImage"

/**
 * WHAT A LINK IN AN ANSWER WEARS (owner, 13 Oct 2026: "like Codex").
 *
 * Presentation only -- where a link goes, and whether it may, is still
 * `AssistantLink`'s decision in the message body. One glyph, glued to the
 * first letter:
 *
 * - a FILE the answer names: a small type badge ("TS", "PY", "MD");
 * - an e-mail address: an envelope;
 * - YouTube: its red logo (a video link is drawn as a card instead);
 * - a bare URL (the text IS the address): the site's favicon, fetched only
 *   through the app's own image proxy -- the one governed path an answer's
 *   remote image already takes -- and the globe whenever that fails;
 * - a known host (GitHub, GitLab, Figma, ...): its monochrome glyph;
 * - any other page: the globe.
 *
 * An in-page link (`#section`, a footnote) wears nothing and scrolls inside
 * its own message: ids repeat from one answer to the next, so the document's
 * own fragment navigation could land in another message.
 */

const ASSISTANT_LINK_HOST_ICONS: ReadonlyArray<{ suffixes: readonly string[]; Icon: typeof Globe }> = [
  { suffixes: ["github.com", "githubusercontent.com", "github.io"], Icon: GitHubBrand },
  { suffixes: ["gitlab.com"], Icon: Gitlab },
  { suffixes: ["figma.com"], Icon: Figma },
  { suffixes: ["slack.com"], Icon: Slack },
  { suffixes: ["linkedin.com"], Icon: Linkedin },
  { suffixes: ["npmjs.com", "crates.io", "pypi.org"], Icon: Package },
]

const YOUTUBE_HOSTS = ["youtube.com", "youtu.be", "youtube-nocookie.com"]

function hostOf(href: string | undefined): string | null {
  if (!href) return null
  try {
    return new URL(href, "https://localhost").hostname.toLowerCase()
  } catch {
    return null
  }
}

function hostMatches(host: string, suffixes: readonly string[]): boolean {
  return suffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
}

/** The glyph a web page's link wears from its host: a known brand, else the globe. */
function resolveAssistantLinkIcon(href: string | undefined) {
  const host = hostOf(href)
  if (!host) return Globe
  return ASSISTANT_LINK_HOST_ICONS.find(({ suffixes }) => hostMatches(host, suffixes))?.Icon ?? Globe
}

/** "TS" for `src/app.ts`, null for `Dockerfile` or a folder. */
function resolveAssistantFileBadge(path: string | null | undefined): string | null {
  if (!path) return null
  const name = path.replace(/[?#].*$/u, "").replace(/(?::\d+){1,2}$/u, "").split(/[\\/]/u).pop() ?? ""
  const extension = /\.([A-Za-z0-9+]{1,8})$/u.exec(name)?.[1]
  if (!extension || name.startsWith(".") && name.indexOf(".", 1) < 0) return null
  return extension.slice(0, 4).toUpperCase()
}

/** The line a file link points at: `#L42`, `#L42-L50`, `:42` or `:42:7`. */
export function resolveAssistantLinkLine(href: string | null | undefined): number | null {
  if (!href) return null
  const match = /#L(\d+)(?:C\d+)?(?:-L?\d+)?$/u.exec(href) ?? /:(\d+)(?::\d+)?$/u.exec(href.replace(/[?#].*$/u, ""))
  const line = match ? Number(match[1]) : NaN
  return Number.isInteger(line) && line > 0 ? line : null
}

function isBareUrl(href: string, label: string): boolean {
  const normalise = (value: string) => value.trim().replace(/^https?:\/\//iu, "").replace(/\/$/u, "").toLowerCase()
  return label.length > 0 && normalise(label) === normalise(href)
}

/** Hosts whose favicon did not load, so later links skip straight to the globe. */
const FAILED_FAVICON_HOSTS = new Set<string>()
const MAX_FAILED_FAVICON_HOSTS = 128

function AssistantLinkFavicon({ host, className }: { host: string; className: string }) {
  const [failed, setFailed] = useState(() => FAILED_FAVICON_HOSTS.has(host))
  const src = buildCodevalancheStudioExternalImageProxyUrl(`https://${host}/favicon.ico`)
  if (failed || !src) return <Globe className={className} aria-hidden="true" />
  const fail = () => {
    FAILED_FAVICON_HOSTS.delete(host)
    FAILED_FAVICON_HOSTS.add(host)
    while (FAILED_FAVICON_HOSTS.size > MAX_FAILED_FAVICON_HOSTS) {
      FAILED_FAVICON_HOSTS.delete(FAILED_FAVICON_HOSTS.values().next().value!)
    }
    setFailed(true)
  }
  return (
    <img
      src={src}
      alt=""
      aria-hidden="true"
      width={16}
      height={16}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      className={`${className} cv-agent-link-favicon`}
      onError={fail}
      onLoad={(event) => {
        // A tracking pixel or an empty placeholder is not a site's icon.
        if (event.currentTarget.naturalWidth < 8) fail()
      }}
    />
  )
}


/**
 * The one glyph a link wears; see the module comment for the order.
 * `className` is the prose link's text-sized glyph class, owned by the caller.
 */
export function CodevalancheStudioAssistantLinkGlyph(input: { href?: string; label: string; filePath: string | null; className: string }): ReactNode {
  const iconClass = input.className
  if (input.filePath !== null) {
    const badge = resolveAssistantFileBadge(input.filePath)
    return badge
      // Drawn from `data-badge` by CSS, so "TS" is never part of the link's
      // text: a selection, a quote or a copy holds only what the answer wrote.
      ? <span className="cv-agent-link-badge" data-badge={badge} aria-hidden="true" />
      : <FileText className={iconClass} aria-hidden="true" />
  }
  const href = input.href ?? ""
  if (/^mailto:/iu.test(href)) return <Mail className={iconClass} aria-hidden="true" />
  const host = hostOf(href)
  if (host && hostMatches(host, YOUTUBE_HOSTS)) return <YouTubeBrand className={`${iconClass} cv-agent-link-youtube`} />
  const Icon = resolveAssistantLinkIcon(href)
  if (host && Icon === Globe && /^https:\/\//iu.test(href) && host.includes(".") && !/^[\d.]+$|^\[/u.test(host)
    && isBareUrl(href, input.label)) {
    return <AssistantLinkFavicon key={host} host={host} className={iconClass} />
  }
  return <Icon className={iconClass} aria-hidden="true" />
}

function prefersReducedMotion(): boolean {
  return (typeof document !== "undefined" && document.documentElement.getAttribute("data-reduce-motion") === "true")
    || (typeof window !== "undefined" && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches)
}

/**
 * Scrolls to `#fragment` inside the message the link sits in. A heading
 * answers to its slug (`data-cv-anchor`, which a table of contents writes) as
 * well as to its id; footnotes and their back-links carry ids that are already
 * unique to the message.
 */
export function scrollToAssistantAnchor(link: HTMLElement, href: string): boolean {
  let fragment: string
  try {
    fragment = decodeURIComponent(href.replace(/^#/u, ""))
  } catch {
    fragment = href.replace(/^#/u, "")
  }
  const root = link.closest(".cv-response-body")
  if (!root || !fragment) return false
  const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(fragment) : fragment.replace(/["\\]/gu, "\\$&")
  const target = root.querySelector<HTMLElement>(`[id="${escaped}"]`)
    ?? root.querySelector<HTMLElement>(`[data-cv-anchor="${escaped}"]`)
    ?? root.querySelector<HTMLElement>(`[data-cv-anchor="${escaped.toLowerCase()}"]`)
  if (!target) return false
  target.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" })
  if (target.tabIndex < 0 && !target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1")
  target.focus({ preventScroll: true })
  return true
}

/** A same-message link: a table of contents entry, a footnote or its way back. */
export function CodevalancheStudioAssistantAnchorLink(input: {
  href: string
  id?: string
  footnoteRef?: boolean
  footnoteBackref?: boolean
  describedBy?: string
  label?: string
  children?: ReactNode
}) {
  const className = input.footnoteRef
    ? "cv-agent-footnote-ref"
    : input.footnoteBackref ? "cv-agent-footnote-backref" : "cv-agent-link cv-agent-anchor-link"
  return (
    <a
      href={input.href}
      id={input.id}
      className={className}
      data-footnote-ref={input.footnoteRef ? "" : undefined}
      data-footnote-backref={input.footnoteBackref ? "" : undefined}
      aria-describedby={input.describedBy}
      aria-label={input.label}
      onClick={(event: MouseEvent<HTMLAnchorElement>) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        scrollToAssistantAnchor(event.currentTarget, input.href)
      }}
    >
      {input.children}
    </a>
  )
}
