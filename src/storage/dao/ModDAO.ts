import {mods, modVersions, modDownloads, modStatus} from '@/storage/db/Schema';
import {eq, desc, and, inArray} from 'drizzle-orm';
import {getDb} from "@/storage/db/Client.ts";
import {ModMapper} from "@/mappers/ModMapper";

/**
 * 模组数据访问层
 * 负责模组相关的数据库操作，包括模组基础信息、版本、下载、状态等
 */

export interface ModData {
    modId?: number;
    platformId: number;
    gameId: number;
    nameId: string;
    displayName: string;
    originalName?: string;
    url?: string;
    sourceType?: string;
    tags?: string[];
    approvalStatus?: string;
    dependModId?: number;
    createdAt?: Date;
    updatedAt?: Date;
}

export interface ModVersionData {
    modId: number;
    currentVersion?: string;
    availableVersions?: string[];
    createdAt?: Date;
    updatedAt?: Date;
}

export interface ModDownloadData {
    modId: number;
    downloadUrl?: string;
    cachePath?: string;
    fileSize?: number;
    downloadProgress?: number;
    downloadStatus?: string;
    createdAt?: Date;
    updatedAt?: Date;
}

export interface ModStatusData {
    modId: number;
    lastUpdateDate?: number;
    onlineUpdateDate?: number;
    isOnlineAvailable?: boolean;
    isLocalNotFound?: boolean;
    createdAt?: Date;
    updatedAt?: Date;
}

export interface CompleteModData extends ModData {
    version?: ModVersionData;
    download?: ModDownloadData;
    status?: ModStatusData;
}

export class ModDAO {

    /**
     * =============================
     * 辅助方法
     * =============================
     */

    /**
     * 解析标签数据
     */
    private parseTags(tags: any): string[] {
        if (Array.isArray(tags)) return tags;
        if (typeof tags === 'string') {
            try {
                return JSON.parse(tags);
            } catch {
                return [];
            }
        }
        return [];
    }

    /**
     * =============================
     * 模组基础信息操作
     * =============================
     */

    /**
     * 获取所有模组
     */
    public async getAllMods(): Promise<ModData[]> {
        try {
            const db = await getDb();
            const result = await db.select().from(mods).orderBy(desc(mods.createdAt));
            return result.map(this.mapToModData);
        } catch (error) {
            console.error('获取所有模组失败:', error);
            throw error;
        }
    }

    /**
     * 根据ID获取模组
     */
    public async getModById(modId: number): Promise<ModData | null> {
        try {
            const db = await getDb();
            const result = await db.select().from(mods).where(eq(mods.modId, modId)).limit(1);
            return result.length > 0 ? this.mapToModData(result[0]) : null;
        } catch (error) {
            console.error(`获取模组失败 [ID: ${modId}]:`, error);
            throw error;
        }
    }

    /**
     * 根据URL获取模组
     */
    public async getModByUrl(url: string): Promise<ModData | null> {
        try {
            if (!url) return null;
            const db = await getDb();
            const result = await db.select().from(mods).where(eq(mods.url, url)).limit(1);
            return result.length > 0 ? this.mapToModData(result[0]) : null;
        } catch (error) {
            console.error(`获取模组失败 [URL: ${url}]:`, error);
            throw error;
        }
    }

    /**
     * 根据平台ID和来源类型获取模组
     * @param platformId 平台模组ID
     * @param sourceType 模组来源类型: Local, Modio, Unknown
     */
    public async getModByPlatformId(platformId: number, sourceType: string): Promise<ModData | null> {
        try {
            if (platformId === undefined || platformId === null) return null;
            const db = await getDb();
            const result = await db.select().from(mods)
                .where(and(eq(mods.platformId, platformId), eq(mods.sourceType, sourceType)))
                .limit(1);
            return result.length > 0 ? this.mapToModData(result[0]) : null;
        } catch (error) {
            console.error(`获取模组失败 [Platform ID: ${platformId}, Source: ${sourceType}]:`, error);
            throw error;
        }
    }

    /**
     * 根据 nameId 和来源类型获取模组
     * @param nameId 模组名称标识符（如从 mod.io URL 解析出的名称）
     * @param sourceType 模组来源类型: Local, Modio, Unknown
     */
    public async getModByNameId(nameId: string, sourceType: string): Promise<ModData | null> {
        try {
            if (!nameId) return null;
            const db = await getDb();
            const result = await db.select().from(mods)
                .where(and(eq(mods.nameId, nameId), eq(mods.sourceType, sourceType)))
                .limit(1);
            return result.length > 0 ? this.mapToModData(result[0]) : null;
        } catch (error) {
            console.error(`获取模组失败 [Name ID: ${nameId}, Source: ${sourceType}]:`, error);
            throw error;
        }
    }

