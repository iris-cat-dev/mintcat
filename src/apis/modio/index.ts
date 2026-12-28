import {message} from "antd";
import {t} from "i18next";
import {emitEvent} from "@/events";
import type {CompleteModData} from "@/storage/dao/ModDAO";
import {UserInfo} from "@/apis/modio/UserInfo.ts";
import {EventInfo} from "@/apis/modio/EventInfo.ts";
import {CacheApi} from "@/apis/CacheApi.ts";
import {DownloadApi, DownloadError} from "@/apis/DownloadApi.ts";
import {NetworkApi} from "@/apis/NetworkApi.ts";
import {IntegrateApi} from "@/apis/IntegrateApi.ts";
import {ModFile, ModInfo, Tags} from "@/apis/modio/ModInfo.ts";
import {TimeUtils} from "@/utils/TimeUtils.ts";
import {AuthResolver} from "@/services/network";
import {parseModLink} from "@/utils/ModLinks";

//const MODIO_API_URL = "https://api.mod.io/v1";
const MODIO_GAME_ID = 2475;
const MODIO_UID = "13595141";
const authResolver = new AuthResolver();

export class ModioApi {
    private static platformIdByNameIdCache = new Map<string, number>();
    private static platformIdByNameIdInFlight = new Map<string, Promise<number>>();

    private static async getHost() {
        const modioUid = await authResolver.getModioUid(MODIO_UID);
        return `https://u-${modioUid}.modapi.io/v1`;
    }

    private static async getRequest(path: string) {
        let host = await ModioApi.getHost();
        let url = host + path;

        let resp = (await NetworkApi.request<Response>({
            url,
            method: 'GET',
            authPolicy: 'modioToken',
            proxyPolicy: 'mintcatProxyFallback',
            parseAs: 'response',
        })).response;

        switch (resp.status) {
            case 200:
                try {
                    return await resp.json();
                } catch {
                    throw new Error(t("mod.io Error"));
                }
            case 401:
                throw Error(`${t("mod.io Unauthorized")}`);
            case 404:
                throw Error(`${t("mod.io Not Found")}`);
            case 422:
                throw new Error(t("mod.io Request Parameter Error"));
            case 429:
                throw Error(`${t("mod.io Too Many Requests")}`);
            default:
                throw Error(`${t("mod.io Error")}: ${resp.status}`);
        }
    }

    public static async getModInfoByLink(url: string): Promise<ModInfo> {
        const link = parseModLink(url.trim());
        if (link?.source !== "modio") {
            message.error(t("Invalid Mod Link"));
            return;
        }
        const modData = await ModioApi.getModInfoByName(link.id);
        if (modData === undefined) {
            message.error(t("Mod Not Existed"));
            return;
        }
        return modData;
    }

    public static async getUserInfo() {
        try {
            if (!(await authResolver.getModioToken())) {
                return undefined;
            }
            const path = "/me";
            const data = await ModioApi.getRequest(path);
            return data as UserInfo;
        } catch (e) {
            const msg = `${t("Fetch User Info Error")}: ${e}`;
            await emitEvent("modio-unauthorized", msg);
        }
    }

    public static async ping() {
        try {
            const path = "/ping";
            const data = await ModioApi.getRequest(path);
            if (data.code === 200)
                return true;
        } catch (_) {
        }
        return false;
    }

    public static async getModInfoByName(nameId: string): Promise<ModInfo> {
        try {
            const path = `/games/${MODIO_GAME_ID}/mods?name_id=${nameId}`;
            const data = await ModioApi.getRequest(path);
            if (data["data"].length === 0)
                return;
            else {
                return data["data"][0];
            }
        } catch (e) {
            message.error(`${t("Fetch Mod Info Error")}: ${e}`);
            throw e;
        }
    }

    /**
     * 通过 nameId 解析 mod.io 平台 ID，并对结果做缓存和并发去重。
     */
    public static async resolvePlatformIdByNameId(nameId: string): Promise<number> {
        const normalized = nameId?.trim();
        if (!normalized) return 0;

        const cached = this.platformIdByNameIdCache.get(normalized);
        if (cached && cached > 0) {
            return cached;
        }

        const inFlight = this.platformIdByNameIdInFlight.get(normalized);
        if (inFlight) {
            return await inFlight;
        }

        const request = (async () => {
            const modInfo = await ModioApi.getModInfoByName(normalized);
            const platformId = modInfo?.id || 0;
            if (platformId > 0) {
                this.platformIdByNameIdCache.set(normalized, platformId);
            }
            return platformId;
        })();

        this.platformIdByNameIdInFlight.set(normalized, request);
        try {
            return await request;
        } finally {
            this.platformIdByNameIdInFlight.delete(normalized);
        }
    }

