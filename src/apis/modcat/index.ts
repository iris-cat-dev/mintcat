/**
 * ModCat API 客户端
 * 
 * 提供与 modcat.top 网站的 API 交互功能
 * API 文档: https://modcat.top:8100/swagger/index.html
 */

import { message } from "antd";
import { t } from "i18next";
import { NetworkApi } from "@/apis/NetworkApi";
import { StorageAPI } from "@/storage";
import { AuthResolver } from "@/services/network";
import { CacheApi } from "@/apis/CacheApi";
import { DownloadApi } from "@/apis/DownloadApi";
import { IntegrateApi } from "@/apis/IntegrateApi";
import type { CompleteModData } from "@/storage/dao/ModDAO";
import { ModMapper } from "@/mappers/ModMapper";
import type {
    ModcatResultEntity,
    ModcatUserEntity,
    ModcatModEntity,
    ModcatModListViewEntity,
    ModcatModListRequest,
    ModcatTypesEntity,
    ModcatDownloadProgressCallback,
    ModcatModVersionEntity,
} from "./types";

/** ModCat API 基础 URL */
const MODCAT_API_BASE_URL = "https://modcat.top:8089";

/** OAuth 平台标识 */
export const MODCAT_PLATFORM = "modcat";
const authResolver = new AuthResolver();

/**
 * ModCat API 客户端类
 */
export class ModcatApi {
    /**
     * 获取 API 基础 URL
     */
    private static getBaseUrl(): string {
        return MODCAT_API_BASE_URL;
    }

    /**
     * 检查是否已登录
     */
    public static async isAuthenticated(): Promise<boolean> {
        return !!(await ModcatApi.getToken());
    }

    /**
     * 获取当前 Token
     */
    public static async getToken(): Promise<string | null> {
        return (await authResolver.getModcatToken()) || null;
    }

    /**
     * 存储 Token
     */
    private static async storeToken(token: string): Promise<void> {
        const oAuthDAO = await StorageAPI.getOAuths();
        const userDAO = await StorageAPI.getUsers();
        const activeUser = await userDAO.getActiveUser();
        
        if (!activeUser) {
            throw new Error("No active user found");
        }
        
        await oAuthDAO.upsertOAuth(activeUser.id, MODCAT_PLATFORM, token);
    }

    /**
     * 清除 Token
     */
    public static async clearToken(): Promise<void> {
        const oAuthDAO = await StorageAPI.getOAuths();
        const userDAO = await StorageAPI.getUsers();
        const activeUser = await userDAO.getActiveUser();
        
        if (activeUser) {
            await oAuthDAO.deleteOAuthByUidAndPlatform(activeUser.id, MODCAT_PLATFORM);
        }
    }

    /**
     * 执行 POST 请求
     */
    private static async postRequest<T>(
        path: string, 
        body?: unknown,
        includeAuth: boolean = true
    ): Promise<ModcatResultEntity<T>> {
        const url = `${ModcatApi.getBaseUrl()}${path}`;
        const headers = {
            "Content-Type": "application/json",
        };

        const resp = (await NetworkApi.request<Response>({
            service: 'modcat.request',
            url,
            method: "POST",
            headers,
            body: body ? JSON.stringify(body) : undefined,
            authPolicy: includeAuth ? 'modcatToken' : 'none',
            proxyPolicy: 'mintcatProxyFallback',
            parseAs: 'response',
        })).response;
        
        if (!resp.ok) {
            throw new Error(`Request failed: ${resp.status}`);
        }
        
        return await resp.json() as ModcatResultEntity<T>;
    }

    /**
     * 检查响应是否成功
     */
    private static isSuccess<T>(result: ModcatResultEntity<T>): boolean {
        return result.ResultCode === 200;
    }

    /**
     * 测试接口连通性
     */
    public static async ping(): Promise<boolean> {
        try {
            const result = await ModcatApi.postRequest<string>("/api/Login/Test", null, false);
            return true; // 如果请求成功就认为连通
        } catch (error) {
            console.warn("[ModcatApi] Ping failed:", error);
            return false;
        }
    }

    /**
     * 生成 ModCat mod 链接
     */
    public static getModUrl(modId: string): string {
        return `https://modcat.top/#/modDetail?ModId=${modId}`;
    }

    // ==================== 用户相关 API ====================

    /**
     * 获取当前用户信息
     */
    public static async getUserInfo(): Promise<ModcatUserEntity | null> {
        try {
            const result = await ModcatApi.postRequest<ModcatUserEntity>("/api/User/GetUserByUserId");
            
            if (!ModcatApi.isSuccess(result)) {
                throw new Error(result.ResultMsg || "Get user info failed");
            }
            
            return result.ResultData || null;
        } catch (error) {
            console.error("[ModcatApi] Get user info failed:", error);
            return null;
        }
    }

    // ==================== 游戏相关 API ====================

    /**
     * 获取 Deep Rock Galactic 游戏 ID
     */
    public static async getDrgGameId(): Promise<string> {
        return "drg";
    }

