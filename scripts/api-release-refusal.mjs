/** A missing Next route is not evidence that the product refused a request. */
export function refusedAnyhow(r) {
  return r.json?.ok === false || (r.status >= 400 && r.status < 500 && r.status !== 404)
    ? true
    : `expected a refusal, got ${r.status} ${r.text.slice(0, 120)}`
}
