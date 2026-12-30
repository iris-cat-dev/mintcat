import { resolveResource } from '@tauri-apps/api/path';
import { exists, readTextFile, writeTextFile, remove, rename } from '@tauri-apps/plugin-fs';
import { t } from 'i18next';
import { checkUpdatesBatch, type ReleaseChannel, type UpdateCheckResult } from '@/apis/mintcat';
import { compareVersion } from '@/apis/mintcat/release';
import { files } from '@/apis/mintcat/gameAssets.json';
import { DownloadApi, DownloadError } from '@/apis/DownloadApi';
import { CacheApi } from '@/apis/CacheApi';
import { IntegrateApi } from '@/apis/IntegrateApi';
import { StorageAPI } from '@/storage';

const MANIFEST_FILENAME = 'assets_manifest.json';

function joinPath(cacheDir: string, name: string): string {
    const sep = cacheDir.includes('\\') ? '\\' : '/';
    const norm = cacheDir.replace(/[/\\]+$/, '');
    return `${norm}${sep}${name}`;
}

export interface EnsureInternalAssetsOptions {
    setMessage?: (msg: string, level?: 'info' | 'warning' | 'error') => Promise<void>;
    updateProgress?: (p: number) => void;
    checkCancelled?: () => boolean;
    /** 仅准备目标游戏的蓝图和启用的 UE4SSL。 */
    game?: InternalAssetGame;
    includeUe4ss?: boolean;
    receiverOnly?: boolean;
}

export interface InternalAssetPaths {
    ue4ssZipPath?: string;
    drgZipPath?: string;
    rcZipPath?: string;
}

export type InternalAssetGame = 'drg' | 'rc';

type AssetKey = keyof typeof files;
type AssetManifest = { channel: ReleaseChannel } & Partial<Record<AssetKey, string>>;
type Asset = { key: AssetKey; version: string; path?: string };
const pathKeys = { ue4ssl: 'ue4ssZipPath', drg: 'drgZipPath', rc: 'rcZipPath' } as const;
const PROGRESS_MESSAGE_INTERVAL_MS = 1000;

async function readManifest(dir: string): Promise<AssetManifest | null> {
    const path = joinPath(dir, MANIFEST_FILENAME);
    try {
        if (!await exists(path)) return null;
        const data = JSON.parse(await readTextFile(path));
        return { ...data, channel: data.channel ?? 'stable' };
    } catch {
        return null;
    }
}

/** 安装和首页的清单哈希必须使用同一份 ZIP。随包资源只读，不写入用户缓存清单。 */
async function localAssets({ game = 'drg', includeUe4ss = true, receiverOnly }: EnsureInternalAssetsOptions) {
    const keys: AssetKey[] = [];
    if (includeUe4ss) keys.push('ue4ssl');
    if (!receiverOnly) keys.push(game);

    const settings = await StorageAPI.getSettings();
    const [channel, cacheDir, bundleDir] = await Promise.all([
        settings.getReleaseChannel(), CacheApi.getCacheDir(), resolveResource('game-assets'),
    ]);
    const [cached, bundled] = await Promise.all([readManifest(cacheDir), readManifest(bundleDir)]);
    const cache: AssetManifest = cached?.channel === channel ? cached : { channel };
    const assets = await Promise.all(keys.map(async (key): Promise<Asset> => {
        const cachedVersion = cache[key];
        const bundledVersion = bundled?.[key];
        const sameChannel = bundled?.channel === channel;
        const cachePath = joinPath(cacheDir, files[key]);
        const bundlePath = joinPath(bundleDir, files[key]);
        const hasCache = typeof cachedVersion === 'string' && !!cachedVersion && cachedVersion !== '0';
        const hasBundle = typeof bundledVersion === 'string' && !!bundledVersion && bundledVersion !== '0';
        const preferCache = hasCache && (!hasBundle || !sameChannel || compareVersion(cachedVersion, bundledVersion) >= 0);

        if (preferCache && await IntegrateApi.validateZipFile(cachePath)) {
            return { key, version: cachedVersion, path: cachePath };
        }
        if (hasBundle && await IntegrateApi.validateZipFile(bundlePath)) {
            // 跨渠道时只能兜底，不能用随包版本阻止下载所选渠道的资源。
            return { key, version: sameChannel ? bundledVersion : '0', path: bundlePath };
        }
        if (hasCache && !preferCache && await IntegrateApi.validateZipFile(cachePath)) {
            return { key, version: cachedVersion, path: cachePath };
        }
        return { key, version: '0' };
    }));
    return { assets, cacheDir, cache };
}

function assetPaths(assets: Asset[]): InternalAssetPaths | null {
    const paths: InternalAssetPaths = {};
    for (const asset of assets) {
        if (!asset.path) return null;
        paths[pathKeys[asset.key]] = asset.path;
    }
    return paths;
}

function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let value = bytes;
    let idx = 0;
    while (value >= 1024 && idx < units.length - 1) {
        value /= 1024;
        idx += 1;
    }
    const precision = value >= 100 || idx === 0 ? 0 : value >= 10 ? 1 : 2;
    return `${value.toFixed(precision)} ${units[idx]}`;
}

function formatEta(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds <= 0) return '--:--';
    const total = Math.ceil(seconds);
    const mm = String(Math.floor(total / 60)).padStart(2, '0');
    const ss = String(total % 60).padStart(2, '0');
    return `${mm}:${ss}`;
}