    // ==================== Mod 相关 API ====================

    /**
     * 获取 Mod 类型列表
     */
    public static async getModTypes(gameId?: string): Promise<ModcatTypesEntity[]> {
        try {
            const gid = gameId || await ModcatApi.getDrgGameId();
            const result = await ModcatApi.postRequest<ModcatTypesEntity[]>(
                "/api/Mod/GetAllModTypes",
                { GameId: gid || "" }
            );
            
            if (!ModcatApi.isSuccess(result)) {
                return [];
            }
            
            return result.ResultData || [];
        } catch (error) {
            console.error("[ModcatApi] Get mod types failed:", error);
            return [];
        }
    }

    /**
     * 分页获取 Mod 列表
     */
    public static async getModListPage(
        skip: number = 0,
        take: number = 20,
        search?: string,
        types?: string[],
        gameId?: string
    ): Promise<ModcatModListViewEntity[]> {
        try {
            const gid = gameId || await ModcatApi.getDrgGameId();
            const request: ModcatModListRequest = {
                Skip: String(skip),
                Take: String(take),
                GameId: gid || undefined,
            };
            
            if (search) {
                request.Search = search;
            }
            if (types && types.length > 0) {
                request.Types = types;
            }
            
            const result = await ModcatApi.postRequest<ModcatModListViewEntity[]>(
                "/api/Mod/ModListPage",
                request
            );
            
            if (!ModcatApi.isSuccess(result)) {
                return [];
            }
            
            return result.ResultData || [];
        } catch (error) {
            console.error("[ModcatApi] Get mod list failed:", error);
            return [];
        }
    }

    /**
     * 获取 Mod 列表（统一使用 /api/Mod/ModListPage 接口）
     * @param gameId ModCat 游戏 ID，如 "drg" | "drgrc"（RC），不传则默认 drg
     */
    public static async getModList(
        page: number = 0,
        pageSize: number = 20,
        query?: string,
        gameId?: string
    ): Promise<ModcatModListViewEntity[]> {
        return await ModcatApi.getModListPage(page * pageSize, pageSize, query, undefined, gameId);
    }

    /**
     * 获取 Mod 详情
     */
    public static async getModDetail(modId: string): Promise<ModcatModEntity | null> {
        try {
            const result = await ModcatApi.postRequest<ModcatModEntity>(
                "/api/Mod/ModDetail",
                { ModId: modId }
            );
            
            if (!ModcatApi.isSuccess(result)) {
                throw new Error(result.ResultMsg || "Get mod detail failed");
            }
            
            return result.ResultData || null;
        } catch (error) {
            console.error("[ModcatApi] Get mod detail failed:", error);
            message.error(`${t("Fetch Mod Info Error")}: ${error}`);
            return null;
        }
    }

    /**
     * 根据 ModId 列表批量查询版本信息（可选 Since，仅返回该时间之后创建的版本）
     * 用于检查更新时一次性获取多个 Mod 的新版本，避免逐条请求。
     * @param modIds Mod 的 nameId 列表
     * @param since 可选，格式 "YYYY-MM-DD HH:mm:ss"，仅返回此时间之后创建的版本
     * @returns 版本列表（每项含 ModId），按 ModId 分组即可得到每个 Mod 的版本
     */
    public static async getVersionsByModIds(
        modIds: string[],
        since?: string
    ): Promise<ModcatModVersionEntity[]> {
        if (modIds.length === 0) {
            return [];
        }
        try {
            const body: { ModIds: string[]; Since?: string } = { ModIds: modIds };
            if (since) {
                body.Since = since;
            }
            const result = await ModcatApi.postRequest<ModcatModVersionEntity[]>(
                "/api/Mod/GetVersionsByModIds",
                body
            );
            if (!ModcatApi.isSuccess(result)) {
                throw new Error(result.ResultMsg || "Get versions by mod ids failed");
            }
            const list = result.ResultData;
            return Array.isArray(list) ? list : [];
        } catch (error) {
            console.error("[ModcatApi] getVersionsByModIds failed:", error);
            return [];
        }
    }

    // ==================== 订阅相关 API ====================
    /**
     * 获取已订阅的 Mod 列表
     */
    public static async getSubscribedMods(
        skip: number = 0,
        take: number = 100,
        search?: string,
        types?: string[]
    ): Promise<ModcatModEntity[]> {
        try {
            const result = await ModcatApi.postRequest<ModcatModEntity[]>(
                "/api/User/UserAllSubscribeModPage",
                {
                    Skip: String(skip),
                    Take: String(take),
                    Select: search || "",
                    Types: types || [],
                }
            );
            
            if (!ModcatApi.isSuccess(result)) {
                return [];
            }
            
            return result.ResultData || [];
        } catch (error) {
            console.error("[ModcatApi] Get subscribed mods failed:", error);
            return [];
        }
    }

    // ==================== 下载相关 API ====================

