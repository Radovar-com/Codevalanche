export type RuntimeWireInteger = string & {
  readonly __brand: "RuntimeWireInteger"
}

export type CodevalancheRuntimeEnvelope<T> = Readonly<{
  schemaVersion: 1
  ownerId: string
  runtimeInstanceId: string
  generation: RuntimeWireInteger
  seq: RuntimeWireInteger
  occurredAt: string
  payload: T
}>
