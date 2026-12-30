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
import {confirmDownloadRisk} from "@/components/DownloadRisk";

//const MODIO_API_URL = "https://api.mod.io/v1";
const MODIO_GAME_ID = 2475;
const MODIO_UID = "13595141";
const authResolver = new AuthResolver();

// Only a completed scan marked “potentially harmful” may be overridden. Snapshot
// the fields the user sees; never treat a signed URL or a version label as consent.
function downloadTarget(file: ModFile | undefined, platformId: number, fileId: string | undefined,
                        version: string, size: number) {
    if (!file?.download?.binary_url?.trim()) throw new Error(t("mod.noDownloadableVersion"));
    if (!Number.isSafeInteger(file.id) || file.id <= 0 || !Number.isSafeInteger(platformId) || platformId <= 0 ||
        file.mod_id !== platformId || (fileId !== undefined && String(file.id) !== fileId) ||
        (version !== "-" && (file.version || file.filename) !== version) || (size > 0 && file.filesize !== size)) {
        throw new Error(t("download.targetChanged"));
    }
    if (file.virus_status !== 1 || (file.virus_positive !== 0 && file.virus_positive !== 2)) {
        throw new Error(t("downloadRisk.blocked"));
    }
    let checksum = "";
    if (file.virus_positive === 2) {
        const md5 = file.filehash?.md5;
        if (!/^[a-f0-9]{32}$/i.test(md5)) throw new Error(t("downloadRisk.noChecksum"));
        checksum = md5.toLowerCase();
    }
    return {
        id: file.id, mod_id: file.mod_id, filename: file.filename, version: file.version,
        filesize: file.filesize, checksum, url: file.download.binary_url,
    };
}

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

    public static async downloadModFile(modInfo: CompleteModData & {modioFile?: ModFile},
                                        onProgress?: (loaded: number, total: number) => void,
                                        selection?: {fileId: string; pinned: boolean},
                                        cancelled?: () => boolean) {
        const {nameId, displayName, modioFile} = modInfo;
        const fileName = selection?.pinned ? `modio-${nameId}-${selection.fileId}` : nameId;
        const version = modInfo.version?.currentVersion || "-";
        const fileSize = modInfo.download?.fileSize || modioFile?.filesize || 0;
        const storedUrl = modInfo.download?.downloadUrl;
        if (await CacheApi.checkCacheFile(fileName, version, fileSize)) {
            const cachePath = await CacheApi.getModCachePath(fileName, version);
            onProgress?.(fileSize, fileSize);
            return {cachePath, downloaded: false};
        }

        const checkCancelled = () => {
            if (cancelled?.()) throw new DownloadError(t("Task Cancelled"), undefined, "cancelled");
        };
        let platformId = modInfo.platformId;
        let fileId = selection?.fileId;
        const refresh = async () => {
            checkCancelled();
            if (selection) {
                if (!platformId) platformId = await ModioApi.resolvePlatformIdByNameId(nameId);
                if (!platformId) throw new Error(t("mod.noDownloadableVersion"));
                const files = await ModioApi.getModFiles(platformId);
                return downloadTarget(files.find(file => String(file.id) === fileId), platformId, fileId, version, fileSize);
            }
            const info = await ModioApi.getModInfoByName(nameId);
            if (!info || info.name_id !== nameId || (platformId && info.id !== platformId)) {
                throw new Error(t("download.targetChanged"));
            }
            platformId = info.id;
            return downloadTarget(info.modfile, platformId, fileId, version, fileSize);
        };

        // Catalog and version selection already fetched the scan with the exact URL.
        // A saved URL on its own carries no verdict; resolve it before fetching bytes.
        if (modioFile && storedUrl && modioFile.download?.binary_url !== storedUrl) {
            throw new Error(t("download.targetChanged"));
        }
        let target = modioFile
            ? downloadTarget(modioFile, platformId, fileId, version, fileSize)
            : await refresh();
        fileId = String(target.id);
        const cachePath = await CacheApi.getModCachePath(fileName, version);
        let approved: typeof target | undefined;
        let canRefresh = !selection?.pinned && !!storedUrl && version !== "-";
        for (;;) {
            checkCancelled();
            if (target.checksum && (approved?.checksum !== target.checksum || approved.filename !== target.filename ||
                approved.version !== target.version || approved.filesize !== target.filesize)) {
                if (!await confirmDownloadRisk(displayName || nameId, target, cancelled)) {
                    throw new DownloadError(t("downloadRisk.cancelled"), undefined, "cancelled");
                }
                approved = target;
                target = await refresh();
                continue;
            }
            try {
                await DownloadApi.downloadFile(target.url, cachePath, target.checksum
                    ? {timeoutSecs: 900, checksumType: "md5", checksum: target.checksum, resume: false}
                    : {timeoutSecs: 900, resume: true}, onProgress);
                break;
            } catch (error) {
                if (!canRefresh || !(error instanceof DownloadError) || ![401, 403, 404, 410].includes(error.httpStatus)) {
                    throw error;
                }
                canRefresh = false;
                const fresh = await refresh();
                if (fresh.url === target.url) throw error;
                target = fresh;
            }
        }

        // Validate downloaded ZIP integrity
        if (!await IntegrateApi.validateZipFile(cachePath)) {
            const { remove } = await import('@tauri-apps/plugin-fs');
            try { await remove(cachePath); } catch (_) { /* best effort */ }
            throw new Error(`${t("Downloaded file is corrupted")}: ${modInfo.displayName}`);
        }

        checkCancelled();
        onProgress?.(target.filesize, target.filesize);
        return {cachePath, downloaded: true};
    }

}