    public static async getModInfoByNameList(
        nameIds: string[],
        batchSize: number = 20
    ): Promise<ModInfo[]> {
        return ModioApi.lookupMods("name_id-in", nameIds.filter(Boolean), batchSize);
    }

    /**
     * 通过 platformId（mod.io 的 id）批量获取 mod 信息
     * @param modIds mod.io 平台 ID 列表
     * @param batchSize 每批数量，默认 20
     */
    public static async getModInfoByIdList(
        modIds: number[],
        batchSize: number = 20
    ): Promise<ModInfo[]> {
        return ModioApi.lookupMods("id-in", modIds, batchSize);
    }

    private static async lookupMods(field: "id-in" | "name_id-in", ids: string[] | number[], batchSize: number) {
        const results: ModInfo[] = [];
        for (let i = 0; i < ids.length; i += batchSize) {
            const values = encodeURIComponent(ids.slice(i, i + batchSize).join(","));
            const data = await ModioApi.getRequest(`/games/${MODIO_GAME_ID}/mods?${field}=${values}`);
            results.push(...(data.data as ModInfo[]));
        }
        return results;
    }

    /**
     * 获取单个 mod 的标签（Get Mod Tags）
     * 列表接口可能不返回 tags，一键更新时需单独拉取以刷新标签
     * @see https://docs.mod.io/restapi/docs/get-mod-tags
     */
    public static async getModTags(platformModId: number): Promise<Tags[]> {
        try {
            const path = `/games/${MODIO_GAME_ID}/mods/${platformModId}/tags`;
            const data = await ModioApi.getRequest(path);
            const list = data?.data ?? [];
            if (!Array.isArray(list)) return [];
            return list.map((t: any) => ({
                name: t.name ?? "",
                name_localized: t.name_localized ?? t.name ?? "",
                date_added: t.date_added ?? 0
            }));
        } catch {
            console.warn("[ModioApi] getModTags failed for mod", platformModId);
            return [];
        }
    }

    /**
     * 将 sortBy + sortOrder 映射为 mod.io Get Mods 的 _sort 值
     * @see https://docs.mod.io/restapiref/#get-mods
     */
    private static getModListSortParam(
        sortBy?: 'downloads' | 'subscribers' | 'rating' | 'date' | 'name',
        sortOrder?: 'asc' | 'desc'
    ): string | undefined {
        if (!sortBy || !sortOrder) return undefined;
        const desc = sortOrder === 'desc';
        const map: Record<string, string> = {
            date: desc ? '-date_updated' : 'date_updated',
            downloads: desc ? '-downloads_total' : 'downloads_total',
            subscribers: desc ? '-subscribers_total' : 'subscribers_total',
            rating: desc ? '-ratings_weighted_aggregate' : 'ratings_weighted_aggregate',
            name: desc ? '-name' : 'name',
        };
        return map[sortBy];
    }

    public static async getModList(
        pageNo: number = 0,
        pageSize: number = 20,
        name: string = undefined,
        sortBy?: 'downloads' | 'subscribers' | 'rating' | 'date' | 'name',
        sortOrder?: 'asc' | 'desc'
    ): Promise<ModInfo[]> {
        try {
            const params = new URLSearchParams();
            params.set('_limit', String(pageSize));
            params.set('_offset', String(pageSize * pageNo));
            if (name) {
                params.set('name-lk', `*${name}*`);
            }
            const sortParam = ModioApi.getModListSortParam(sortBy, sortOrder);
            if (sortParam) {
                params.set('_sort', sortParam);
            }
            const path = `/games/${MODIO_GAME_ID}/mods?${params.toString()}`;
            const data = await ModioApi.getRequest(path);
            return data.data as ModInfo[];
        } catch (e) {
            message.error(`${t("Fetch Mod Info Error")}: ${e}`);
            return [];
        }
    }

    /** 获取当前用户订阅的 mod 列表（需已登录 mod.io） */
    public static async getSubscribedMods(pageNo: number = 0, pageSize: number = 100): Promise<ModInfo[]> {
        try {
            const path = `/me/subscribed?game_id=${MODIO_GAME_ID}&_limit=${pageSize}&_offset=${pageSize * pageNo}`;
            const data = await ModioApi.getRequest(path);
            return (data.data ?? data) as ModInfo[];
        } catch (e) {
            message.error(`${t("Fetch Subscribed Mods Error")}: ${e}`);
            return [];
        }
    }

