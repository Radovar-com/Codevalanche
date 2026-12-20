"use client"

import { useEffect, useRef, useState, type RefObject } from "react"
import { Button } from "@/components/ui/button"
import { SearchField } from "@/components/ui/search-field"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { vitrinaNavigationCopy } from "@/lib/localization/codevalancheVitrinaNavigationCopy"

type Entry = { id: string; title: string; details?: string }
type Section = Entry & { examples: Entry[] }

function sectionIndex(content: HTMLElement): Section[] {
  return Array.from(content.querySelectorAll<HTMLElement>(":scope > section[id]")).flatMap(section => {
    const title = section.querySelector("h2")?.textContent?.trim()
    if (!title) return []
    const examples = Array.from(section.querySelectorAll<HTMLElement>("[data-vitrina-example][id]")).flatMap(example => {
      const name = example.querySelector("[data-vitrina-example-title]")?.textContent?.trim()
      return name ? [{ id: example.id, title: name, details: example.dataset.vitrinaExample }] : []
    })
    return [{ id: section.id, title, examples }]
  })
}

export function CodevalancheVitrinaNavigation({ content, toolbar }: {
  content: RefObject<HTMLDivElement | null>
  toolbar: RefObject<HTMLElement | null>
}) {
  const { t, translator } = useCodevalancheStudioLocalization()
  const copy = vitrinaNavigationCopy(translator.locale)
  const rail = useRef<HTMLDivElement>(null)
  const loadedInitialFragment = useRef(false)
  const [sections, setSections] = useState<Section[]>([])
  const [active, setActive] = useState("")
  const [query, setQuery] = useState("")

  useEffect(() => {
    const gallery = content.current
    const page = gallery?.closest("main")
    const header = toolbar.current
    const navigation = rail.current
    if (!gallery || !page || !header || !navigation) return
    const index = sectionIndex(gallery)
    const targets = index.flatMap(({ id }) => document.getElementById(id) ?? [])
    let frame = 0
    const desktop = window.matchMedia("(min-width: 768px)")

    const updateActive = () => {
      const limit = (desktop.matches ? header : navigation).getBoundingClientRect().bottom + 24
      const current = targets.findLast(target => target.getBoundingClientRect().top <= limit) ?? targets[0]
      setActive(current?.id ?? "")
    }

    const measureChrome = () => {
      const headerHeight = header.offsetHeight
      const navigationHeight = desktop.matches ? 0 : navigation.offsetHeight
      page.style.setProperty("--vitrina-toolbar-height", `${headerHeight}px`)
      page.style.setProperty("--vitrina-chrome-height", `${headerHeight + navigationHeight}px`)
      page.style.setProperty("--vitrina-anchor-inset", `${headerHeight + navigationHeight + 16}px`)
    }

    function onScroll() {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(updateActive)
    }

    const initialize = requestAnimationFrame(() => {
      measureChrome()
      setSections(index)
      if (!loadedInitialFragment.current) {
        loadedInitialFragment.current = true
        document.getElementById(window.location.hash.slice(1))?.scrollIntoView()
      }
      updateActive()
    })

    const resize = new ResizeObserver(() => { measureChrome(); onScroll() })
    resize.observe(gallery)
    resize.observe(header)
    resize.observe(navigation)
    desktop.addEventListener("change", measureChrome)
    window.addEventListener("scroll", onScroll, { passive: true })
    window.addEventListener("hashchange", onScroll)
    window.addEventListener("resize", onScroll)
    return () => {
      resize.disconnect()
      desktop.removeEventListener("change", measureChrome)
      cancelAnimationFrame(initialize)
      cancelAnimationFrame(frame)
      window.removeEventListener("scroll", onScroll)
      window.removeEventListener("hashchange", onScroll)
      window.removeEventListener("resize", onScroll)
      page.style.removeProperty("--vitrina-toolbar-height")
      page.style.removeProperty("--vitrina-chrome-height")
      page.style.removeProperty("--vitrina-anchor-inset")
    }
  }, [content, toolbar, translator.locale])

  const normalized = (value: string) => value.toLocaleLowerCase(translator.formattingLocale).normalize("NFD").replace(/\p{M}/gu, "")
  const term = normalized(query.trim())
  const matches = (entry: Entry) => normalized([entry.title, entry.details, entry.id].filter(Boolean).join(" ")).includes(term)
  const entries = term ? sections.flatMap(section => [
    ...(matches(section) ? [section] : []),
    ...section.examples.filter(matches),
  ]) : sections

  return (
    <div ref={rail} className="fixed inset-x-0 top-[var(--vitrina-toolbar-height,0px)] z-20 min-w-0 self-start border-b border-[var(--cv-border-subtle)] bg-[var(--cv-bg)] md:sticky md:inset-x-auto md:z-10 md:border-b-0 md:border-e">
      <nav aria-label={copy.sections} className="hidden h-[calc(100dvh-var(--vitrina-toolbar-height,0px))] min-h-0 flex-col gap-3 px-3 py-4 md:flex">
        <SearchField value={query} onValueChange={setQuery} size="sm" aria-label={copy.search}
          placeholder={t("studio.componentCopy.search")} clearLabel={t("studio.componentCopy.clearSearch")} />
        <ul className="min-h-0 space-y-0.5 overflow-y-auto">
          {entries.map(entry => (
            <li key={entry.id}>
              <Button asChild variant="ghost" size="sm"
                className="h-auto min-h-[var(--cv-control-md)] w-full justify-start px-2.5 text-start aria-[current=location]:bg-[var(--cv-surface-hover)] aria-[current=location]:font-semibold">
                <a href={`#${entry.id}`} aria-current={entry.id === active ? "location" : undefined}>
                  <span className="min-w-0 whitespace-normal break-words">{entry.title}</span>
                </a>
              </Button>
            </li>
          ))}
        </ul>
        {term && !entries.length && <p role="status" className="px-2.5 text-platform-caption text-[var(--cv-fg-muted)]">{copy.empty}</p>}
      </nav>
      <div className="px-4 py-2 md:hidden">
        <Select value={active} onValueChange={id => { window.location.hash = id }}>
          <SelectTrigger size="sm" aria-label={copy.sections} className="w-full"><SelectValue placeholder={copy.sections} /></SelectTrigger>
          <SelectContent>
            {sections.map(section => <SelectItem key={section.id} value={section.id}>{section.title}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
    </div>
  )
}
