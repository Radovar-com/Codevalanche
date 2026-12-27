/**
 * The JSON body of an answer, or `null` when it carries none that can be read
 * (cut short, empty, an HTML page). `null` is no answer: each caller's reader
 * refuses it and says so in its own words, it never stands for an empty result.
 */
export function readResponseBody(response: Pick<Response, "json">): Promise<unknown> {
  return response.json().catch(() => null)
}
