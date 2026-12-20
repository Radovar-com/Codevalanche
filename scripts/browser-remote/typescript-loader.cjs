module.exports = function browserTypescriptLoader(source) {
  const ts = require(this.getOptions().typescriptPath);
  const result = ts.transpileModule(source, {
    fileName: this.resourcePath,
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true, isolatedModules: true, sourceMap: false },
  });
  for (const diagnostic of result.diagnostics ?? []) {
    if (diagnostic.category === ts.DiagnosticCategory.Error) this.emitError(new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')));
  }
  return result.outputText;
};
