import { AppWindow } from "@/components/ui/icons"
import { ProviderIcon } from "../../_components/ProviderIcon"
import { CODEVALANCHE_DESKTOP_IMPORT_CHATGPT_EXPORT_SOURCE_ID } from "./codevalancheDesktopImportSectionModel.ts"

/*!
 * Codex and Cursor paths from @lobehub/icons-static-svg 1.107.0
 * MIT License
 *
 * Copyright (c) 2023 LobeHub
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
const codexPath = "M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z"
const cursorPath = "M22.106 5.68L12.5.135a.998.998 0 00-.998 0L1.893 5.68a.84.84 0 00-.419.726v11.186c0 .3.16.577.42.727l9.607 5.547a.999.999 0 00.998 0l9.608-5.547a.84.84 0 00.42-.727V6.407a.84.84 0 00-.42-.726zm-.603 1.176L12.228 22.92c-.063.108-.228.064-.228-.061V12.34a.59.59 0 00-.295-.51l-9.11-5.26c-.107-.062-.063-.228.062-.228h18.55c.264 0 .428.286.296.514z"

// Decorative only. The adjacent title supplies the accessible name.
// Source IDs never become URLs, including on a newer server.
export function ImportSourceLogo({ sourceId }: { sourceId: string }) {
  const className = "size-5! shrink-0"
  switch (sourceId) {
    case "claude-code":
      return <ProviderIcon provider="anthropic-cli" className={className} />
    case CODEVALANCHE_DESKTOP_IMPORT_CHATGPT_EXPORT_SOURCE_ID:
      return <ProviderIcon provider="openai" symbol className={className} />
    case "codex":
    case "cursor":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
          <path fillRule="evenodd" d={sourceId === "codex" ? codexPath : cursorPath} />
        </svg>
      )
    case "zcode":
    case "t3-code":
    case "synara":
    case "orca": {
      const file = sourceId === "t3-code" ? "/brand/import/t3-code.svg" : sourceId === "zcode" ? "/brand/import/zcode.png"
        : sourceId === "synara" ? "/brand/import/synara.png" : "/brand/import/orca.png"
      // Static packaged assets, including in the offline desktop WebView.
      return <img src={file} alt="" aria-hidden="true" width={20} height={20} className={className} />
    }
    default:
      return <AppWindow className={className} aria-hidden="true" />
  }
}
