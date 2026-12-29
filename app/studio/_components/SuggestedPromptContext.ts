"use client"

import { createContext } from "react"

// Limited to the original prompt row, even when older history is windowed.
export const SuggestedPromptContext = createContext(false)
