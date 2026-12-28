import {writeFile, size, exists, mkdir, remove} from "@tauri-apps/plugin-fs";
import {appCacheDir} from '@tauri-apps/api/path';
import {path} from "@tauri-apps/api";
import {convertFileSrc} from "@tauri-apps/api/core";
import {md5} from "@/utils/CryptApi.ts";
import {NetworkApi} from "@/apis/NetworkApi.ts";
import {IntegrateApi} from "@/apis/IntegrateApi.ts";
import {StorageAPI} from "@/storage";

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

    private static sanitizeFileName(name: string): string {
        const illegalChars = /[\\/:*?"<>|]/g;
        return name.replace(illegalChars, '');
    }

    public static async getModCachePath(modName: string, version: string) {
        const appCachePath = await this.getCacheDir();
        const newNodName = CacheApi.sanitizeFileName(`${modName}-${version}.zip`);
        return await path.join(appCachePath, newNodName);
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

    public static async cacheImage(url: string) {
        try {
            const imgPath = await CacheApi.getImageCachePath(url);
            if (!await exists(imgPath)) {
                const response = await NetworkApi.get(url);
                const data = await response.arrayBuffer();
                const buffer = new Uint8Array(data);
                await writeFile(imgPath, buffer);
            }
            return convertFileSrc(imgPath);
        } catch (error) {
            console.error(`Failed to cache image ${url}:`, error);
        }
    }

    public static async getAvatarCachePath(userId: number) {
        const avatarCachePath = await this.previewDir("avatars");
        return await path.join(avatarCachePath, `avatar_${userId}.png`);
    }

    public static async cacheAvatar(userId: number, avatarUrl: string) {
        try {
            const avatarPath = await CacheApi.getAvatarCachePath(userId);
            if (!await exists(avatarPath)) {
                const response = await NetworkApi.get(avatarUrl);
                const data = await response.arrayBuffer();
                const buffer = new Uint8Array(data);
                await writeFile(avatarPath, buffer);
            }
            return convertFileSrc(avatarPath);
        } catch (error) {
            console.error(`Failed to cache avatar for user ${userId}:`, error);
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

    public static async saveCacheFile(modName: string, version: string, data: Uint8Array): Promise<any> {
        try {
            const fileName = await CacheApi.getModCachePath(modName, version);

            await writeFile(fileName, data);
            return fileName;
        } catch (error) {
            console.error(`Failed to write file ${modName}: ${error}`);
        }
    }

    public static async checkCacheFile(modName: string, version: string, fileSize: number): Promise<boolean> {
        try {
            const fileName = await CacheApi.getModCachePath(modName, version);
            const _fileSize = await size(fileName);
            if (_fileSize !== fileSize) {
                return false;
            }
            // Size matches — validate ZIP integrity to catch corrupt files
            if (!await IntegrateApi.validateZipFile(fileName)) {
                console.warn(`[CacheApi] Cached file has correct size but is not a valid ZIP: ${fileName}`);
                try { await remove(fileName); } catch (_) { /* best effort */ }
                return false;
            }
            return true;
        } catch (_) {
            // File doesn't exist or can't be read
        }
        return false;
    }
}

