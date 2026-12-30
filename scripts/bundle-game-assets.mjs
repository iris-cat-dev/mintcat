import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const { manifestUrl, files } = JSON.parse(await readFile(join(root, 'src/apis/mintcat/gameAssets.json'), 'utf8'));
const { channel } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const target = join(root, 'src-tauri', 'target');
const output = join(target, 'game-assets');

async function fetchAsset(url, name) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000), redirect: 'error' });
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
  return response;
}

async function downloadRelease(releases, key, name, stage) {
  const item = releases.find(row => row.name === key && row.platform === 'windows' && row.channel === channel);
  const path = item?.downloadUrl ?? item?.url ?? item?.path;
  if (!item?.latestVersion?.trim() || !path || !/^[0-9a-f]{32}$/i.test(item.md5)) {
    throw new Error(`${name}: missing Windows ${channel} release, version, URL or MD5`);
  }
  const url = new URL(path, manifestUrl);
  if (url.origin !== new URL(manifestUrl).origin) throw new Error(`${name}: unexpected download origin`);
  const response = await fetchAsset(url, name);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash('md5').update(bytes).digest('hex');
  if (digest !== item.md5.toLowerCase() || (item.fileSize != null && bytes.length !== item.fileSize)) {
    throw new Error(`${name}: size or MD5 mismatch for ${item.latestVersion}`);
  }
  await writeFile(join(stage, name), bytes);
  console.log(`[game-assets] ${channel} ${name} ${item.latestVersion} (${bytes.length} bytes)`);
  return item.latestVersion;
}

async function bundleGameAssets() {
  const response = await fetchAsset(manifestUrl, 'update.json');
  const releases = await response.json();
  const manifest = { channel };
  await mkdir(target, { recursive: true });
  const stage = await mkdtemp(join(target, 'game-assets-'));
  try {
    for (const [key, name] of Object.entries(files)) {
      manifest[key] = await downloadRelease(releases, key, name, stage);
    }
    await writeFile(join(stage, 'assets_manifest.json'), JSON.stringify(manifest));
    await rm(output, { recursive: true, force: true });
    await rename(stage, output);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

try {
  await bundleGameAssets();
} catch (error) {
  console.error('[game-assets]', error.message);
  process.exitCode = 1;
}
