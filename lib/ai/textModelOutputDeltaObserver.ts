import type { TextModelInvocationOptions } from "./textModelTypes.ts"

/**
 * Which observer an invocation's generated output belongs to.
 *
 * A response format decides who may see the bytes, and the answer is the same
 * for every family: plain text is user-visible and goes to `onTextDelta`;
 * structured output is a private model contract whose only publishable field a
 * caller must project itself, so it goes to `onStructuredTextDelta`. Both
 * commit the invocation identically — once a non-empty fragment is observed,
 * retry and fallback layers must not start a second response.
 *
 * WHY THIS IS A FUNCTION AND NOT A LINE OF CODE IN EACH PROVIDER. Native remote
 * providers already answered it this way. The local seam answered "neither" for
 * structured output: it forwarded nothing whenever `responseFormat === "json"`.
 * The consequence was invisible in chat and glaring everywhere else — plan,
 * write and evaluate mode all ask for structured output and read the visible
 * answer out of the `summary` field, so a local model's plan appeared in one
 * chunk at the end while every remote model typed it out. Two implementations
 * of one rule is how that divergence survived; one implementation is how it
 * stops coming back.
 */
export function resolveTextModelOutputDeltaObserver(
  options: Pick<TextModelInvocationOptions, "responseFormat" | "onTextDelta" | "onStructuredTextDelta">,
): ((delta: string) => void) | undefined {
  return options.responseFormat === "json"
    ? options.onStructuredTextDelta
    : options.onTextDelta
}
