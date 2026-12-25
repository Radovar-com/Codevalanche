/** Opt-in FN verification harness. Never imported by product/general test commands.
 * Worktree-owned OS-temp substitutes must not inherit the checkout's Git repo.
 * Inject at final Git spawn only: product sterile env construction stays untouched.
 */
import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { getEnvironment } from '../../lib/config/environment.ts';
const repo = path.resolve(import.meta.dirname, '../..');
function spelling(p) { return p.startsWith('\\\\?\\UNC\\') ? '\\\\' + p.slice(8) : p.replace(/^\\\\\?\\/u, ''); }
function inside(root, value) { const r = path.relative(root, value); return r !== '' && r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r); }
function resolved(p, base = process.cwd()) { if (p instanceof URL)
    p = fileURLToPath(p); if (Buffer.isBuffer(p))
    p = p.toString(); return path.resolve(base, p || '.'); }
export function validateBoundary(candidate) { const boundary = spelling(fs.realpathSync.native(resolved(candidate))); const root = spelling(fs.realpathSync.native(repo)); const relative = path.relative(root, boundary); if (!inside(root, boundary) || !['.fn1-tools', '.fn1-tmp'].includes(relative.split(path.sep)[0]) || !fs.statSync(boundary).isDirectory() || fs.existsSync(path.join(boundary, '.git')))
    throw Error('FN1 sandbox boundary must be a physical owned temporary directory without its own Git marker'); return boundary; }
function physicalTarget(candidate) { try {
    return spelling(fs.realpathSync.native(candidate));
}
catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR')
        return null;
    const parent = path.dirname(candidate);
    if (parent === candidate)
        return null;
    const physical = physicalTarget(parent);
    return physical ? path.join(physical, path.basename(candidate)) : null;
} }
function gitTarget(args, base) { let target = base; const explicit = []; for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '-C') {
        if (i + 1 >= args.length)
            return null;
        target = resolved(String(args[++i]), target);
    }
    else if (a.startsWith('-C') && a.length > 2) {
        target = resolved(a.slice(2), target);
    }
    else if (a === '--git-dir' || a === '--work-tree') {
        if (i + 1 >= args.length)
            return null;
        explicit.push(resolved(String(args[++i]), target));
    }
    else if (a.startsWith('--git-dir=') || a.startsWith('--work-tree=')) {
        explicit.push(resolved(a.slice(a.indexOf('=') + 1), target));
    }
    else if (a === '-c' || a === '--config-env') {
        i++;
    }
    else if (!a.startsWith('-') || a === '--') {
        break;
    }
} return { target, explicit }; }
export function gitSandboxOptions(command, args, options, { boundary, baseCwd = process.cwd() }) { if (!['git', 'git.exe'].includes(path.basename(String(command).replaceAll('\\', '/')).toLowerCase()))
    return options; const cwd = resolved(options?.cwd, baseCwd); const scope = gitTarget(args ?? [], cwd); if (!scope)
    return options; const target = physicalTarget(scope.target); if (!target || !inside(boundary, target) || scope.explicit.some(p => { const actual = physicalTarget(p); return !actual || !inside(boundary, actual); }))
    return options; const sourceEnv=options?.env??getEnvironment();
    for(const key of Object.keys(sourceEnv)){
        if(!['GIT_DIR','GIT_WORK_TREE','GIT_COMMON_DIR'].includes(key.toUpperCase())||!sourceEnv[key])continue;
        const actual=physicalTarget(resolved(sourceEnv[key],scope.target));
        if(!actual||!inside(boundary,actual))return options;
    }
    const env={...sourceEnv}; const previous = Object.keys(env).find(k => k.toUpperCase() === 'GIT_CEILING_DIRECTORIES'); const ceilings = previous ? String(env[previous]).split(path.delimiter).filter(Boolean) : []; if (previous && previous !== 'GIT_CEILING_DIRECTORIES')
    delete env[previous]; if (!ceilings.some(v => resolved(v) === boundary))
    ceilings.push(boundary); env.GIT_CEILING_DIRECTORIES = ceilings.join(path.delimiter); return { ...options, env }; }
function installGitSandbox(boundary) { boundary = validateBoundary(boundary); const originals = new Map(); for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
    const original = cp[name];
    originals.set(name, original);
    const wrapped = function (command, ...rest) { const hasArgs = Array.isArray(rest[0]); const args = hasArgs ? rest[0] : []; const index = hasArgs ? 1 : 0; const supplied = rest[index]; const options = supplied && typeof supplied === 'object' ? supplied : undefined; const adjusted = gitSandboxOptions(command, args, options, { boundary }); if (adjusted !== options) {
        if (options)
            rest[index] = adjusted;
        else
            rest.splice(index, 0, adjusted);
    } return Reflect.apply(original, this, [command, ...rest]); };
    if (name === 'execFile') {
        Object.defineProperty(wrapped, promisify.custom, { value: (...args) => { let child; const promise = new Promise((resolve, reject) => { child = wrapped(...args, (error, stdout, stderr) => { if (error) {
                error.stdout = stdout;
                error.stderr = stderr;
                reject(error);
            }
            else
                resolve({ stdout, stderr }); }); }); promise.child = child; return promise; } });
    }
    cp[name] = wrapped;
} syncBuiltinESMExports(); return () => { for (const [name, original] of originals)
    cp[name] = original; syncBuiltinESMExports(); }; }
async function installBrowserSandbox(executablePath) { if (!path.isAbsolute(executablePath) || !fs.statSync(executablePath).isFile())
    throw Error('FN1 browser override must name an existing absolute executable'); const { chromium } = await import('@playwright/test'); const original = chromium.launch; chromium.launch = function (options = {}) { return Reflect.apply(original, this, [options.executablePath || options.channel ? options : { ...options, executablePath }]); }; return () => { chromium.launch = original; }; }
// Explicit --import/NODE_OPTIONS is the opt-in. Ordinary commands never load this module.
if (getEnvironment().FN1_TEST_ROOT)
    installGitSandbox(getEnvironment().FN1_TEST_ROOT);
if (getEnvironment().FN1_TEST_BROWSER_EXECUTABLE)
    await installBrowserSandbox(getEnvironment().FN1_TEST_BROWSER_EXECUTABLE);
