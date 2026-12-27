/**
 * The body of an answer, for a reader that checks it. A body that is not JSON
 * comes back as `null`, which every such reader refuses, so the screen says the
 * read failed instead of showing an empty result.
 */
export async function replyJson(response: Pick<Response, "json">): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}
