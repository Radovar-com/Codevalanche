// Static Studio runs PDF.js only in a browser. Let webpack drop the Node
// factories before they turn import.meta.url into a path on the build PC.
module.exports = function browserPdf(source) {
  const declaration = 'const isNodeJS = typeof process === "object" && process + "" === "[object process]" && !process.versions.nw && !(process.versions.electron && process.type && process.type !== "browser");'
  if (source.split(declaration).length !== 2) throw new Error("Review PDF.js environment detection before shipping a new version")
  return source.replace(declaration, "const isNodeJS = false;")
}
