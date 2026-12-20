
export function isCodexNativeCompactCommand(displayPrompt: string): boolean {
  return /^\s*\/compact\s*$/u.test(displayPrompt)
}
