import { invoke } from '@tauri-apps/api/core';
import i18n from '@/locales/i18n';
import { StorageAPI } from '@/storage';
import gameAssets from './gameAssets.json';
import type { UpdateCheckManifestItem, UpdateManifest } from './types';

const SERVER_MODE_KEY = 'network.server_mode';
const AUTO_ORIGIN_KEY = 'network.auto_best_origin';

export const MINTCAT_RELEASE_ORIGINS = [
    { id: 'mainland', manifestUrl: gameAssets.manifestUrl, labelKey: 'China Mainland Node Hangzhou' },
    { id: 'global', manifestUrl: gameAssets.manifestUrlSg, labelKey: 'International Node Singapore' },
] as const;

type ReleaseOrigin = (typeof MINTCAT_RELEASE_ORIGINS)[number];
export type MintcatServerMode = 'auto' | ReleaseOrigin['id'];

export interface ProbeResult {
    origin: ReleaseOrigin;
    latencyMs?: number;
    error?: string;
}

interface ReleaseRoute {
    mode: MintcatServerMode;
    origin: ReleaseOrigin;
    probing?: Promise<UpdateCheckManifestItem[] | undefined>;
    manifest?: Promise<UpdateManifest>;
    redirect?: (next: Promise<UpdateManifest>) => void;
}

function languageFallback(): ReleaseOrigin {
    return MINTCAT_RELEASE_ORIGINS[i18n.language?.startsWith('zh') ? 0 : 1];
}

let current: ReleaseRoute = { mode: 'auto', origin: languageFallback() };

export function getReleaseServerMode(): MintcatServerMode {
    return current.mode;
}

/** 探测与实际更新共用 Rust 的直连策略、系统/手动代理和重试预算。 */
async function requestManifest(origin: ReleaseOrigin, timeoutMs?: number): Promise<UpdateCheckManifestItem[]> {
    const rows = await invoke<UpdateCheckManifestItem[]>('fetch_update_manifest', { url: origin.manifestUrl, timeoutMs });
    if (!Array.isArray(rows) || !rows.length || !rows.every(row =>
        typeof row?.latestVersion === 'string' && row.latestVersion.trim() &&
        (typeof row.name === 'string' || typeof row.type === 'string')
    )) {
        throw new Error('Invalid update manifest');
    }
    return rows;
}

async function probe(origin: ReleaseOrigin): Promise<ProbeResult & { manifest?: UpdateCheckManifestItem[] }> {
    const started = performance.now();
    try {
        const manifest = await requestManifest(origin, 4000);
        return { origin, manifest, latencyMs: Math.round(performance.now() - started) };
    } catch (error) {
        const { code, status } = (error ?? {}) as { code?: string; status?: number };
        const message = typeof status === 'number' ? `HTTP ${status}` : 'Unreachable';
        return { origin, error: code === 'timeout' ? 'Timeout' : message };
    }
}

/** 手动测试只报告连通性，不改变正在使用的节点或清单。 */
export async function probeAllUpdateManifests(): Promise<ProbeResult[]> {
    const results = await Promise.all(MINTCAT_RELEASE_ORIGINS.map(probe));
    return results.map(({ origin, latencyMs, error }) => ({ origin, latencyMs, error }));
}

async function selectAutomatically(route: ReleaseRoute): Promise<UpdateCheckManifestItem[] | undefined> {
    const settings = await StorageAPI.getSettings();
    const cached = (await settings.getValue(AUTO_ORIGIN_KEY))?.trim();
    const preferred = MINTCAT_RELEASE_ORIGINS.find(node => node.manifestUrl === cached) ?? route.origin;
    if (route !== current) return;
    const results = await Promise.all(MINTCAT_RELEASE_ORIGINS.map(probe));
    if (route !== current) return;

    // 只信任内置清单，缓存只在延迟相同且本次探测成功时优先。全失败时保留语言默认节点。
    const best = results.filter(result => result.manifest).sort((a, b) =>
        a.latencyMs - b.latencyMs || Number(b.origin === preferred) - Number(a.origin === preferred)
    )[0];
    if (!best) return;
    route.origin = best.origin;
    if (cached !== best.origin.manifestUrl) {
        await settings.setValue(AUTO_ORIGIN_KEY, best.origin.manifestUrl).catch(() => {
            console.warn('[mintcat routing] Unable to cache the selected resource server');
        });
    }
    return best.manifest;
}

function activate(mode: MintcatServerMode): void {
    // 每次切换都创建独立缓存，切回同一个 URL 也不能接收上一次请求的结果。
    const origin = MINTCAT_RELEASE_ORIGINS.find(node => node.id === mode) ?? languageFallback();
    const previous = current;
    current = { mode, origin };
    if (mode === 'auto') {
        current.probing = selectAutomatically(current).catch(() => {
            console.warn('[mintcat routing] Automatic resource selection failed');
            return undefined;
        });
    }
    // 请求尚未完成时，让所有等待者直接跟随新线路，不必等旧节点超时。
    previous.redirect?.(getUpdateManifest());
}

export async function initializeReleaseRouting(): Promise<void> {
    const settings = await StorageAPI.getSettings();
    const saved = (await settings.getValue(SERVER_MODE_KEY))?.trim();
    const mode = saved === 'zh' || saved === 'mainland' ? 'mainland' : saved === 'global' ? 'global' : 'auto';
    if (saved && saved !== mode) await settings.setValue(SERVER_MODE_KEY, mode);
    activate(mode);
}

export async function setReleaseServerMode(mode: MintcatServerMode): Promise<void> {
    const settings = await StorageAPI.getSettings();
    await settings.setValue(SERVER_MODE_KEY, mode);
    activate(mode);
}

async function loadManifest(route: ReleaseRoute, resolve: (manifest: UpdateManifest) => void): Promise<void> {
    const probed = await route.probing;
    if (route !== current) return;
    const items = probed ?? await requestManifest(route.origin);
    if (route === current) resolve({ items, manifestUrl: route.origin.manifestUrl });
}

/** 同一路线共享一次请求；失败后允许下次按需拉取。清单与相对路径基址始终成对返回。 */
export function getUpdateManifest(): Promise<UpdateManifest> {
    const route = current;
    // ES2020 WebView 没有 Promise.withResolvers，保存当前请求的 resolve 供 activate 切换。
    return route.manifest ??= new Promise<UpdateManifest>((resolve, reject) => {
        route.redirect = resolve;
        loadManifest(route, resolve).catch(reject);
    }).catch(() => {
        route.manifest = undefined;
        throw new Error('error.release_check_network');
    }).finally(() => {
        route.redirect = undefined;
    });
}
