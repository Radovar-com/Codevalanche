"use client"

/**
 * Codevalanche Companion — the one line the composer has to carry.
 *
 * WHY A MOUNT WRAPPER EXISTS AT ALL. `CodevalancheStudioChatPanel` is a 2400
 * line file that already reads a dozen stores; adding a settings fetch, a sprite
 * sheet decode and a preference subscription to it would put three more
 * lifecycles inside the component that owns the text box. Everything the
 * companion needs lives here instead, so the composer's own diff is an import
 * and an element, and turning the feature off is deleting one line.
 *
 * IT RENDERS NOTHING UNTIL IT KNOWS. `ready` gates the first paint so a user who
 * turned the companion OFF never sees the default pet flash on while the
 * settings read is in flight.
 */

import { useContext, useEffect, useState } from "react"

import {
  inspectCompanionCustomSheetGeometry,
  type CompanionCustomSheetGeometry,
} from "@/lib/companion/companionCustomSprite"
import { mapCompanionRunStatus } from "@/lib/companion/companionPetMood"

import { CodevalancheStudioCompanionPet } from "./CodevalancheStudioCompanionPet"
import { useCompanionArcadeEntry } from "./codevalancheArcadeEntry.ts"
import { CodevalancheStudioCompanionSuppressedContext } from "./codevalancheStudioCompanionSuppression"
import { useCodevalancheStudioCompanionPreference } from "./useCodevalancheStudioCompanionPreference"

export type CodevalancheStudioCompanionMountProps = {
  readonly isRunningAgent: boolean
  readonly projectionStatus?: string | null
  readonly hasPendingApproval?: boolean
}

/**
 * Decodes an imported sheet just far enough to learn its geometry.
 *
 * The bytes are already bounded and shape-checked before they are stored; this
 * only asks the browser for the two numbers the cell projection needs. A sheet
 * that fails to decode, or whose geometry breaks the documented layout, yields
 * null and the pet falls back to a built-in drawing rather than to a smear.
 */
function useCompanionCustomGeometry(source: string | null): CompanionCustomSheetGeometry | null {
  const [geometry, setGeometry] = useState<CompanionCustomSheetGeometry | null>(null)
  useEffect(() => {
    if (!source || typeof window === "undefined") {
      setGeometry(null)
      return
    }
    let active = true
    const image = new window.Image()
    image.onload = () => {
      if (!active) return
      const verdict = inspectCompanionCustomSheetGeometry({
        width: image.naturalWidth,
        height: image.naturalHeight,
      })
      setGeometry(verdict.ok ? verdict.geometry : null)
    }
    image.onerror = () => {
      if (active) setGeometry(null)
    }
    image.src = source
    return () => {
      active = false
    }
  }, [source])
  return geometry
}

export function CodevalancheStudioCompanionMount(props: CodevalancheStudioCompanionMountProps) {
  const suppressed = useContext(CodevalancheStudioCompanionSuppressedContext)
  return suppressed ? null : <CodevalancheStudioCompanionMountVisible {...props} />
}

function CodevalancheStudioCompanionMountVisible(props: CodevalancheStudioCompanionMountProps) {
  const openArcade = useCompanionArcadeEntry()
  const { companion, ready, persistScores, persistPosition, hide } = useCodevalancheStudioCompanionPreference()
  const geometry = useCompanionCustomGeometry(companion.customSprite)

  if (!ready || !companion.enabled) return null

  return (
    <CodevalancheStudioCompanionPet
      companion={companion}
      onOpenArcade={openArcade ?? null}
      isRunningAgent={props.isRunningAgent}
      status={mapCompanionRunStatus({
        status: props.projectionStatus,
        hasPendingApproval: props.hasPendingApproval,
      })}
      customGeometry={geometry}
      onPersistScores={persistScores}
      onPositionChange={persistPosition}
      onHide={hide}
    />
  )
}
