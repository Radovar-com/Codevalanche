import React from "react"
import { createRoot } from "react-dom/client"
import { SonnerToastHost } from "../../../app/_components/SonnerToastHost"
import { showStudioFeedbackToast } from "../../../app/_components/studioFeedbackToast"

createRoot(document.getElementById("root")!).render(<SonnerToastHost />)
Object.assign(window, { showStudioFeedbackToast })
