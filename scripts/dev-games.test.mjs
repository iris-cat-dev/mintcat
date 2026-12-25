import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { provisionOnlineGames } from './dev-games.mjs';

const runtime = {
  schemaVersion: 2,
  trustRoot: 'root.json',
  verificationPolicy: 'policy.json',
  repositoryPath: 'repository',
  scopes: { 'game:drg': { sequence: 3, releaseId: 'dev-drg', channel: 'stable' } },
};

async function cachedRuntime(t, config) {
  const directory = await mkdtemp(join(tmpdir(), 'mintcat-dev-games-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const online = join(directory, 'online-v27');
  await mkdir(online);
  const path = join(online, 'runtime.json');
  const original = JSON.stringify(config);
  await writeFile(path, original);
  await provisionOnlineGames(process.cwd(), directory);
  return { original, updated: await readFile(path, 'utf8') };
}

test('upgrades generated configs missing online sources without changing game release pins', async (t) => {
  const { updated } = await cachedRuntime(t, runtime);
  const { sources, ...unchanged } = JSON.parse(updated);
  assert.deepEqual(unchanged, runtime);
  assert.deepEqual(Object.keys(sources).sort(), ['modcat', 'modio', 'nexusmods']);
  assert.equal(sources.modio.apiBase, 'https://g-2475.modapi.io/v1/');
});

test('migrates the old mod.io API in a generated config without replacing its other settings', async (t) => {
  const config = { ...runtime, sources: {
    modio: { apiBase: 'https://api.mod.io/v1/', downloadOrigins: ['https://binary.modcdn.io'] },
    modcat: { apiBase: 'https://custom.example/' },
  } };
  const { updated } = await cachedRuntime(t, config);
  assert.deepEqual(JSON.parse(updated), { ...config, sources: {
    ...config.sources,
    modio: { ...config.sources.modio, apiBase: 'https://g-2475.modapi.io/v1/' },
  } });
});

test('adds login and challenge origins only to the generated Nexus navigation policy', async t => {
  const nexusmods = {
    websiteBase: 'https://www.nexusmods.com/',
    navigationOrigins: ['https://www.nexusmods.com', 'https://nexusmods.com'],
    downloadOrigins: ['https://cf-files.nexusmods.com'],
  };
  const config = { ...runtime, sources: { nexusmods } };
  const { updated } = await cachedRuntime(t, config);
  const migrated = JSON.parse(updated).sources.nexusmods;
  assert.ok(migrated.navigationOrigins.includes('https://users.nexusmods.com'));
  assert.ok(migrated.navigationOrigins.includes('https://challenges.cloudflare.com'));
  assert.deepEqual(migrated.downloadOrigins, nexusmods.downloadOrigins);
  nexusmods.navigationOrigins.pop();
  const custom = await cachedRuntime(t, config);
  assert.equal(custom.updated, custom.original);
});

test('leaves a custom mod.io API address in a generated config unchanged', async (t) => {
  const config = { ...runtime, sources: { modio: { apiBase: 'https://custom.example/v1/' } } };
  const { updated } = await cachedRuntime(t, config);
  assert.deepEqual(JSON.parse(updated), config);
});

test('keeps generated configs with explicitly disabled online sources offline', async (t) => {
  const { original, updated } = await cachedRuntime(t, { ...runtime, sources: {} });
  assert.equal(updated, original);
});

test('requires all four reviewed PakSync inputs on Windows', async () => {
  await assert.rejects(provisionOnlineGames(process.cwd(), '.', {
    windows: true,
    env: { MINTCAT_PAKSYNC_DLL: 'main.dll', MINTCAT_PAKSYNC_SHA256: 'a'.repeat(64) },
  }), /MINTCAT_PAKSYNC_HELPER_SHA256/);
});

test('reuses a signed PakSync package only while both executable pins match', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mintcat-dev-paksync-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const online = join(directory, 'online-v28');
  const packagePath = join(online, 'game-drg');
  const targetRoot = 'ue4ss/mods/UE4SSL.PakSync';
  const payload = join(packagePath, 'payload', 'resources/paksync', targetRoot);
  await mkdir(payload, { recursive: true });
  await writeFile(join(online, 'runtime.json'), JSON.stringify(runtime));
  const files = [];
  const deploymentBindings = [];
  for (const [name, bytes] of [['main.dll', Buffer.from('dll')], ['paksync-room.exe', Buffer.from('helper')]]) {
    await writeFile(join(payload, name), bytes);
    const targetRelativePath = `${targetRoot}/${name}`;
    const path = `resources/paksync/${targetRelativePath}`;
    deploymentBindings.push({ packagePath: path, targetRelativePath });
    files.push({ path, executable: true, size: bytes.length,
      sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}` });
  }
  await writeFile(join(packagePath, 'module.json'), JSON.stringify({ files, contributes: {
    bundledResources: [{ resourceId: 'resource.drg.paksync', version: '1.2.0', deploymentBindings }],
  } }));
  const env = {
    MINTCAT_PAKSYNC_DLL: 'reviewed-main.dll',
    MINTCAT_PAKSYNC_SHA256: files[0].sha256.slice(7),
    MINTCAT_PAKSYNC_HELPER: 'reviewed-paksync-room.exe',
    MINTCAT_PAKSYNC_HELPER_SHA256: files[1].sha256.slice(7).toUpperCase(),
  };
  const provision = env => provisionOnlineGames(process.cwd(), directory, { windows: true, env });
  assert.equal(await provision(env), join(online, 'runtime.json'));
  await assert.rejects(provision({ ...env, MINTCAT_PAKSYNC_SHA256: '0'.repeat(64) }), /different PakSync main\.dll/);
  await assert.rejects(provision({ ...env, MINTCAT_PAKSYNC_HELPER_SHA256: '0'.repeat(64) }), /different PakSync paksync-room\.exe/);
  await writeFile(join(payload, 'paksync-room.exe'), 'changed');
  await assert.rejects(provision(env), /different PakSync paksync-room\.exe/);
});