    /**
     * 获取文件下载 URL
     */
    public static getDownloadUrl(fileId: string, noCount: boolean = true): string {
        return `${ModcatApi.getBaseUrl()}/api/Files/DownloadFileGet?FileId=${encodeURIComponent(fileId)}&NoCount=${noCount}`;
    }

    /**
     * 下载 Mod 文件
     */
    public static async downloadModFile(
        mod: CompleteModData,
        onProgress?: ModcatDownloadProgressCallback
    ) {
        // 只用所选的文件 ID 重建可信下载地址；不要在并发下载时再次查询并切到最新版。
        const url = mod.download?.downloadUrl;
        const fileId = url && new URL(url).searchParams.get("FileId");
        if (!fileId) throw new Error(t("mod.noDownloadableVersion"));
        const fileName = `modcat-${mod.nameId}-${fileId}`;
        const version = mod.version?.currentVersion || "-";
        const fileSize = mod.download?.fileSize || 0;
        
        // 检查缓存
        if (await CacheApi.checkCacheFile(fileName, version, fileSize)) {
            const cachePath = await CacheApi.getModCachePath(fileName, version);
            onProgress?.(fileSize, fileSize);
            return {cachePath, downloaded: false};
        }
        
        // 下载文件
        const downloadUrl = ModcatApi.getDownloadUrl(fileId);
        const cachePath = await CacheApi.getModCachePath(fileName, version);
        
        // 获取认证token；同时带上 Origin/Referer 以通过服务端跨域校验
        // （reqwest 不会自动发送这些头，而 modcat.top 只允许 localhost:1420 / tauri.localhost）
        const token = await ModcatApi.getToken();
        const headers: Record<string, string> = {
            "Origin": "http://tauri.localhost",
            "Referer": "http://tauri.localhost/",
        };
        if (token) {
            headers["Authorization"] = `Bearer ${token}`;
        }
        
        await DownloadApi.downloadFile(
            downloadUrl,
            cachePath,
            { resume: true, retryCount: 3, timeoutSecs: 900, headers },
            (downloaded, total) => {
                onProgress?.(downloaded, total);
            }
        );

        // Validate downloaded ZIP integrity
        if (!await IntegrateApi.validateZipFile(cachePath)) {
            const { remove } = await import('@tauri-apps/plugin-fs');
            try { await remove(cachePath); } catch (_) { /* best effort */ }
            throw new Error(`${t("Downloaded file is corrupted")}: ${mod.displayName}`);
        }
        
        onProgress?.(fileSize, fileSize);
        return {cachePath, downloaded: true};
    }

    /**
     * 将 ModcatModListViewEntity 转换为 ModcatModEntity 格式
     */
    public static listViewToModEntity(view: ModcatModListViewEntity): ModcatModEntity {
        return {
            ModId: view.ModId,
            Name: view.Name,
            PicUrl: view.PicUrl,
            ModTypeEntities: view.ModTypeEntities?.map(t => ({
                TypesId: t.TypesId,
                Types: { TypesId: t.TypesId, TypeName: t.TypeName },
            })),
            IsMySubscribe: view.IsMySubscribe ?? undefined,
            AVGPoint: view.AVGPoint ?? undefined,
        };
    }

    /**
     * 将 ModcatModEntity 转换为 CompleteModData 格式
     * 注意：返回的是部分数据，需要补充 gameId 等必需字段后才能存入数据库
     */
    public static toCompleteModData(mod: ModcatModEntity): Partial<CompleteModData> {
        // 获取最新版本
        const latestVersion = mod.ModVersionEntities
            ?.filter(v => v.Status === "Approved" && v.FilesId)
            .sort((a, b) => {
                const dateA = new Date(a.CreatedAt || 0).getTime();
                const dateB = new Date(b.CreatedAt || 0).getTime();
                return dateB - dateA;
            })[0];
        
        // 由于 CompleteModData 需要 modId，这里暂时使用 0
        // 实际使用时应该在数据库中创建记录后获取真实 ID
        const placeholderModId = 0;
        
        return {
            nameId: mod.ModId || "",
            displayName: mod.Name || "",
            originalName: mod.Name,
            url: ModcatApi.getModUrl(mod.ModId || ""),
            sourceType: MODCAT_PLATFORM,
            platformId: 0, // modcat 使用字符串 ID
            tags: ModMapper.filterTagsForStorage(mod.ModTypeEntities?.map(t => t.Types?.TypeName).filter(Boolean) as string[] || []),
            download: latestVersion?.FilesId ? {
                modId: placeholderModId,
                downloadUrl: ModcatApi.getDownloadUrl(latestVersion.FilesId),
                fileSize: parseInt(latestVersion.Files?.Size || "0", 10),
            } : undefined,
            version: latestVersion ? {
                modId: placeholderModId,
                currentVersion: latestVersion.VersionNumber || "",
            } : undefined,
        };
    }
}

// 导出类型
export * from "./types";
