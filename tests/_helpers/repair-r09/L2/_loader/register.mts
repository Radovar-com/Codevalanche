// Înregistrează hook-urile de rezolvare. Se importă DINAMIC modulele produsului după ce acest fișier a fost evaluat:
//   import "./_loader/register.mts"; const mod = await import("../../../app/studio/...")
import { register } from "node:module"

register("./hooks.mjs", import.meta.url)
