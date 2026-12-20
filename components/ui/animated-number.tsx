"use client"

import { useMemo } from "react"

import { cn } from "@/lib/utils"

const DIGITS = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"] as const

/**
 * A number whose digits roll to a new value like a counter instead of
 * jumping: usage, tokens, cost, counts. Formatting is the caller's (locale,
 * percent, currency) through `format`; only ASCII digits roll, every other
 * character (separators, %, currency, non-Latin digits) is shown as is.
 * Screen readers get the whole formatted value once.
 */
export function AnimatedNumber({ value, format, locale, className }: {
  value: number
  format?: (value: number) => string
  /** Used by the default formatter only. */
  locale?: string
  className?: string
}) {
  const text = useMemo(
    () => (format ? format(value) : new Intl.NumberFormat(locale).format(value)),
    [format, locale, value],
  )
  // Positions are counted from the right, so units stay units when the number
  // gains a digit and the reels that already exist keep rolling.
  const characters = Array.from(text)
  return (
    <span data-slot="animated-number" className={cn("cv-number", className)}>
      <span className="sr-only">{text}</span>
      <span aria-hidden="true" className="inline-flex">
        {characters.map((character, index) => {
          const key = characters.length - index
          const digit = DIGITS.indexOf(character as (typeof DIGITS)[number])
          if (digit < 0) return <span key={`c${key}`} className="cv-number-digit">{character}</span>
          return (
            <span key={`d${key}`} className="cv-number-digit">
              <span className="cv-number-reel" style={{ ["--cv-digit" as string]: digit }}>
                {DIGITS.map(d => <span key={d}>{d}</span>)}
              </span>
            </span>
          )
        })}
      </span>
    </span>
  )
}
