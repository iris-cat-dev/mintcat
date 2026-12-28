/**
 * MintCat 后端 API 的源站、代理与服务路由约定（单处维护）。
 * 解析后的线路由设置页 / AppInitializer 写入 resolvedOrigin；未初始化前回退到语言启发式。
 */
import { invoke } from '@tauri-apps/api/core';
import i18n from '@/locales/i18n';

/** 内置 API 节点（顺序即设置页展示顺序） */
export const MINTCAT_API_ORIGINS = [
    {
        id: 'zh',
        origin: 'https://api.v1st.net',
        labelKey: 'China Mainland Node',
    },
    {
        id: 'global',
        origin: 'https://api.mintcat.work',
        labelKey: 'International Node',
    },
] as const;

export type MintcatApiOriginId = (typeof MINTCAT_API_ORIGINS)[number]['id'];

let resolvedOrigin: string | null = null;

export async function setMintcatApiResolvedOrigin(origin: string): Promise<void> {
    const normalized = normalizeMintcatApiOrigin(origin);
    await invoke('set_network_route', { origin: normalized });
    resolvedOrigin = normalized;
}

export function getMintcatApiResolvedOrigin(): string | null {
    return resolvedOrigin;
}

/** 与历史行为一致：中文界面优先 v1st，否则 mintcat.work */
export function getMintcatApiOriginLanguageFallback(): string {
    return i18n.language?.startsWith('zh')
        ? getMintcatOriginByPresetId('zh')
        : getMintcatOriginByPresetId('global');
}

export function getMintcatApiOrigin(): string {
    if (resolvedOrigin) {
        return resolvedOrigin;
    }
    return getMintcatApiOriginLanguageFallback();
}

export function normalizeMintcatApiOrigin(url: string): string {
    return url.trim().replace(/\/+$/, '');
}

export function isMintcatApiOriginId(value: string): value is MintcatApiOriginId {
    return MINTCAT_API_ORIGINS.some((origin) => origin.id === value);
}

export function getMintcatOriginLabelKey(id: MintcatApiOriginId): string {
    return MINTCAT_API_ORIGINS.find((origin) => origin.id === id)?.labelKey ?? id;
}

/** 将 origin 与以 `/` 开头的 path（可含 query）拼接为完整 URL。 */
export function mintcatApiUrl(origin: string, pathnameAndQuery: string): string {
    const o = normalizeMintcatApiOrigin(origin);
    const p = pathnameAndQuery.startsWith('/') ? pathnameAndQuery : `/${pathnameAndQuery}`;
    return `${o}${p}`;
}

/**
 * MintCat 服务端 path 定义，按服务域分组，避免调用端只看到一个扁平常量表。
 */
export const MintCatApiPaths = {
    health: {
        ping: '/ping',
    },
    auth: {
        validateAccessToken: '/v1/validate-access-token',
    },
    cloudBackup: {
        list: '/v1/backups',
        byId: (backupId: string) => `/v1/backups/${encodeURIComponent(backupId)}`,
        download: (backupId: string) => `/v1/backups/${encodeURIComponent(backupId)}/download`,
    },
    releases: {
        checkUpdate: '/releases/check-update',
    },
} as const;

/**
 * MintCat 服务端 URL builder，按服务域输出可直接请求的完整 URL。
 * 这样调用端读起来更像“调用某个服务接口”，而不是“自己拼 path”。
 */
export const MintCatApiUrls = {
    health: {
        ping(origin: string = getMintcatApiOrigin()): string {
            return mintcatApiUrl(origin, MintCatApiPaths.health.ping);
        },
    },
    auth: {
        validateAccessToken(origin: string = getMintcatApiOrigin()): string {
            return mintcatApiUrl(origin, MintCatApiPaths.auth.validateAccessToken);
        },
    },
    cloudBackup: {
        list(origin: string = getMintcatApiOrigin()): string {
            return mintcatApiUrl(origin, MintCatApiPaths.cloudBackup.list);
        },
        byId(backupId: string, origin: string = getMintcatApiOrigin()): string {
            return mintcatApiUrl(origin, MintCatApiPaths.cloudBackup.byId(backupId));
        },
        download(backupId: string, origin: string = getMintcatApiOrigin()): string {
            return mintcatApiUrl(origin, MintCatApiPaths.cloudBackup.download(backupId));
        },
    },
    releases: {
        checkUpdate(origin: string = getMintcatApiOrigin()): string {
            return mintcatApiUrl(origin, MintCatApiPaths.releases.checkUpdate);
        },
        download(
            version: string,
            appType: string,
            platform: string,
            channel: string,
            origin: string = getMintcatApiOrigin(),
        ): string {
            const params = new URLSearchParams({ appType, platform, channel });
            return mintcatApiUrl(
                origin,
                `/releases/${encodeURIComponent(version)}/download?${params.toString()}`,
            );
        },
    },
} as const;

export function mintcatReleaseDownloadUrl(
    origin: string,
    version: string,
    appType: string,
    platform: string,
    channel: string,
): string {
    return MintCatApiUrls.releases.download(version, appType, platform, channel, origin);
}

export function getMintcatOriginByPresetId(id: MintcatApiOriginId): string {
    const row = MINTCAT_API_ORIGINS.find((o) => o.id === id);
    const globalOrigin = MINTCAT_API_ORIGINS.find((o) => o.id === 'global')?.origin ?? MINTCAT_API_ORIGINS[0].origin;
    return row?.origin ?? globalOrigin;
}