    public static async getDependencies(modId: number) {
        try {
            const path = `/games/${MODIO_GAME_ID}/mods/${modId}/dependencies`;
            const data = await ModioApi.getRequest(path);
            return data.data as ModInfo[];
        } catch (e) {
            message.error(`${t("Fetch Dependence Error")}: ${e}`);
        }
    }

    public static async getEvents(dateAdded: number, modIds: string) {
        try {
            // 如果时间小 10 分钟，不请求
            if (TimeUtils.nowSeconds() - dateAdded < 10 * 60) {
                return [];
            }

            const event_type = ["MODFILE_CHANGED", "MOD_UNAVAILABLE", "MOD_DELETED"];
            const path = `/games/${MODIO_GAME_ID}/mods/events?mod_id-in=${modIds}&date_added-min=${dateAdded}&event_type-in=${event_type.join(",")}`;
            const data = await ModioApi.getRequest(path);
            return data.data as EventInfo[];
        } catch (e) {
            message.error(`${t("Fetch Events Error")}: ${e}`);
            return [];
        }
    }

    public static async getModFiles(modId: number) {
        const files: ModFile[] = [];
        for (;;) {
            const data = await ModioApi.getRequest(`/games/${MODIO_GAME_ID}/mods/${modId}/files?_limit=100&_offset=${files.length}`);
            files.push(...data.data);
            if (!data.data.length || !(files.length < data.result_total)) return files;
        }
    }

    /**
     * 仅未锁定版本的已存链接疑似过期时，允许刷新一次同版本的 binary_url。
     */
    public static async downloadModFile(modInfo: CompleteModData,
                                        onProgress?: (loaded: number, total: number) => void,
                                        pinnedFileId?: string) {
        const fileName = pinnedFileId ? `modio-${modInfo.nameId}-${pinnedFileId}` : modInfo.nameId;
        const version = modInfo.version?.currentVersion || "-";
        let fileSize = modInfo.download?.fileSize || 0;
        const storedUrl = modInfo.download?.downloadUrl;
        let downloadUrl = storedUrl;

        // 数据库没有链接时必须先拉取一次
        if (!downloadUrl) {
            if (pinnedFileId) throw new Error(t("mod.noDownloadableVersion"));
            const freshInfo = await ModioApi.getModInfoByName(modInfo.nameId);
            if (version !== "-" && (freshInfo?.modfile?.version || freshInfo?.modfile?.filename) !== version) {
                throw new Error(t("download.targetChanged"));
            }
            if (freshInfo?.modfile?.download?.binary_url) {
                downloadUrl = freshInfo.modfile.download.binary_url;
                if (freshInfo.modfile.filesize) fileSize = freshInfo.modfile.filesize;
            } else {
                throw new Error(t("Fetch Mod Info Error") || "无法获取模组信息，请检查模组链接或网络");
            }
        }

        if (await CacheApi.checkCacheFile(fileName, version, fileSize)) {
            const cachePath = await CacheApi.getModCachePath(fileName, version);
            onProgress?.(fileSize, fileSize);
            return {cachePath, downloaded: false};
        }

        const cachePath = await CacheApi.getModCachePath(fileName, version);
        // mod 文件可能较大或网络较慢，使用 15 分钟超时，减少 Download timeout
        const doDownload = (url: string) =>
            DownloadApi.downloadFile(
                url,
                cachePath,
                { resume: true, timeoutSecs: 900 },
                (downloaded, total) => onProgress?.(downloaded, total)
            );

        try {
            await doDownload(downloadUrl);
        } catch (firstError) {
            if (pinnedFileId || !storedUrl || version === "-" ||
                !(firstError instanceof DownloadError) || ![401, 403, 404, 410].includes(firstError.httpStatus)) {
                throw firstError;
            }
            const freshInfo = await ModioApi.getModInfoByName(modInfo.nameId);
            const freshUrl = freshInfo?.modfile?.download?.binary_url;
            const freshVersion = freshInfo?.modfile?.version || freshInfo?.modfile?.filename;
            if (freshUrl && freshUrl !== storedUrl && freshVersion === version) {
                if (freshInfo.modfile.filesize) fileSize = freshInfo.modfile.filesize;
                await doDownload(freshUrl);
            } else {
                throw firstError;
            }
        }

        // Validate downloaded ZIP integrity
        if (!await IntegrateApi.validateZipFile(cachePath)) {
            const { remove } = await import('@tauri-apps/plugin-fs');
            try { await remove(cachePath); } catch (_) { /* best effort */ }
            throw new Error(`${t("Downloaded file is corrupted")}: ${modInfo.displayName}`);
        }

        onProgress?.(fileSize, fileSize);
        return {cachePath, downloaded: true};
    }

}
