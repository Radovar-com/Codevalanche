/**
 * File-row icon slot (V-303, reduced).
 *
 * This module shipped as a full row-chrome composer — base geometry, density,
 * interactive/selected/active/muted states and a `getFileRowClass` composer —
 * on the expectation that file trees, changed-files lists, attachment lists
 * and search results would all draw the same row.
 *
 * The fixed icon slot is adopted by the shared CodevalancheFileRowIcon in the
 * changed-files card and its browsing tree. The composer was examined at the card
 * site and rejected for a stated reason — the changed-files row is a
 * `details`/`summary` inside a divided list, so the composer's rounding, ring
 * and padding would have been a visual change with no way to verify it.
 *
 * The rest is deleted rather than left standing. An unconsumed module is not
 * free: it reads as the house style, so the next author either adopts it into
 * a surface it was never checked against, or writes the row by hand and now
 * there are two vocabularies. What remains is exactly what has a consumer.
 *
 * Pure, dependency-free — importable from `node --test`, server components and
 * the desktop shell alike.
 */

export const FILE_ROW_DENSITIES = ["compact", "comfortable"] as const
export type FileRowDensity = (typeof FILE_ROW_DENSITIES)[number]

/**
 * Fixed-size icon slot — `shrink-0` is the load-bearing class. Without it the
 * icon is squeezed by a long path instead of the label truncating, and the row
 * overflows its container. The two densities are the scale's two icon sizes:
 * 16px in a list row, 20px where a file stands on its own.
 */
export const FILE_ROW_ICON_CLASS: Record<FileRowDensity, string> = {
  compact: "size-[var(--cv-icon)] shrink-0",
  comfortable: "size-[var(--cv-icon-lg)] shrink-0",
}