    /**
     * 添加模组
     * 写入前统一过滤 tags，避免版本号等被当成标签入库（添加 mod 窗口等所有入口生效）
     */
    public async addMod(modData: ModData): Promise<ModData | null> {
        try {
            const db = await getDb();
            const dataToInsert = {
                ...modData,
                tags: ModMapper.filterTagsForStorage(modData.tags ?? []),
            };
            const result = await db.insert(mods).values(dataToInsert).returning();
            return result.length > 0 ? this.mapToModData(result[0]) : null;
        } catch (error) {
            console.error('添加模组失败:', error);
            throw error;
        }
    }


    /**
     * 创建模组
     */
    public async createMod(modData: Omit<ModData, 'modId' | 'createdAt' | 'updatedAt'>): Promise<ModData | null> {
        try {
            const db = await getDb();
            const result = await db.insert(mods).values({
                platformId: modData.platformId,
                gameId: modData.gameId,
                nameId: modData.nameId,
                displayName: modData.displayName,
                originalName: modData.originalName || modData.displayName,
                url: modData.url || "",
                sourceType: modData.sourceType || "Unknown",
                tags: ModMapper.filterTagsForStorage(modData.tags || []),
                approvalStatus: modData.approvalStatus || "",
                dependModId: modData.dependModId || 0,
            }).returning();

            return result.length > 0 ? this.mapToModData(result[0]) : null;
        } catch (error) {
            console.error('创建模组失败:', error);
            throw error;
        }
    }

    /**
     * 更新模组
     */
    public async updateMod(modId: number, modData: Partial<Omit<ModData, 'modId' | 'createdAt' | 'updatedAt'>>): Promise<boolean> {
        try {
            const db = await getDb();
            const updateData: any = {};

            if (modData.platformId !== undefined) updateData.platformId = modData.platformId;
            if (modData.gameId !== undefined) updateData.gameId = modData.gameId;
            if (modData.nameId !== undefined) updateData.nameId = modData.nameId;
            if (modData.displayName !== undefined) updateData.displayName = modData.displayName;
            if (modData.originalName !== undefined) updateData.originalName = modData.originalName;
            if (modData.url !== undefined) updateData.url = modData.url;
            if (modData.sourceType !== undefined) updateData.sourceType = modData.sourceType;
            if (modData.tags !== undefined) updateData.tags = ModMapper.filterTagsForStorage(modData.tags);
            if (modData.approvalStatus !== undefined) updateData.approvalStatus = modData.approvalStatus;
            if (modData.dependModId !== undefined) updateData.dependModId = modData.dependModId;

            updateData.updatedAt = new Date();

            const changed = await db.update(mods).set(updateData)
                .where(eq(mods.modId, modId)).returning({id: mods.modId});
            return changed.length === 1;
        } catch (error) {
            console.error(`更新模组失败 [ID: ${modId}]:`, error);
            return false;
        }
    }

    /**
     * 删除模组（级联删除相关数据）
     */
    public async deleteMod(modId: number): Promise<boolean> {
        try {
            const db = await getDb();

            // 由于外键约束设置了CASCADE，删除模组时会自动删除相关的版本、下载、状态数据
            await db.delete(mods).where(eq(mods.modId, modId));

            return true;
        } catch (error) {
            console.error(`删除模组失败 [ID: ${modId}]:`, error);
            return false;
        }
    }

    /**
     * =============================
     * 模组版本操作
     * =============================
     */

    /**
     * 获取模组版本信息
     */
    public async getModVersion(modId: number): Promise<ModVersionData | null> {
        try {
            const db = await getDb();
            const result = await db.select().from(modVersions).where(eq(modVersions.modId, modId)).limit(1);
            return result.length > 0 ? this.mapToModVersionData(result[0]) : null;
        } catch (error) {
            console.error(`获取模组版本信息失败 [ID: ${modId}]:`, error);
            throw error;
        }
    }

    /**
     * 创建或更新模组版本信息
     */
    public async upsertModVersion(versionData: ModVersionData): Promise<boolean> {
        try {
            const db = await getDb();
            const {modId, currentVersion = "-", availableVersions = []} = versionData;
            await db.insert(modVersions).values({modId, currentVersion, availableVersions})
                .onConflictDoUpdate({target: modVersions.modId, set: {currentVersion, availableVersions, updatedAt: new Date()}});
            return true;
        } catch (error) {
            console.error(`创建或更新模组版本信息失败 [ID: ${versionData.modId}]:`, error);
            return false;
        }
    }

    /**
     * =============================
     * 模组下载操作
     * =============================
     */

