import { z } from "zod"

/**
 * Keeps the fields a newer engine adds, but gives the screen only the declared
 * names. A plain `.loose()` lets it read any name, so a field that the engine
 * renames would become `undefined` without a word from the type check.
 */
export function keepExtras<Shape extends z.core.$ZodLooseShape>(schema: z.ZodObject<Shape, z.core.$ZodObjectConfig>) {
  return schema.loose() as unknown as z.ZodObject<Shape, z.core.$strip>
}

/** An answer with these fields, and whatever a newer engine adds beside them. */
export function openReply<Shape extends z.core.$ZodLooseShape>(shape: Shape) {
  return keepExtras(z.object(shape))
}

/**
 * Reads some declared fields in the screen's own way. `.extend()` takes any
 * name, so after a rename it would keep demanding the field that is gone.
 */
export function readFields<Shape extends z.core.$ZodLooseShape, Read extends { [Key in keyof Shape]?: z.ZodType }>(
  schema: z.ZodObject<Shape, z.core.$strip>, read: Read & Record<Exclude<keyof Read, keyof Shape>, never>,
) {
  return schema.extend(read as Read)
}
