import { fromMarkdown } from "mdast-util-from-markdown"
import { gfmFromMarkdown } from "mdast-util-gfm"
import { gfm } from "micromark-extension-gfm"
import { mathFromMarkdown } from "mdast-util-math"
import { math } from "micromark-extension-math"
import type { Nodes } from "mdast"
import { splitCodevalancheVoiceSentences } from "../../../lib/codevalanche/voice/codevalancheVoiceSpeechSynthesis.ts"

const WEB_ADDRESS = /(?:[a-z][a-z\d+.-]*:\/\/|www\.)[^\s<>()]+/giu

/** Read link labels and prose, leaving destinations, code and tables on screen. */
export function prepareCodevalancheReadAloud(markdown: string, codeBlock: string): string[] {
  const tree = fromMarkdown(markdown, { extensions: [gfm(), math()], mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()] })
  const words = (node: Nodes): string => {
    switch (node.type) {
      case "text":
        return node.value.replace(WEB_ADDRESS, address => address.match(/[.,!?;:]+$/u)?.[0] ?? " ")
      case "code":
        return "\n" + codeBlock + ".\n"
      case "inlineCode":
      case "inlineMath":
      case "math":
      case "definition":
      case "footnoteDefinition":
      case "footnoteReference":
      case "table":
      case "html":
      case "image":
      case "imageReference":
        return " "
      case "link": {
        const label = node.children.map(words).join("")
        // GFM turns bare email addresses into links, too.
        return node.url === `mailto:${label}` ? "" : label
      }
      case "paragraph":
      case "heading":
        return "\n" + node.children.map(words).join("") + "\n"
      default:
        return "children" in node ? node.children.map(words).join("") : " "
    }
  }

  return words(tree).split(/\n+/u).flatMap(block =>
    splitCodevalancheVoiceSentences(block.replace(/\s+/gu, " ").replace(/\s+([.,!?;:])/gu, "$1").trim()))
    .filter(sentence => /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(sentence))
}
