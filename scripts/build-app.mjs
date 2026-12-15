#!/usr/bin/env node
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { outputLocation, packageRelease } from './package-release.mjs';
import { provisionOnlineGames } from './dev-games.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const usage = `Build a local MintCat desktop package or a headless Windows x64 ZIP.

Usage:
  pnpm package [--game-config <runtime.json>] [--output <fresh-directory>]
  npm run package:headless -- [--game-config <runtime.json>] [--output <fresh-directory>]

  --game-config Reuse verified packages, trust and source settings from a
                schemaVersion=2 runtime configuration.
                Windows defaults to locally signed DRG and Rogue Core.
                macOS defaults to a fresh app with no games.
  --output      Fresh build directory; existing outputs are never replaced.
                Default: target/app-builds/<timestamp>-<pid>
  --help        Show this help without building or accessing signing material.

Desktop builds compile the UI and bundle a Windows NSIS installer or an ad-hoc
signed macOS .app. Headless builds skip the UI and desktop and produce assembled.zip.
Windows reuses the local signed game repository or provisions it from pinned patch
archives. These builds do not change versions, publish artifacts or launch the app.
`;
function capture(binary, args) {
  return execFileSync(binary, args, { cwd: root, encoding: 'utf8' }).trim();
}
function run(binary, args) { execFileSync(binary, args, { cwd: root, stdio: 'inherit' }); }
function readJson(path) { return JSON.parse(readFileSync(path, 'utf8')); }
function writeJson(path, value) { writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' }); }
function digest(path) {
  const file = openSync(path, 'r');
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(8192);
    let count;
    while ((count = readSync(file, buffer, 0, buffer.length, null)) !== 0) hash.update(buffer.subarray(0, count));
    return `sha256:${hash.digest('hex')}`;
  } finally {
    closeSync(file);
  }
}

export function gameInputs(configPath, target) {
  if (!configPath) return { sources: {}, scopes: {}, modules: [], packages: [] };
  const config = realpathSync(resolve(configPath));
  const base = dirname(config);
  const runtime = readJson(config);
  if (runtime.schemaVersion !== 2) throw new Error('game-config requires runtime schemaVersion=2; migrate historical platform configurations before app assembly');
  const scopes = runtime.scopes ?? {};
  if (!scopes || typeof scopes !== 'object' || Array.isArray(scopes) || Object.keys(scopes).some(scope => !scope.startsWith('game:'))) throw new Error('game-config scopes must contain only explicit game scopes');
  const inputs = { sources: runtime.sources ?? {}, scopes, modules: [], packages: [], ...(runtime.cloud ? { cloud: runtime.cloud } : {}) };
  if (!Object.keys(scopes).length) return inputs;
  for (const field of ['trustRoot', 'verificationPolicy', 'repositoryPath']) if (typeof runtime[field] !== 'string' || !runtime[field].trim()) throw new Error(`Configured games require ${field}`);
  const trustRoot = resolve(base, runtime.trustRoot);
  const policyPath = resolve(base, runtime.verificationPolicy);
  readJson(trustRoot);
  const policy = readJson(policyPath);
  if (policy.target !== target) throw new Error(`Configured game target ${policy.target} differs from app target ${target}`);
  const repository = resolve(base, runtime.repositoryPath);
  const bundlePath = join(repository, 'current.json');
  const bundle = readJson(bundlePath);
  const packages = new Set();
  const modules = new Set();
  for (const record of Object.values(bundle.targets)) {
    if (!record.signed.release.scopeId.startsWith('game:')) throw new Error('App game repository must not contain a platform release');
    for (const [pin, pkg] of Object.entries(record.signed.packages)) {
      if (!/^sha256:[a-f0-9]{64}$/.test(pin)) throw new Error('Configured game contains an invalid package digest');
      const packagePath = join(repository, 'artifacts/sha256', pin.slice(7));
      readJson(join(packagePath, 'module.json'));
      readJson(join(packagePath, 'signature.json'));
      packages.add(packagePath); modules.add(pkg.manifest.id);
    }
  }
  return { ...inputs, root: trustRoot, policy: policyPath, bundle: bundlePath, packages: [...packages].sort(), modules: [...modules].sort() };
}

async function buildApp() {
  const { values } = parseArgs({ options: { cli: { type: 'boolean' }, 'game-config': { type: 'string' }, output: { type: 'string' }, help: { type: 'boolean', default: false } } });
  if (values.help) { console.log(usage); return; }
  const cli = values.cli ?? false;
  const variant = cli ? 'cli' : 'standard';
  const windows = process.platform === 'win32';
  if (cli && !windows) throw new Error('Local headless builds require Windows x64. Use the native CLI release assembler for other targets.');
  if (!windows && process.platform !== 'darwin') throw new Error('Local package builds require Windows x64 or macOS. Use the native release assembler on Linux.');
  const { targetTriple: target } = JSON.parse(capture(process.execPath, [join(root, 'scripts/runtime-target.mjs'), '--json']));
  const defaultWindowsGames = windows && values['game-config'] === undefined;
  const stamp = `${new Date().toISOString().replaceAll(':', '-')}-${process.pid}`;
  const output = outputLocation(resolve(values.output ?? join(root, 'target/app-builds', stamp)));
  if (existsSync(output)) throw new Error(`Output already exists: ${output}. Choose a fresh directory.`);
  // Refresh the gitignored local lockfile without upgrading already compatible dependencies.
  run('cargo', ['update', '--workspace']);
  const config = defaultWindowsGames
    ? await provisionOnlineGames(root, join(root, 'dev-games.local'))
    : values['game-config'];
  const games = gameInputs(config, target);
  if (defaultWindowsGames) {
    const targets = Object.values(readJson(games.bundle).targets);
    for (const [scopeId, moduleId] of [['game:drg', 'mintcat.game.drg'], ['game:rogue-core', 'mintcat.game.rogue-core']]) {
      const pin = games.scopes[scopeId];
      if (!pin) throw new Error(`${config} must pin ${scopeId} for the default Windows package.`);
      const game = targets.find(({ signed: { release } }) => release.scopeId === scopeId
        && release.releaseId === pin.releaseId && release.sequence === pin.sequence && release.channel === pin.channel);
      const includesUe4ss = Object.values(game?.signed.packages ?? {}).some(({ manifest }) =>
        manifest.id === moduleId
        && manifest.contributes?.bundledResources?.some(resource => resource.resourceId === 'resource.ue4ss'));
      if (!includesUe4ss) throw new Error(`${config} must pin ${scopeId} with bundled UE4SS for the default Windows package.`);
    }
  }
  if (config) {
    const configRoot = dirname(realpathSync(resolve(config)));
    if (relative(configRoot, output).split(/[\\/]/)[0] !== '..') throw new Error('Build output must be outside the configured game repository resources');
  }
  console.log(`Target: ${target}; configured games: ${Object.keys(games.scopes).join(', ') || '(none)'}; output: ${output}`);
  const cargoArgs = ['build', '--locked', '--release', '--target', target,
    '-p', 'mintcat-cli', '-p', 'mintcat-daemon', '-p', 'mintcat-module'];
  const binaryNames = ['mintcat', 'mintcatd', 'mintcat-module'];
  if (!cli) {
    if (windows) run('cmd.exe', ['/d', '/s', '/c', 'pnpm build:ui']);
    else run('pnpm', ['build:ui']);
    cargoArgs.push('-p', 'mintcat-desktop-vnext', '--features', 'mintcat-desktop-vnext/custom-protocol');
    binaryNames.push('mintcat-desktop-vnext');
  }
  run('cargo', cargoArgs);
  const metadata = JSON.parse(capture('cargo', ['metadata', '--locked', '--no-deps', '--format-version', '1']));
  const binariesDirectory = join(metadata.target_directory, target, 'release');
  const binaries = Object.fromEntries(binaryNames.map(name => {
    const path = join(binariesDirectory, windows ? `${name}.exe` : name);
    return [name, { path, sha256: digest(path) }];
  }));
  mkdirSync(dirname(output), { recursive: true }); mkdirSync(output);
  const releaseInput = join(output, 'release-input.json');
  writeJson(releaseInput, { schemaVersion: 2, target, variant, ...games, binaries, output: join(output, 'stage') });
  const verifier = binaries['mintcat-module'].path;
  run(verifier, ['stage', '--manifest', releaseInput]);
  const manifestPath = join(output, 'assembly.json');
  writeJson(manifestPath, { schemaVersion: 1, target, variant, mode: 'development', stage: 'stage', stageManifestSha256: digest(join(output, 'stage/release-manifest.json')), output: 'assembled' });
  process.env.MINTCAT_MODULE_BIN = verifier;
  packageRelease(variant, ['--manifest', manifestPath], cli ? [] : [windows ? 'nsis' : 'app']);
  if (cli || windows) return;
  const application = join(output, 'assembled/bundles/macos/MintCat.app');
  run('codesign', ['--verify', '--deep', '--strict', application]);
  run(join(application, 'Contents/MacOS/mintcat-desktop-vnext'), ['--verify-embedded-ui']);
  console.log(`\nComplete local application: ${application}`);
  console.log('Ad-hoc signed, not notarized. Native GUI launch is a separate acceptance check.');
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { await buildApp(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
