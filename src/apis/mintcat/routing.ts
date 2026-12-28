import { StorageAPI } from '@/storage';
import { NetworkApi } from '@/apis/NetworkApi';
import { NetworkRequestError } from '@/services/network';
import {
    getMintcatApiOriginLanguageFallback,
    getMintcatOriginByPresetId,
    isMintcatApiOriginId,
    MintCatApiUrls,
    MINTCAT_API_ORIGINS,
    type MintcatApiOriginId,
    normalizeMintcatApiOrigin,
    setMintcatApiResolvedOrigin,
} from './urls';

export type MintcatServerMode = 'auto' | MintcatApiOriginId | 'custom';

export const NETWORK_SERVER_MODE_KEY = 'network.server_mode';
/** 自动模式下上次探测选中的最优 origin */
export const NETWORK_SERVER_AUTO_ORIGIN_KEY = 'network.auto_best_origin';

export interface ProbeResult {
    /** 用于展示：内置节点 id；单点探测时初始化为 unknown */
    key: MintcatApiOriginId | 'unknown';
    origin: string;
    ok: boolean;
    latencyMs?: number;
    error?: string;
}

/**
 * 使用 release check 做真实探测，避免只 ping 成功但业务接口已异常的节点被误判为可用。
 */
export async function probeOrigin(origin: string, timeoutMs = 4000): Promise<ProbeResult> {
    const normalized = normalizeMintcatApiOrigin(origin);
    const url = buildReleaseProbeUrl(normalized);
    const started = performance.now();
    try {
        const result = await NetworkApi.request<unknown>({
            url,
            method: 'GET',
            timeoutMs,
            maxTry: 1,
            proxyPolicy: 'direct',
            parseAs: 'json',
        });
        const response = result.response;
        const latencyMs = Math.round(performance.now() - started);
        if (!response.ok) {
            return { key: 'unknown', origin: normalized, ok: false, error: `HTTP ${response.status}` };
        }
        if (!isReleaseProbeResponse(result.data)) {
            return { key: 'unknown', origin: normalized, ok: false, error: 'Invalid release response' };
        }
        return { key: 'unknown', origin: normalized, ok: true, latencyMs };
    } catch (e) {
        return {
            key: 'unknown',
            origin: normalized,
            ok: false,
            error: e instanceof NetworkRequestError ? e.code : 'network',
        };
    }
}

function buildReleaseProbeUrl(origin: string): string {
    const params = new URLSearchParams({
        currentVersion: '0',
        appType: 'mintcat',
        platform: 'windows',
        channel: 'stable',
    });
    return `${MintCatApiUrls.releases.checkUpdate(origin)}?${params.toString()}`;
}

function isReleaseProbeResponse(value: unknown): value is { hasUpdate: boolean } {
    if (typeof value !== 'object' || value == null) {
        return false;
    }
    return typeof (value as { hasUpdate?: unknown }).hasUpdate === 'boolean';
}

/** 并行探测全部内置 API 节点 */
export async function probeAllOrigins(options?: { timeoutMs?: number }): Promise<ProbeResult[]> {
    const timeoutMs = options?.timeoutMs ?? 4000;

    const tasks: Promise<ProbeResult>[] = MINTCAT_API_ORIGINS.map(async (row) => {
        const r = await probeOrigin(row.origin, timeoutMs);
        return { ...r, key: row.id };
    });

    const settled = await Promise.allSettled(tasks);
    const out: ProbeResult[] = [];
    for (const s of settled) {
        if (s.status === 'fulfilled') {
            out.push(s.value);
        }
    }
    return out;
}

/** 在探测结果中选延迟最小的可达 origin；全部失败返回 null */
export function pickFastestReachableOrigin(results: ProbeResult[]): string | null {
    const ok = results.filter((r) => r.ok && r.latencyMs != null);
    if (ok.length === 0) {
        return null;
    }
    ok.sort((a, b) => (a.latencyMs ?? 0) - (b.latencyMs ?? 0));
    return ok[0].origin;
}

/** Startup and Settings must pick the same trusted relay as the API origin. */
export async function applyMintcatApiRouting(): Promise<void> {
    const settings = await StorageAPI.getSettings();
    const mode = (await settings.getValue(NETWORK_SERVER_MODE_KEY))?.trim();
    if (isMintcatApiOriginId(mode)) {
        await setMintcatApiResolvedOrigin(getMintcatOriginByPresetId(mode));
        return;
    }

    const cached = (await settings.getValue(NETWORK_SERVER_AUTO_ORIGIN_KEY))?.trim();
    const known = MINTCAT_API_ORIGINS.find(row => row.origin === cached);
    const origin = known && (await probeOrigin(known.origin, 1500)).ok
        ? known.origin : getMintcatApiOriginLanguageFallback();
    if (isMintcatApiOriginId((await settings.getValue(NETWORK_SERVER_MODE_KEY))?.trim())) return;
    await setMintcatApiResolvedOrigin(origin);
    void refreshAutoMintcatApiRoutingInBackground();
}

/** 自动模式下后台重新探测并更新缓存（供启动与设置页复用） */
export async function refreshAutoMintcatApiRoutingInBackground(): Promise<void> {
    try {
        const settings = await StorageAPI.getSettings();
        const isAuto = async () => ((await settings.getValue(NETWORK_SERVER_MODE_KEY))?.trim() || 'auto') === 'auto';
        if (!await isAuto()) {
            return;
        }
        const results = await probeAllOrigins();
        const best = pickFastestReachableOrigin(results);
        // A manual selection made while probes were running must take precedence.
        if (best && await isAuto()) {
            await setMintcatApiResolvedOrigin(best);
            await settings.setValue(NETWORK_SERVER_AUTO_ORIGIN_KEY, best);
        }
    } catch {
        console.warn('[mintcat routing] Background API re-probe failed');
    }
}
