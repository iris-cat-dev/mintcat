import {writeFile, exists, mkdir} from "@tauri-apps/plugin-fs";
import {appCacheDir} from '@tauri-apps/api/path';
import {path} from "@tauri-apps/api";
import {convertFileSrc, invoke} from "@tauri-apps/api/core";
import {md5} from "@/utils/CryptApi.ts";
import {NetworkApi} from "@/apis/NetworkApi.ts";
import {StorageAPI} from "@/storage";

type CacheIdentity = {
    nameId: string;
    version: string;
} & (
    | {source: 'modio'; fileId?: string}
    | {source: 'modcat'; fileId: string}
    | {source: 'nexusmods'; domain: string; fileId: string}
);

export class CacheApi {

    private static cachedPath: string | null = null;
    private static defaultDir?: Promise<string>;

    public constructor() {
    }

    public static async getCacheDir(): Promise<string> {
        if (this.cachedPath) {
            return this.cachedPath;
        }
        const settingDAO = await StorageAPI.getSettings();
        const cachePath = await settingDAO.getCachePath();
        if (!await exists(cachePath)) {
            // 使用 recursive: true 确保可以创建多级目录
            await mkdir(cachePath, { recursive: true });
        }
        this.cachedPath = cachePath;
        return cachePath;
    }

    public static clearCache(): void {
        this.cachedPath = null;
    }

    // Keep this in sync with archive_name in cache_cleanup.rs. Only the readable
    // prefix is shortened; the fingerprint includes the complete, unsanitized ID.
    private static archiveName(modName: string, version: string, fileId?: string): string {
        const raw = `${modName}-${version}`;
        let readable = raw.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
            .replace(/\s+/g, ' ').replace(/[. ]+$/g, '').trim() || 'mod';
        if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(readable)) readable = '_' + readable;
        // Leave 15 bytes for the suffix and never split a surrogate pair.
        let prefix = '';
        let bytes = 0;
        for (const c of readable) {
            const code = c.codePointAt(0)!;
            bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
            if (prefix.length + c.length > 120 || bytes > 240) break;
            prefix += c;
        }
        const fingerprint = md5(JSON.stringify([modName, fileId, version]), 'standard').slice(0, 10);
        return `${prefix}-${fingerprint}.zip`;
    }

    public static matchesModCacheFile(filePath: string, modName: string, version: string, fileId?: string): boolean {
        const file = filePath.split(/[\\/]/).pop();
        if (!file || !modName || !version) return false;
        if (file === this.archiveName(modName, version, fileId)) return true;
        // A label-only pin cannot prove which illegal characters were removed
        // from a legacy filename, or whether a trailing hash is a version.
        return !/[\\/:*?"<>|\u0000-\u001f]/.test(modName + version)
            && !/-[0-9a-f]{10}\.zip$/i.test(file) && file === `${modName}-${version}.zip`;
    }

    // A custom directory may already have unrelated images/ and avatars/ folders.
    private static async previewDir(folder: 'images' | 'avatars') {
        const root = await this.getCacheDir();
        const isDefault = root === await (this.defaultDir ??= appCacheDir());
        const dir = await path.join(root, isDefault ? folder : `mintcat-${folder}`);
        if (!await exists(dir)) await mkdir(dir, {recursive: true});
        return dir;
    }

    public static async getImageCachePath(url: string) {
        const imageCachePath = await this.previewDir("images");
        return await path.join(imageCachePath, `${md5(url)}.png`);
    }

    private static async cachePreview(url: string, filePath: string) {
        if (!await exists(filePath)) {
            const {data} = await NetworkApi.request<Uint8Array>({
                url,
                proxyPolicy: 'mintcatProxyFallback',
                throwOnHttpError: true,
                parseAs: 'bytes',
            });
            await writeFile(filePath, data);
        }
        return convertFileSrc(filePath);
    }

    public static async cacheImage(url: string) {
        try {
            return await this.cachePreview(url, await this.getImageCachePath(url));
        } catch {
            console.error('Failed to cache image');
        }
    }

    public static async getAvatarCachePath(userId: number) {
        const avatarCachePath = await this.previewDir("avatars");
        return await path.join(avatarCachePath, `avatar_${userId}.png`);
    }

    public static async cacheAvatar(userId: number, avatarUrl: string) {
        try {
            return await this.cachePreview(avatarUrl, await this.getAvatarCachePath(userId));
        } catch {
            console.error('Failed to cache avatar');
        }
    }

    public static async loadAvatar(userId: number) {
        try {
            const avatarPath = await CacheApi.getAvatarCachePath(userId);
            if (await exists(avatarPath)) {
                return convertFileSrc(avatarPath);
            }
        } catch (error) {
            console.error(`Failed to load avatar for user ${userId}:`, error);
        }
        return null;
    }

    public static async checkCacheFile(identity: CacheIdentity, fileSize: number, approximateSize = false) {
        const {source, nameId, fileId, version} = identity;
        // Keep the original 0.6 Nexus stem for looking up old archives.
        const stem = source === 'nexusmods'
            ? `nexusmods-${identity.domain}-${nameId}-${fileId}-${nameId}`
            : fileId ? `${source}-${nameId}-${fileId}` : nameId;
        const cachePath = await path.join(await this.getCacheDir(), this.archiveName(stem, version, fileId));
        // Native validation can publish a verified legacy copy, but never replaces
        // an existing destination or removes the file used by another profile.
        const hit = await invoke<boolean>('migrate_mod_cache', {
            request: {...identity, destination: cachePath, fileSize, approximateSize},
        });
        return {cachePath, hit};
    }
}

