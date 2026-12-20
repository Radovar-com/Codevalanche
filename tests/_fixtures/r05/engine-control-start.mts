// Fixture H-L14-06: pornește planul de control Rust prin funcția REALĂ a produsului, într-un proces separat.
// Un 'error' emis de copil fără ascultător = excepție necaptată = procesul moare înainte ca promisiunea să se încheie.
import "../../_helpers/r05-loader/register.mts"

if (process.env.R05_NEXT_ERROR_HANDLER === "1") {
  process.on("uncaughtException", () => console.log("NEXT-LIKE:uncaught"))
}

const mod = await import("../../../lib/desktop/codevalancheDesktopManagedLocalEngineSidecar.ts")

try {
  await mod.maybeStartCodevalancheManagedLocalEngineSidecar(async () => false)
  console.log("RESULT:resolved")
} catch (error) {
  console.log(`RESULT:rejected:${error instanceof Error ? error.message : String(error)}`.slice(0, 300))
}
