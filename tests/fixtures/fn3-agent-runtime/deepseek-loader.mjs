// Test-only explicit Node loader; production uses the qualified third-party loader.
export async function resolve(specifier, context, nextResolve) { return nextResolve(specifier, context) }
