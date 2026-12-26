"use client"

import type { ComponentProps } from "react"
import dynamic from "next/dynamic"
import { CodevalancheStudioProjectPanel } from "./CodevalancheStudioProjectPanel"

const ResultsContent = dynamic(() => import("./CodevalancheStudioPaneContent").then(module => module.CodevalancheStudioResultsContent), { ssr: false })

/** The project panel with the results pane that exists, loaded when it is first shown. */
export function CodevalancheStudioProjectPane({ renderProps, ...panel }: Omit<ComponentProps<typeof CodevalancheStudioProjectPanel>, "results">
  & Pick<ComponentProps<typeof ResultsContent>, "renderProps">) {
  return <CodevalancheStudioProjectPanel {...panel} results={<ResultsContent controls={null} renderProps={renderProps} />} />
}
