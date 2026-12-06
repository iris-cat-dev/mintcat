import assert from 'node:assert/strict';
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
  const online = join(directory, 'online-v10');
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

test('leaves a custom mod.io API address in a generated config unchanged', async (t) => {
  const config = { ...runtime, sources: { modio: { apiBase: 'https://custom.example/v1/' } } };
  const { updated } = await cachedRuntime(t, config);
  assert.deepEqual(JSON.parse(updated), config);
});

test('keeps generated configs with explicitly disabled online sources offline', async (t) => {
  const { original, updated } = await cachedRuntime(t, { ...runtime, sources: {} });
  assert.equal(updated, original);
});