export async function ensureInternalAssets(options: EnsureInternalAssetsOptions = {}): Promise<InternalAssetPaths> {
    const { setMessage = async () => {}, updateProgress = () => {}, checkCancelled = () => false } = options;
    const { assets, cacheDir, cache } = await localAssets(options);
    if (!assets.length) return {};
    const checkCancellation = () => {
        if (checkCancelled()) throw new Error(t('Task Cancelled'));
    };
    checkCancellation();
    await setMessage(t('status.checkingInternalAssetsForUpdates'));
    let results: UpdateCheckResult[];
    try {
        results = await checkUpdatesBatch(assets.map(({ key, version }) => ({
            appType: key, currentVersion: version, platform: 'windows', channel: cache.channel,
        })));
    } catch {
        checkCancellation();
        if (assets.some(asset => !asset.path)) throw new Error(t('error.checkInternalAssetsUpdates'));
        results = [];
    }

    const fallback: string[] = [];
    const downloads: { asset: Asset; url: string; version: string; md5: string }[] = [];
    for (const [index, asset] of assets.entries()) {
        const result = results[index];
        if (result?.latestVersion && !result.hasUpdate && asset.path && asset.version !== '0') continue;
        if (!result?.latestVersion || !result.md5 || !result.downloadUrl) {
            if (!asset.path) throw new Error(t('mod.missingVersionOrMd5', { name: files[asset.key] }));
            fallback.push(files[asset.key]);
            continue;
        }
        downloads.push({ asset, url: result.downloadUrl, version: result.latestVersion, md5: result.md5 });
    }

    const total = downloads.length;
    for (const [index, { asset, url, version, md5 }] of downloads.entries()) {
        checkCancellation();
        const current = index + 1;
        const name = files[asset.key];
        const destination = joinPath(cacheDir, name);
        const staged = `${destination}.${crypto.randomUUID()}.tmp`;
        await setMessage(t('download.preparingWithIndex', { current, total, name }));
        try {
            await downloadAndValidateZip(url, md5, name, staged, setMessage, (percent) => {
                updateProgress(Math.min(99, Math.floor((index * 100 + percent) / total)));
            }, current, total);
            checkCancellation();
            await rename(staged, destination);
        } catch (error) {
            try { await remove(staged); } catch { /* 下载未完成时没有临时文件 */ }
            checkCancellation();
            if (!asset.path || !(error instanceof DownloadError) || error.errorCode === 'cancelled') throw error;
            fallback.push(name);
            continue;
        }
        cache[asset.key] = version;
        await writeTextFile(joinPath(cacheDir, MANIFEST_FILENAME), JSON.stringify(cache));
        asset.path = destination;
        await setMessage(t('download.successWithName', { name }));
    }

    checkCancellation();
    const paths = assetPaths(assets);
    const missing = [];
    for (const { path, key } of assets) {
        if (!path || !await exists(path)) missing.push(files[key]);
    }
    if (!paths || missing.length) {
        throw new Error(t('internalAssets.missingAfterCheck', { files: missing.join(', ') }));
    }
    if (fallback.length) {
        await setMessage(t('internalAssets.usingLocal', { files: fallback.join(', ') }), 'warning');
    } else {
        await setMessage(t(total ? 'internalAssets.downloadCompleted' : 'internalAssets.upToDate'));
    }
    updateProgress(100);
    return paths;
}

async function downloadAndValidateZip(
    url: string,
    md5: string,
    fileName: string,
    staged: string,
    setMessage: (msg: string, level?: 'info' | 'warning' | 'error') => Promise<void>,
    onProgress: (percent: number) => void,
    current: number,
    total: number,
): Promise<void> {
    await setMessage(t('download.progressWithIndex', { name: fileName, current, total }));

    let lastReportedPercent = -1;
    let lastReportedAt = 0;
    await DownloadApi.downloadFile(
        url,
        staged,
        { checksum: md5, checksumType: 'md5' },
        (downloaded, totalBytes, speedBytesPerSec, etaSecs) => {
            const percent = totalBytes > 0
                ? Math.min(100, Math.floor((downloaded / totalBytes) * 100))
                : 0;
            onProgress(percent);

            const now = Date.now();
            const shouldReport =
                percent === 100 ||
                percent >= lastReportedPercent + 5 ||
                now - lastReportedAt >= PROGRESS_MESSAGE_INTERVAL_MS;
            if (!shouldReport) return;

            lastReportedPercent = percent;
            lastReportedAt = now;
            const speed = speedBytesPerSec > 0 ? `${formatBytes(speedBytesPerSec)}/s` : '--';
            const detail = totalBytes > 0
                ? t('Download detail with total', {
                    downloaded: formatBytes(downloaded),
                    total: formatBytes(totalBytes),
                    speed,
                    eta: formatEta(etaSecs),
                })
                : t('Download detail without total', {
                    downloaded: formatBytes(downloaded),
                    speed,
                });
            void setMessage(t('download.progressWithPercent', {
                name: fileName,
                current,
                total,
                percent,
                detail,
            }));
        },
    );
    onProgress(100);
    if (!await IntegrateApi.validateZipFile(staged)) {
        throw new DownloadError(`${t('Downloaded file is corrupted')}: ${fileName}`);
    }
}

/** 只读：不触发更新，也不修改缓存。 */
export async function getInternalAssetPaths(
    game: InternalAssetGame = 'drg',
    includeUe4ss = true,
    receiverOnly = false,
): Promise<InternalAssetPaths | null> {
    return assetPaths((await localAssets({ game, includeUe4ss, receiverOnly })).assets);
}
