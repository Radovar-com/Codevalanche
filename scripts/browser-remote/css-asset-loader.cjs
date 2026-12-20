const { createHash } = require('node:crypto');
const path = require('node:path');
module.exports = function browserCssAssetLoader(source) {
  const options = this.getOptions();
  if (path.resolve(this.resourcePath) === path.resolve(options.canonicalCssPath)) {
    if (!options.canonicalCssCompiled) throw new Error('browser_canonical_css_compilation_required');
    return 'export {};';
  }
  if (this.resourcePath.endsWith('.module.css') || /@import\b/.test(source)) throw new Error('browser_css_module_or_import_unsupported');
  for (const match of source.matchAll(/url\(\s*['"]?([^)'"\s]+)/g)) if (!match[1].startsWith('data:') && !match[1].startsWith('blob:')) throw new Error('browser_css_relative_asset_unsupported');
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  this.emitFile(`assets/style.${hash}.css`, source);
  return 'export {};';
};