    /**
     * 获取模组下载信息
     */
    public async getModDownload(modId: number): Promise<ModDownloadData | null> {
        try {
            const db = await getDb();
            const result = await db.select().from(modDownloads).where(eq(modDownloads.modId, modId)).limit(1);
            return result.length > 0 ? this.mapToModDownloadData(result[0]) : null;
        } catch (error) {
            console.error(`获取模组下载信息失败 [ID: ${modId}]:`, error);
            throw error;
        }
    }

    /**
     * 创建或更新模组下载信息
     */
    public async upsertModDownload(downloadData: ModDownloadData): Promise<boolean> {
        try {
            const db = await getDb();
            const {modId, downloadUrl, cachePath, fileSize, downloadProgress, downloadStatus} = downloadData;
            const fields = {downloadUrl, cachePath, fileSize, downloadProgress, downloadStatus};
            await db.insert(modDownloads).values({modId, ...fields})
                .onConflictDoUpdate({target: modDownloads.modId, set: {...fields, updatedAt: new Date()}});
            return true;
        } catch (error) {
            console.error(`创建或更新模组下载信息失败 [ID: ${downloadData.modId}]:`, error);
            return false;
        }
    }

    /**
     * 更新下载进度
     */
    public async updateDownloadProgress(modId: number, progress: number, status?: string): Promise<boolean> {
        try {
            const updateData: Partial<ModDownloadData> = {downloadProgress: progress};
            if (status) updateData.downloadStatus = status;

            return await this.upsertModDownload({modId, ...updateData});
        } catch (error) {
            console.error(`更新下载进度失败 [ID: ${modId}]:`, error);
            return false;
        }
    }

    /**
     * 清除所有 Modio 类型模组的缓存路径
     * 当用户更改缓存目录时调用，让系统重新下载
     */
    public async clearAllModioCachePaths(): Promise<boolean> {
        try {
            const db = await getDb();
            
            // 获取所有 Modio 类型的 mod ID
            const modioMods = await db.select({ modId: mods.modId })
                .from(mods)
                .where(eq(mods.sourceType, 'Modio'));
            
            // 批量更新这些 mod 的 cachePath 和 downloadProgress
            for (const mod of modioMods) {
                await db.update(modDownloads)
                    .set({
                        cachePath: '',
                        downloadProgress: 0,
                        downloadStatus: 'pending',
                        updatedAt: new Date(),
                    })
                    .where(eq(modDownloads.modId, mod.modId));
            }
            
            console.log(`已清除 ${modioMods.length} 个 Modio 模组的缓存路径`);
            return true;
        } catch (error) {
            console.error('清除 Modio 模组缓存路径失败:', error);
            return false;
        }
    }

    /**
     * =============================
     * 模组状态操作
     * =============================
     */

    /**
     * 获取模组状态信息
     */
    public async getModStatus(modId: number): Promise<ModStatusData | null> {
        try {
            const db = await getDb();
            const result = await db.select().from(modStatus).where(eq(modStatus.modId, modId)).limit(1);
            return result.length > 0 ? this.mapToModStatusData(result[0]) : null;
        } catch (error) {
            console.error(`获取模组状态信息失败 [ID: ${modId}]:`, error);
            throw error;
        }
    }

    /**
     * 创建或更新模组状态信息
     */
    public async upsertModStatus(statusData: ModStatusData): Promise<boolean> {
        try {
            const db = await getDb();
            const {modId, lastUpdateDate, onlineUpdateDate, isOnlineAvailable, isLocalNotFound} = statusData;
            const fields = {lastUpdateDate, onlineUpdateDate, isOnlineAvailable, isLocalNotFound};
            await db.insert(modStatus).values({modId, ...fields})
                .onConflictDoUpdate({target: modStatus.modId, set: {...fields, updatedAt: new Date()}});
            return true;
        } catch (error) {
            console.error(`创建或更新模组状态信息失败 [ID: ${statusData.modId}]:`, error);
            return false;
        }
    }

    /**
     * =============================
     * 综合操作
     * =============================
     */

    /**
     * 获取完整的模组信息（包含版本、下载、状态）
     */
    public async getCompleteModData(modId: number): Promise<CompleteModData | null> {
        try {
            const mod = await this.getModById(modId);
            if (!mod) return null;

            const [version, download, status] = await Promise.all([
                this.getModVersion(modId),
                this.getModDownload(modId),
                this.getModStatus(modId)
            ]);

            return {
                ...mod,
                version: version || undefined,
                download: download || undefined,
                status: status || undefined
            };
        } catch (error) {
            console.error(`获取完整模组信息失败 [ID: ${modId}]:`, error);
            return null;
        }
    }

