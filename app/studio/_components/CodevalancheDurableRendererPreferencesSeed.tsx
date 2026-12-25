/** Only the server layout reads the request, persistent state and nonce.
 * The script has already been escaped by the preference serializer. */
export function CodevalancheDurableRendererPreferencesSeed({
  script,
  nonce,
}: {
  script: string
  nonce: string | undefined
}) {
  return <script nonce={nonce} data-codevalanche-durable-preferences="" dangerouslySetInnerHTML={{ __html: script }} />
}
