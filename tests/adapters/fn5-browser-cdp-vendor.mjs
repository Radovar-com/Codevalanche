// Development-only: run it after every Playwright upgrade; it rewrites the browser utility and data
// under desktop/native/rust/browser-cdp/vendor from the installed package.
import fs from 'node:fs/promises';
import vm from 'node:vm';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
const root=new URL('../../',import.meta.url);
const packageRoot=new URL('node_modules/playwright-core/',root);
const pkg=JSON.parse(await fs.readFile(new URL('package.json',packageRoot),'utf8'));
assert.equal(pkg.license,'Apache-2.0');
const bundle=await fs.readFile(new URL('lib/coreBundle.js',packageRoot),'utf8');
const marker='// packages/playwright-core/src/generated/injectedScriptSource.ts';
const section=bundle.slice(bundle.indexOf(marker),bundle.indexOf('// packages/playwright-core/',bundle.indexOf(marker)+marker.length));
const assignment=section.split('\n').find(line=>/^\s*source\d* = '/.test(line));assert.ok(assignment);
const literal=assignment.trim().replace(/^source\d* = /,'').replace(/;$/,'');
// Evaluate one package-owned quoted string literal, never the server bundle.
const source=vm.runInNewContext(literal,Object.create(null),{timeout:1000});assert.equal(typeof source,'string');assert.ok(source.includes('InjectedScript') && source.includes('module.exports'));
const destination=new URL('desktop/native/rust/browser-cdp/vendor/playwright-injected/',root);
await fs.mkdir(destination,{recursive:true});await fs.writeFile(new URL('injected-script.js',destination),source,'utf8');
for(const file of ['LICENSE','NOTICE'])await fs.copyFile(new URL(file,packageRoot),new URL(file,destination));
const digest=crypto.createHash('sha256').update(source).digest('hex');
await fs.writeFile(new URL('UPSTREAM.md',destination),`# Browser selector utility\n\nSource: playwright-core ${pkg.version}, generated injectedScriptSource from the locked installed package.\nLicense: ${pkg.license}; LICENSE and NOTICE are included unchanged.\n\nOnly the generated browser utility is included. No server bundle, SDK, Node driver, host callback or runtime package loading is used. The Rust CDP owner installs the utility in its isolated JavaScript world with no custom selector engines, and calls its parser/query methods.\n\nUnmodified injected-script.js SHA-256: ${digest}\n\nReproduce: node tests/adapters/fn5-browser-cdp-vendor.mjs.\n`);
console.log(`Extracted browser utility only: ${source.length} chars, sha256 ${digest}, ${pkg.license}.`);


// A static keyboard description table, not server/driver code. The browser
// utility and Rust input producer share these exact pinned key descriptions.
const keyboardStart=bundle.indexOf('    USKeyboardLayout = {');
const keyboardEnd=bundle.indexOf('\n    };',keyboardStart);
assert.ok(keyboardStart>0&&keyboardEnd>keyboardStart);
const keyboardLiteral=bundle.slice(keyboardStart+'    USKeyboardLayout = '.length,keyboardEnd+6).trim();
const definitions=vm.runInNewContext('('+keyboardLiteral+')',{keypadLocation:3},{timeout:1000});
const aliases=new Map([['ShiftLeft',['Shift']],['ControlLeft',['Control']],['AltLeft',['Alt']],['MetaLeft',['Meta']],['Enter',['\n','\r']]]);
const layout=new Map();
for(const [code,definition]of Object.entries(definitions)){
 const desc={key:definition.key,keyCode:definition.keyCode||0,keyCodeWithoutLocation:definition.keyCodeWithoutLocation||definition.keyCode||0,code,text:definition.text||'',location:definition.location||0};if(definition.key.length===1)desc.text=definition.key;
 let shifted;if(definition.shiftKey){shifted={...desc,key:definition.shiftKey,text:definition.shiftKey};if(definition.shiftKeyCode)shifted.keyCode=shifted.keyCodeWithoutLocation=definition.shiftKeyCode;}
 layout.set(code,desc);for(const alias of aliases.get(code)||[])layout.set(alias,desc);if(definition.location)continue;if(desc.key.length===1)layout.set(desc.key,desc);if(shifted)layout.set(shifted.key,shifted);
}
await fs.writeFile(new URL('keyboard-layout.json',destination),JSON.stringify(Object.fromEntries(layout),null,2)+'\n');
console.log(`Extracted ${layout.size} static keyboard descriptions; no server runtime included.`);
const commandsStart=bundle.indexOf('    macEditingCommands = {');
const commandsEnd=bundle.indexOf('\n    };',commandsStart);assert.ok(commandsStart>0&&commandsEnd>commandsStart);
const commandLiteral=bundle.slice(commandsStart+'    macEditingCommands = '.length,commandsEnd+6).trim();
const commands=vm.runInNewContext('('+commandLiteral+')',Object.create(null),{timeout:1000});
await fs.writeFile(new URL('mac-editing-commands.json',destination),JSON.stringify(commands,null,2)+'\n');
await fs.appendFile(new URL('UPSTREAM.md',destination),'\nStatic keyboard-layout.json and mac-editing-commands.json are data-only extractions from the same pinned package. Keyboard layout applies the source alias/character description expansion; no server classes or modules are shipped.\n');
console.log(`Extracted ${Object.keys(commands).length} static editor command descriptions.`);
const disabledStart=bundle.indexOf('    disabledFeatures = [',bundle.indexOf('// packages/playwright-core/src/server/chromium/chromiumSwitches.ts'));
const disabledEnd=bundle.indexOf('].filter(Boolean);',disabledStart);assert.ok(disabledStart>0&&disabledEnd>disabledStart);
const disabled=vm.runInNewContext(bundle.slice(disabledStart+'    disabledFeatures = '.length,disabledEnd+1),Object.create(null),{timeout:1000});
const enabledStart=bundle.indexOf('    enabledFeatures = () => [',disabledEnd);
const enabledEnd=bundle.indexOf('].filter(Boolean);',enabledStart);assert.ok(enabledStart>0&&enabledEnd>enabledStart);
const enabledFeatures=vm.runInNewContext('('+bundle.slice(enabledStart+'    enabledFeatures = '.length,enabledEnd+17)+')',{process:{env:{}}},{timeout:1000});
const switchesStart=bundle.indexOf('    chromiumSwitches = (options) => [',disabledEnd);
const switchesEnd=bundle.indexOf('].filter(Boolean);',switchesStart);
const switchesCode=bundle.slice(switchesStart+'    chromiumSwitches = '.length,switchesEnd+17).replace(/;$/,'');
const switches=vm.runInNewContext('('+switchesCode+')',{disabledFeatures:disabled,enabledFeatures,process:{env:{}}},{timeout:1000})();assert.ok(!switches.includes('--enable-automation'));
const timeoutExpression=bundle.match(/^\s*DEFAULT_PLAYWRIGHT_LAUNCH_TIMEOUT = ([^;]+);$/m)?.[1];assert.ok(timeoutExpression);
const launchTimeoutMs=vm.runInNewContext(timeoutExpression,Object.create(null),{timeout:1000});assert.equal(typeof launchTimeoutMs,'number');
const launch={packageVersion:pkg.version,launchTimeoutMs,common:switches,disabledFeatures:disabled,innerCommon:['--enable-unsafe-swiftshader','--no-sandbox'],headless:['--headless','--hide-scrollbars','--mute-audio','--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4'],sourceTransport:'--remote-debugging-pipe',sourceStartup:'--no-startup-window'};
await fs.writeFile(new URL('launch-defaults.json',destination),JSON.stringify(launch,null,2)+'\n');
const fontsStart=bundle.indexOf('    platformToFontFamilies = {');const fontsEnd=bundle.indexOf('\n    };',fontsStart);assert.ok(fontsStart>0&&fontsEnd>fontsStart);
const fonts=vm.runInNewContext('('+bundle.slice(fontsStart+'    platformToFontFamilies = '.length,fontsEnd+6).trim()+')',Object.create(null),{timeout:1000});
await fs.writeFile(new URL('font-families.json',destination),JSON.stringify(fonts,null,2)+'\n');
await fs.appendFile(new URL('UPSTREAM.md',destination),'\nlaunch-defaults.json copies chromiumSwitches/disabledFeatures and the no-proxy/default-sandbox _innerDefaultArgs data. No enable-automation flag is present in this pinned version. The Rust owner substitutes loopback CDP port transport for the source pipe. font-families.json preserves the same per-platform and per-script browser defaults.\n');
await fs.appendFile(new URL('UPSTREAM.md',destination),'\nlaunchTimeoutMs is the pinned DEFAULT_PLAYWRIGHT_LAUNCH_TIMEOUT scalar from coreBundle.js. Browser startup keeps cancellation active while awaiting its owned DevTools endpoint.\n');
console.log(`Extracted ${switches.length} browser switches, ${disabled.length} disabled features and font defaults.`);
const prepareStart=bundle.indexOf('function inPagePrepareForScreenshots(');
const prepareEnd=bundle.indexOf('\nfunction trimClipToSize(',prepareStart);
assert.ok(prepareStart>0&&prepareEnd>prepareStart);
const prepare=bundle.slice(prepareStart,prepareEnd)+'\n';
await fs.writeFile(new URL('screenshot-prepare.js',destination),prepare,'utf8');
await fs.appendFile(new URL('UPSTREAM.md',destination),'\nscreenshot-prepare.js is the unmodified browser-only inPagePrepareForScreenshots function from the same Apache-2.0 package. The native caller fixes screenshotStyle=undefined, hideCaret=true, disableAnimations=false, syncAnimations=false, matching default Chromium page screenshots. It restores the per-frame cleanup in finally.\n');