    /**
     * 批量获取完整的模组信息（优化版本）
     * 批量查询 + 内存关联。调用方按配置的成员顺序组装，不能使用 SQL 返回顺序。
     */
    public async getBatchCompleteModDataOptimized(modIds: number[]): Promise<CompleteModData[]> {
        if (modIds.length === 0) return [];

        const db = await getDb();
        const [modsData, versionsData, downloadsData, statusData] = await Promise.all([
            db.select().from(mods).where(inArray(mods.modId, modIds)),
            db.select().from(modVersions).where(inArray(modVersions.modId, modIds)),
            db.select().from(modDownloads).where(inArray(modDownloads.modId, modIds)),
            db.select().from(modStatus).where(inArray(modStatus.modId, modIds))
        ]);
        const versionMap = new Map(versionsData.map(v => [v.modId, this.mapToModVersionData(v)]));
        const downloadMap = new Map(downloadsData.map(d => [d.modId, this.mapToModDownloadData(d)]));
        const statusMap = new Map(statusData.map(s => [s.modId, this.mapToModStatusData(s)]));
        return modsData.map(mod => ({
            ...this.mapToModData(mod),
            version: versionMap.get(mod.modId),
            download: downloadMap.get(mod.modId),
            status: statusMap.get(mod.modId)
        }));
    }

    /**
     * 获取模组统计信息
     */
    public async getModStats(): Promise<{
        total: number;
        bySourceType: Record<string, number>;
        byApprovalStatus: Record<string, number>;
        byGame: Record<number, number>;
    }> {
        try {
            const db = await getDb();
            const allMods = await db.select().from(mods);

            const bySourceType: Record<string, number> = {};
            const byApprovalStatus: Record<string, number> = {};
            const byGame: Record<number, number> = {};

            allMods.forEach(mod => {
                bySourceType[mod.sourceType] = (bySourceType[mod.sourceType] || 0) + 1;
                byApprovalStatus[mod.approvalStatus] = (byApprovalStatus[mod.approvalStatus] || 0) + 1;
                byGame[mod.gameId] = (byGame[mod.gameId] || 0) + 1;
            });

            return {
                total: allMods.length,
                bySourceType,
                byApprovalStatus,
                byGame
            };
        } catch (error) {
            console.error('获取模组统计信息失败:', error);
            return {total: 0, bySourceType: {}, byApprovalStatus: {}, byGame: {}};
        }
    }

    /**
     * =============================
     * 私有映射方法
     * =============================
     */

    private mapToModData(record: any): ModData {
        try {
            //console.log('Mapping record:', record);

            const modData: ModData = {
                modId: record.modId,
                platformId: record.platformId,
                gameId: record.gameId,
                nameId: record.nameId,
                displayName: record.displayName,
                originalName: record.originalName || "",
                url: record.url,
                sourceType: record.sourceType,
                approvalStatus: record.approvalStatus,
                dependModId: record.dependModId,
            };

            // Handle tags field - might be string or already parsed
            try {
                modData.tags = typeof record.tags === 'string' ? JSON.parse(record.tags) : record.tags || [];
            } catch (e) {
                console.warn('Failed to parse tags for mod:', record.modId, e);
                modData.tags = [];
            }

            // Handle timestamp fields
            try {
                modData.createdAt = record.createdAt ? new Date(record.createdAt * 1000) : new Date();
                modData.updatedAt = record.updatedAt ? new Date(record.updatedAt * 1000) : new Date();
            } catch (e) {
                console.warn('Failed to parse timestamps for mod:', record.modId, e);
                modData.createdAt = new Date();
                modData.updatedAt = new Date();
            }

            //console.log('Successfully mapped modData:', modData);
            return modData;
        } catch (error) {
            console.error('Error mapping record to ModData:', error, record);
            throw error;
        }
    }

    private mapToModVersionData(record: any): ModVersionData {
        return {
            modId: record.modId,
            currentVersion: record.currentVersion,
            availableVersions: typeof record.availableVersions === 'string'
                ? JSON.parse(record.availableVersions)
                : record.availableVersions,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
        };
    }

    private mapToModDownloadData(record: any): ModDownloadData {
        return {
            modId: record.modId,
            downloadUrl: record.downloadUrl,
            cachePath: record.cachePath,
            fileSize: record.fileSize,
            downloadProgress: record.downloadProgress,
            downloadStatus: record.downloadStatus,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
        };
    }

    private mapToModStatusData(record: any): ModStatusData {
        return {
            modId: record.modId,
            lastUpdateDate: record.lastUpdateDate,
            onlineUpdateDate: record.onlineUpdateDate,
            isOnlineAvailable: record.isOnlineAvailable,
            isLocalNotFound: record.isLocalNotFound,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
        };
    }
}