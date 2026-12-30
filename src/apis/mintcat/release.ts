/**
 * MintCat 发布与更新检查：从静态 manifest（update.json）拉取各组件版本信息，
 * 解析下载地址、比对 semver 风格版本号，并批量返回是否有更新及下载元数据。
 * 实际网络请求通过 Tauri `fetch_update_manifest` 在 Rust 侧完成。
 */
import type { UpdateCheckItem, UpdateCheckManifestItem, UpdateCheckResult } from './types';
import { getUpdateManifest } from './routing';
import { DEFAULT_RELEASE_CHANNEL } from './releaseChannel';
import gameAssets from './gameAssets.json';

/** 组件类型/别名 → 清单中对应的静态文件名（用于拼 OSS 直链） */
const UPDATE_ASSET_FILE_NAMES: Record<string, string> = {
    ...gameAssets.files,
    ue4ss: gameAssets.files.ue4ssl,
    'mintcat-frontend': 'mintcat-frontend.zip',
    frontend: 'mintcat-frontend.zip',
};

/** 统一 appType/name/type 等字段的比对键（去空白、小写） */
function normalizeAssetKey(value: string | undefined): string {
    return (value ?? '').trim().toLowerCase();
}

/** 根据名称或类型解析清单里的文件名；未知类型则回退为 `{key}.zip` */
function getAssetFileName(nameOrType: string | undefined): string {
    const key = normalizeAssetKey(nameOrType);
    return UPDATE_ASSET_FILE_NAMES[key] ?? `${key || 'asset'}.zip`;
}

/**
 * Build full download URL from relative path returned by update manifest.
 * 将清单中的相对路径或已是 http(s) 的地址转为最终可下载的绝对 URL。
 */
export function getDownloadUrl(relativeOrFull: string, manifestUrl: string): string {
    if (relativeOrFull.startsWith('http://') || relativeOrFull.startsWith('https://')) {
        return relativeOrFull;
    }
    return new URL(relativeOrFull.replace(/^\/+/, ''), manifestUrl).toString();
}

/**
 * 语义化版本比较：按 `.`、`-` 分段解析为数字逐段比较；非法段视为 0。
 * 返回值 > 0 表示 left 新于 right。
 */
export function compareVersion(left: string, right: string): number {
    const parse = (value: string) => value
        .split(/[.-]/)
        .map((part) => Number.parseInt(part, 10))
        .map((part) => (Number.isFinite(part) ? part : 0));
    const a = parse(left);
    const b = parse(right);
    const len = Math.max(a.length, b.length, 3);
    for (let i = 0; i < len; i++) {
        const diff = (a[i] ?? 0) - (b[i] ?? 0);
        if (diff !== 0) return diff;
    }
    return 0;
}

/** 清单项未提供下载路径时，在同一资源节点上查找组件的默认文件。 */
function getManifestItemDownloadUrl(item: UpdateCheckManifestItem, manifestUrl: string): string {
    const path = [item.downloadUrl, item.url, item.path].find(value => value?.trim());
    return getDownloadUrl(path?.trim() || getAssetFileName(item.name || item.type), manifestUrl);
}

/** 判断清单中的一条是否与本次请求的 appType + channel 匹配（支持 name/type 别名） */
function matchesRequestedItem(manifestItem: UpdateCheckManifestItem, requestItem: UpdateCheckItem): boolean {
    const requestAppType = normalizeAssetKey(requestItem.appType ?? requestItem.name ?? requestItem.type);
    const manifestName = normalizeAssetKey(manifestItem.name);
    const manifestType = normalizeAssetKey(manifestItem.type);
    const manifestChannel = normalizeAssetKey(manifestItem.channel || DEFAULT_RELEASE_CHANNEL);
    const requestChannel = normalizeAssetKey(requestItem.channel || DEFAULT_RELEASE_CHANNEL);

    if (manifestChannel !== requestChannel) return false;
    if (requestItem.platform && manifestItem.platform &&
        normalizeAssetKey(requestItem.platform) !== normalizeAssetKey(manifestItem.platform)) return false;
    if (!requestAppType) return false;
    return requestAppType === manifestName || requestAppType === manifestType;
}

/**
 * Batch check updates from the unified static update.json manifest.
 * Returns results in same order as items.
 * 对 `items` 中每一项在清单里找匹配行，比较 `latestVersion` 与 `currentVersion`，输出顺序与输入一致。
 */
export async function checkUpdatesBatch(items: UpdateCheckItem[]): Promise<UpdateCheckResult[]> {
    const { items: manifest, manifestUrl } = await getUpdateManifest();

    return items.map((item) => {
        const matched = manifest.find((row) => matchesRequestedItem(row, item));
        const appType = item.appType ?? item.name ?? item.type ?? '';
        if (!matched) {
            return {
                hasUpdate: false,
                appType,
                currentVersion: item.currentVersion,
            };
        }

        const latestVersion = matched.latestVersion ?? '0';
        const hasUpdate = compareVersion(latestVersion, item.currentVersion) > 0;
        return {
            hasUpdate,
            appType: matched.name || appType || matched.type,
            currentVersion: item.currentVersion,
            latestVersion,
            isMandatory: matched.isMandatory,
            releaseNotes: matched.releaseNotes ?? '',
            downloadUrl: getManifestItemDownloadUrl(matched, manifestUrl),
            fileSize: matched.fileSize,
            checksum: matched.md5,
            md5: matched.md5,
            signature: matched.signature,
            name: matched.name,
            type: matched.type,
            channel: matched.channel,
        };
    });
}
