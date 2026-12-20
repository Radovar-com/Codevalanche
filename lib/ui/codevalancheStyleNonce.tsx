'use client'

import { createContext, useContext } from 'react'

/** Optional per-document CSP style nonce. Desktop keeps its existing default. */
export const CodevalancheStyleNonceContext = createContext<string | undefined>(undefined)
export const useCodevalancheStyleNonce = () => useContext(CodevalancheStyleNonceContext)
