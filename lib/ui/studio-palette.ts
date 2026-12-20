import { getCodevalancheCodeThemeSeeds, type CodevalancheThemeSeeds, type CodevalancheThemeVariant } from "./theme-state.ts"

/** The reviewed Studio surfaces, stored as sRGB colours so Chromium and native surfaces agree. */
interface StudioPalette {
  readonly side: string
  readonly composer: string
  readonly bubble: string
  readonly bubbleInk: string
  readonly chrome: string
  readonly header: string
  readonly card: string
  readonly cardEdge: string
  readonly hoverEdge: string
  readonly selected: string
  readonly selectedEdge: string
  readonly composerEdge: string
  readonly bubbleEdge: string
  readonly hover: string
  readonly code: string
  readonly line: string
  readonly warn: string
  readonly info: string
  readonly danger?: string
  readonly success?: string
  readonly secondary: string
  readonly muted: string
  /** A task pane one step below the Coordinator (K4, Maintainer 13 Nov 2026). */
  readonly task?: string
}

const PALETTES: Readonly<Record<string, Partial<Record<CodevalancheThemeVariant, StudioPalette>>>> = {
  "codevalanche": {
    light: {
      side: "#f3efeb", task: "#f8f8f7", composer: "#fcf9f6", bubble: "#713f21", bubbleInk: "#fff8f2",
      chrome: "#eeeeed", header: "#fdfdfc", card: "#ffffff", cardEdge: "#dcdcd9",
      hoverEdge: "#c0b3a8", selected: "#f1e6dc", selectedEdge: "#a36d48", composerEdge: "#d0c2b6",
      bubbleEdge: "#875539", hover: "#ebe3dc", code: "#f0f0f0", line: "#dfd6ce",
      warn: "#b45309", info: "#1d63d8", danger: "#cc1f2d", success: "#15803d", secondary: "#3b3d40", muted: "#55585e",
    },
    dark: {
      side: "#151210", task: "#0e0e0e", composer: "#241e1a", bubble: "#492d1e", bubbleInk: "#fff8f2",
      chrome: "#070707", header: "#191614", card: "#272321", cardEdge: "#40362f",
      hoverEdge: "#625044", selected: "#35271f", selectedEdge: "#d29a6d", composerEdge: "#4b3b31",
      bubbleEdge: "#60402c", hover: "#302823", code: "#1a1a1a", line: "#312821",
      warn: "#f0b429", info: "#5b9bf8", danger: "#f25c66", success: "#3fd085", secondary: "#d1d1d1", muted: "#ababae",
    },
  },
  "obsidian": {
    light: {
      side: "#f4f6fa", task: "#fcfdff", composer: "#ffffff", bubble: "#eff3fa", bubbleInk: "#111622",
      chrome: "#ebedf2", header: "#fbfcff", card: "#ffffff", cardEdge: "#dfe4ee",
      hoverEdge: "#c1cbe0", selected: "#ebf2ff", selectedEdge: "#3b76e1", composerEdge: "#cdd5e5",
      bubbleEdge: "#d6dff0", hover: "#e4e8f1", code: "#f3f5fa", line: "#d7dde9",
      warn: "#9c6514", info: "#255cc4", secondary: "#3e485c", muted: "#525d73",
    },
    dark: {
      side: "#0f1219", task: "#12161f", composer: "#151a25", bubble: "#1c2435", bubbleInk: "#f1f4fa",
      chrome: "#090b10", header: "#141822", card: "#171c27", cardEdge: "#252c3d",
      hoverEdge: "#36415a", selected: "#1b253a", selectedEdge: "#6ba3f7", composerEdge: "#2a3346",
      bubbleEdge: "#2d3952", hover: "#1c2230", code: "#0c0f16", line: "#232a3a",
      warn: "#d8a352", info: "#6ba3f7", secondary: "#b9c2d4", muted: "#939eb5",
    },
  },
  "titanium": {
    light: {
      side: "#edf3f2", task: "#fcfdfd", composer: "#f4f8f7", bubble: "#145d57", bubbleInk: "#f0fdfa",
      chrome: "#eaeced", header: "#fafcfc", card: "#ffffff", cardEdge: "#dde3e6",
      hoverEdge: "#b5c6c3", selected: "#e2f1ee", selectedEdge: "#14857e", composerEdge: "#c4d4d1",
      bubbleEdge: "#34736f", hover: "#e5eeec", code: "#f2f5f6", line: "#d4e0de",
      warn: "#9c6514", info: "#1c5e8a", secondary: "#39474c", muted: "#516066",
    },
    dark: {
      side: "#171d20", task: "#15171b", composer: "#252e32", bubble: "#16413e", bubbleInk: "#f0fdfa",
      chrome: "#0b0c0e", header: "#1a2124", card: "#232a2d", cardEdge: "#354347",
      hoverEdge: "#4b6266", selected: "#1e3433", selectedEdge: "#4ad1c7", composerEdge: "#415356",
      bubbleEdge: "#305a56", hover: "#2c383a", code: "#0e1013", line: "#2c393c",
      warn: "#d8a352", info: "#6ba3f7", secondary: "#bcc3cc", muted: "#959eab",
    },
  },
  "bronze": {
    light: {
      side: "#f3eee5", task: "#fbf9f6", composer: "#f9f6f0", bubble: "#72491f", bubbleInk: "#fff9ef",
      chrome: "#edeae4", header: "#fcfbf9", card: "#ffffff", cardEdge: "#e2ded6",
      hoverEdge: "#c4b9a6", selected: "#f8f0e4", selectedEdge: "#a66d32", composerEdge: "#d4c7b3",
      bubbleEdge: "#875e34", hover: "#ece5d8", code: "#f4f1eb", line: "#ded6c8",
      warn: "#965a10", info: "#245aa3", secondary: "#49423a", muted: "#5d564d",
    },
    dark: {
      side: "#1d1a17", task: "#191715", composer: "#2b251f", bubble: "#4a3420", bubbleInk: "#fff9ef",
      chrome: "#0d0d10", header: "#201c18", card: "#28231e", cardEdge: "#41362a",
      hoverEdge: "#60503e", selected: "#362b20", selectedEdge: "#d4a169", composerEdge: "#4e4032",
      bubbleEdge: "#634b32", hover: "#322920", code: "#101014", line: "#332a22",
      warn: "#d8a352", info: "#6ba3f7", secondary: "#c4beb4", muted: "#9e988e",
    },
  },
  "terracotta": {
    light: {
      side: "#f1efec", composer: "#f6f5f2", bubble: "#834124", bubbleInk: "#ffffff",
      chrome: "#d7d5d3", header: "#f8f7f6", card: "#fefefe", cardEdge: "#d9d9da",
      hoverEdge: "#bbbbbc", selected: "#f2e7e3", selectedEdge: "#a25333", composerEdge: "#bcbcba",
      bubbleEdge: "#92583e", hover: "#e3e1df", code: "#f5f4f3", line: "#e1e0df",
      warn: "#805202", info: "#215ba7", secondary: "#3b3d40", muted: "#55585e",
    },
    dark: {
      side: "#201e1d", composer: "#32302e", bubble: "#533426", bubbleInk: "#ffffff",
      chrome: "#090808", header: "#201f1f", card: "#2e2c2b", cardEdge: "#42403f",
      hoverEdge: "#5c5a59", selected: "#4b3b33", selectedEdge: "#e6885f", composerEdge: "#595756",
      bubbleEdge: "#664a3e", hover: "#2e2c2b", code: "#212020", line: "#2e2d2d",
      warn: "#efb74c", info: "#74acff", secondary: "#d1d1d1", muted: "#aaaaad",
    },
  },
  "cobalt": {
    light: {
      side: "#eef1f5", composer: "#f4f6f8", bubble: "#194c84", bubbleInk: "#ffffff",
      chrome: "#d4d7db", header: "#f8f8f8", card: "#fefeff", cardEdge: "#d9d9da",
      hoverEdge: "#bbbbbd", selected: "#e2ebf4", selectedEdge: "#2f6cab", composerEdge: "#bbbcbe",
      bubbleEdge: "#356193", hover: "#e0e3e7", code: "#f5f5f5", line: "#e1e1e1",
      warn: "#815301", info: "#215caa", secondary: "#3b3d40", muted: "#55585e",
    },
    dark: {
      side: "#191d23", composer: "#292f36", bubble: "#193b63", bubbleInk: "#f6faff",
      chrome: "#070809", header: "#191c20", card: "#272b30", cardEdge: "#3c3f44",
      hoverEdge: "#56595d", selected: "#303d4d", selectedEdge: "#629be6", composerEdge: "#52575c",
      bubbleEdge: "#315074", hover: "#272b30", code: "#1a1d21", line: "#282b2e",
      warn: "#efb74c", info: "#74acff", secondary: "#d1d1d1", muted: "#a7a7aa",
    },
  },
  "indigo": {
    light: {
      side: "#efedf4", composer: "#f5f4f8", bubble: "#494187", bubbleInk: "#ffffff",
      chrome: "#d5d3da", header: "#f7f7f8", card: "#fefefe", cardEdge: "#d9d9da",
      hoverEdge: "#bbbbbc", selected: "#e9e8f4", selectedEdge: "#6457b1", composerEdge: "#bbbbbe",
      bubbleEdge: "#5f5895", hover: "#e1dfe6", code: "#f4f4f5", line: "#e0e0e1",
      warn: "#7e5102", info: "#215aa5", secondary: "#3b3d40", muted: "#55585e",
    },
    dark: {
      side: "#1d1d23", composer: "#2e2e36", bubble: "#383265", bubbleInk: "#f7f5ff",
      chrome: "#080809", header: "#1d1d21", card: "#2b2b30", cardEdge: "#3f3f44",
      hoverEdge: "#59595d", selected: "#3d3b4d", selectedEdge: "#9992e6", composerEdge: "#56565c",
      bubbleEdge: "#4d4776", hover: "#2b2b30", code: "#1e1e22", line: "#2c2c2f",
      warn: "#efb74c", info: "#74acff", secondary: "#d1d1d1", muted: "#a8a8ab",
    },
  },
  "slate": {
    light: {
      side: "#efefed", composer: "#f6f6f4", bubble: "#e8e8e5", bubbleInk: "#181818",
      chrome: "#d5d5d4", header: "#f8f8f8", card: "#fefefe", cardEdge: "#d9d9da",
      hoverEdge: "#bbbbbc", selected: "#e6e6e6", selectedEdge: "#4a4a47", composerEdge: "#bcbcbb",
      bubbleEdge: "#cfcfcc", hover: "#e1e1df", code: "#f5f5f5", line: "#e1e1e1",
      warn: "#805202", info: "#215ba7", secondary: "#3b3d40", muted: "#55585e",
    },
    dark: {
      side: "#202020", composer: "#313131", bubble: "#2a2a2a", bubbleInk: "#fafafa",
      chrome: "#090909", header: "#212121", card: "#2e2e2e", cardEdge: "#424242",
      hoverEdge: "#5c5c5c", selected: "#494949", selectedEdge: "#d5d5d5", composerEdge: "#585858",
      bubbleEdge: "#414141", hover: "#2e2e2e", code: "#222222", line: "#2f2f2f",
      warn: "#efb74c", info: "#8ebbfd", secondary: "#d1d1d1", muted: "#b9b9bb",
    },
  },
  "ruby": {
    light: {
      side: "#f1edef", composer: "#f7f4f5", bubble: "#882c4e", bubbleInk: "#ffffff",
      chrome: "#d7d3d5", header: "#f8f8f8", card: "#fefefe", cardEdge: "#d9d9da",
      hoverEdge: "#bbbbbc", selected: "#f3e5e9", selectedEdge: "#a9425f", composerEdge: "#bdbbbc",
      bubbleEdge: "#964563", hover: "#e3dfe1", code: "#f5f5f5", line: "#e1e1e1",
      warn: "#7e5102", info: "#215aa5", secondary: "#3b3d40", muted: "#55585e",
    },
    dark: {
      side: "#201e20", composer: "#322e31", bubble: "#592b3a", bubbleInk: "#fff6f8",
      chrome: "#090809", header: "#1f1e1f", card: "#2e2c2e", cardEdge: "#424042",
      hoverEdge: "#5c5a5c", selected: "#4b383c", selectedEdge: "#e67787", composerEdge: "#595658",
      bubbleEdge: "#6b414f", hover: "#2e2c2e", code: "#201f20", line: "#2d2d2d",
      warn: "#efb74c", info: "#74acff", secondary: "#d1d1d1", muted: "#a8a8ab",
    },
  },
  "onyx": {
    light: {
      side: "#eeeff0", composer: "#f7f7f8", bubble: "#232427", bubbleInk: "#ffffff",
      chrome: "#d4d5d6", header: "#f8f8f8", card: "#fefefe", cardEdge: "#d9d9da",
      hoverEdge: "#bbbbbc", selected: "#e4e5e5", selectedEdge: "#3e4045", composerEdge: "#bdbdbe",
      bubbleEdge: "#3d3e41", hover: "#e0e1e2", code: "#f5f5f5", line: "#e1e1e1",
      warn: "#805202", info: "#215ba7", secondary: "#3b3d40", muted: "#55585e",
    },
    dark: {
      side: "#19191b", composer: "#252528", bubble: "#29292d", bubbleInk: "#ffffff",
      chrome: "#070707", header: "#19191a", card: "#272729", cardEdge: "#3c3c3d",
      hoverEdge: "#565658", selected: "#434446", selectedEdge: "#dadbdd", composerEdge: "#4f4f51",
      bubbleEdge: "#414144", hover: "#272729", code: "#1a1a1b", line: "#282829",
      warn: "#efb74c", info: "#82b4fe", secondary: "#d1d1d1", muted: "#b2b2b4",
    },
  },
}

export function resolveStudioPalette(id: string, mode: CodevalancheThemeVariant, seeds: CodevalancheThemeSeeds): StudioPalette | undefined {
  if (!Object.prototype.hasOwnProperty.call(PALETTES, id)) return undefined
  const base = getCodevalancheCodeThemeSeeds(id, mode)
  if (seeds.surface !== base.surface || seeds.ink !== base.ink || seeds.accent !== base.accent) return undefined
  return PALETTES[id]?.[mode]
}
