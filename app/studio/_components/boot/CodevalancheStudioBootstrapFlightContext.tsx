'use client'

import { createContext } from 'react'
import type { CodevalancheStudioBootstrapFlight } from './codevalancheStudioBootstrapFlight.ts'

export const CodevalancheStudioBootstrapFlightContext = createContext<CodevalancheStudioBootstrapFlight | null>(null)
