"use client"

import { createContext } from "react"

/**
 * ONE COMPANION PER WINDOW. The Side chat mounts a second, real chat panel --
 * composer and all -- so it used to draw a second companion beside the main
 * one. A surface that nests a chat panel says so with this context, and the
 * nested composer draws none.
 *
 * Its own module, not the mount's: tests that replace the mount with a stub
 * still give the Side chat a real context to provide.
 */
export const CodevalancheStudioCompanionSuppressedContext = createContext(false)
