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
  /** Preview inspector: the edge of a pick that is ready. */
  inspectorReadyEdge: "#288985",
  /** The note's colour inputs: a colour the page reports in a form they cannot read. */
  annotationUnknownColor: "#000000",
  /** Page editor colour inputs, when the live theme has no plain hex value. */
  pageAccentFallback: "#167866",
  pageTextFallback: "#202020",
  pageBackgroundFallback: "#ffffff",
  /** New project window: the small drawn example of each kind of project. It is a picture, the same in every theme. */
  newProject: Object.freeze({
    code: "#7fd1ae", video: "#ff8f78", game: "#a98cff", document: "#7fb2ff", empty: "#b8aea4",
    dark: "#0b0a0c", light: "#ffffff",
    sky: "#f6d3b0", sun: "#ee6f45", far: "#dd9c83", middle: "#96596a", near: "#4a3553", trees: "#241c33", siteInk: "#2a1c2e",
    appPaper: "#f3f5f2", appInk: "#17231e", appSide: "#1f4d3f", appOn: "#2f6a57", appSideInk: "#cfe6dc", appMuted: "#56665e", appLine: "#dde3dd", appBar: "#2f7a62", appTop: "#e8743b", appNew: "#b84d18",
    terminal: "#101419", terminalInk: "#cdd5df", terminalOk: "#7fe0a8", terminalDim: "#6d7888", terminalTrack: "#232a33",
    film: "#0c0b0d", filmLine: "#161417",
    paper: "#fffdf8", paperInk: "#20232b", paperBody: "#4b505c", paperAccent: "#3566d6", paperLine: "#d9d5cb", paperEdge: "#a9afbd", paperFaint: "#b9bdc8",
    planDesk: "#c9d9f7", reportDesk: "#f3d2bf", guideDesk: "#d5e6cf", reportInk: "#c9512a", guideInk: "#3f7a3a",
  }),
})
