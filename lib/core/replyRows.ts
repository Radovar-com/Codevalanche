import { z } from "zod"

/** Rows still to be read one by one, so that a broken row does not hide the good ones. */
export const unknownRows = z.array(z.unknown())

/** The part of a row that says which one it is, readable even when the rest is broken. */
export const rowIdentity = z.object({ id: z.string().refine(value => value.length > 0 && value.trim() === value) })
