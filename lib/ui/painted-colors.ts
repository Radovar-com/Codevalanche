/**
 * Colours that cannot be design tokens because nothing reads our CSS where they
 * paint: the board export draws on a canvas, the preview inspector paints
 * inside the person's own page, and a colour input needs a literal hex value
 * when the live theme gives it none. The values are the reviewed ones these
 * surfaces already used. Everywhere else, use a semantic token.
 */
export const PAINTED_COLORS = Object.freeze({
  /** Board export (canvas): the paper, a frame's title, a sticky note and its ink. */
  boardPaper: "#f5f6f7",
  boardFrameTitle: "#343c48",
  boardNote: "#fff3b7",
  boardNoteInk: "#303444",
  /** Preview inspector pins: a note being worked on, and one that is done. */
  inspectorPinWorking: "#F59E0B",
  inspectorPinWorkingInk: "#1F1300",
  inspectorPinDone: "#16A34A",
  /** Preview inspector: the edge of a pick that is ready, and the note's ink. */
  inspectorReadyEdge: "#288985",
  inspectorNoteInk: "#F2F7F7",
  /** A colour the page reports in a form the inspector cannot read. */
  inspectorUnknownColor: "#000000",
  /** Page editor colour inputs, when the live theme has no plain hex value. */
  pageAccentFallback: "#167866",
  pageTextFallback: "#202020",
  pageBackgroundFallback: "#ffffff",
})
