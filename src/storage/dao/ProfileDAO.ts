import {profiles, profileFolders, profileMods} from '@/storage/db/Schema';
import {eq, and, desc, sql} from 'drizzle-orm';
import {invoke} from '@tauri-apps/api/core';
import {getDb, initDb} from "@/storage/db/Client.ts";
import {StorageAPI} from "@/storage";

/**
 * 配置文件数据访问层
 * 负责配置文件、文件夹结构、模组关联等数据库操作
 */

export interface ProfileData {
    id?: number;
    name: string;
    displayName?: string;
    gameId: number;
    userId: number;
    isActive?: boolean;
    description?: string;
    lastUsedAt?: Date;
    createdAt?: Date;
    updatedAt?: Date;
}

export interface ProfileFolderData {
    id?: number;
    profileId: number;
    parentFolderId?: number;
    name: string;
    folderType?: string;
    sortOrder?: number;
    isExpanded?: boolean;
    createdAt?: Date;
    updatedAt?: Date;
}

export interface ProfileModData {
    id?: number;
    profileId: number;
    modId: number;
    parentFolderId?: number;
    sortOrder?: number;
    isEnabled?: boolean;
    syncToRoom?: boolean;
    usedVersion?: string;
    createdAt?: Date;
    updatedAt?: Date;
}

export interface ProfileTreeData {
    children: ProfileTreeRow[];
    orderedMods: ProfileModData[];
}

export type ProfileTreeRow = ProfileModData | (ProfileFolderData & {children: ProfileTreeRow[]});

export class ProfileDAO {

    /**
     * =============================
     * 配置文件基础操作
     * =============================
     */

    /**
     * 获取所有配置文件
     */
    public async getAllProfiles(): Promise<ProfileData[]> {
        try {
            const db = await getDb();
            const result = await db.select().from(profiles).orderBy(desc(profiles.lastUsedAt));
            return result.map(this.mapToProfileData);
        } catch (error) {
            console.error('获取所有配置文件失败:', error);
            throw error;
        }
    }


    /**
     * 根据ID获取配置文件
     */
    public async getProfileById(id: number): Promise<ProfileData | null> {
        try {
            const db = await getDb();
            const result = await db.select().from(profiles).where(eq(profiles.id, id)).limit(1);
            return result.length > 0 ? this.mapToProfileData(result[0]) : null;
        } catch (error) {
            console.error(`获取配置文件失败 [ID: ${id}]:`, error);
            throw error;
        }
    }

    /**
     * 根据名称获取配置文件
     */
    public async getProfileByName(name: string, gameId: number, userId: number): Promise<ProfileData | null> {
        try {
            const db = await getDb();
            const result = await db.select().from(profiles)
                .where(and(
                    eq(profiles.name, name),
                    eq(profiles.gameId, gameId),
                    eq(profiles.userId, userId)
                )).limit(1);
            return result.length > 0 ? this.mapToProfileData(result[0]) : null;
        } catch (error) {
            console.error(`获取配置文件失败 [Name: ${name}]:`, error);
            throw error;
        }
    }

    /**
     * 根据用户和游戏获取配置文件
     */
    public async getProfilesByUserAndGame(userId: number, gameId: number): Promise<ProfileData[]> {
        try {
            const db = await getDb();
            const result = await db.select().from(profiles)
                .where(and(eq(profiles.userId, userId), eq(profiles.gameId, gameId)))
                .orderBy(desc(profiles.lastUsedAt));
            return result.map(this.mapToProfileData);
        } catch (error) {
            console.error(`根据用户和游戏获取配置文件失败 [用户ID: ${userId}, 游戏ID: ${gameId}]:`, error);
            throw error;
        }
    }

    /**
     * 获取活跃的配置文件（自动获取当前活跃用户和游戏）
     */
    public async getActiveProfile(): Promise<ProfileData | null> {
        try {
            const db = await getDb();

            // 获取当前活跃的用户和游戏
            const games = await StorageAPI.getGames();
            const users = await StorageAPI.getUsers();

            const activeGame = await games.getActiveGame();
            const activeUser = await users.getActiveUser();

            if (!activeGame || !activeUser) {
                console.warn('无法获取活跃的游戏或用户');
                return null;
            }

            const result = await db.select().from(profiles)
                .where(and(
                    eq(profiles.userId, activeUser.id!),
                    eq(profiles.gameId, activeGame.id!),
                    eq(profiles.isActive, true)
                ))
                .limit(1);
            return result.length > 0 ? this.mapToProfileData(result[0]) : null;
        } catch (error) {
            console.error('获取活跃配置文件失败:', error);
            throw error;
        }
    }

    /**
     * 获取活跃的配置文件（指定用户和游戏）
     */
    public async getActiveProfileByUserAndGame(userId: number, gameId: number): Promise<ProfileData | null> {
        try {
            const db = await getDb();

            const result = await db.select().from(profiles)
                .where(and(
                    eq(profiles.userId, userId),
                    eq(profiles.gameId, gameId),
                    eq(profiles.isActive, true)
                ))
                .limit(1);
            return result.length > 0 ? this.mapToProfileData(result[0]) : null;
        } catch (error) {
            console.error(`获取活跃配置文件失败 [用户ID: ${userId}, 游戏ID: ${gameId}]:`, error);
            throw error;
        }
    }

    /**
     * 创建配置文件
     * Note: Creating default folders is now handled by ProfileViewModel
     */
    public async createProfile(profileData: Omit<ProfileData, 'id' | 'createdAt' | 'updatedAt'>): Promise<ProfileData | null> {
        try {
            // 检查配置文件是否已存在
            const existingProfile = await this.getProfileByName(profileData.name, profileData.gameId, profileData.userId);
            if (existingProfile) {
                console.log(`配置文件 ${profileData.name} 已存在，返回现有配置文件`);
                return existingProfile;
            }

            const db = await getDb();
            const displayName = profileData.displayName != null && profileData.displayName !== ''
                ? profileData.displayName
                : profileData.name.charAt(0).toUpperCase() + profileData.name.slice(1);
            const result = await db.insert(profiles).values({
                name: profileData.name,
                displayName,
                gameId: profileData.gameId,
                userId: profileData.userId,
                isActive: profileData.isActive ?? false,
            }).returning();

            const newProfile = result.length > 0 ? this.mapToProfileData(result[0]) : null;

            // Note: Default folder creation is now the responsibility of the caller (ProfileViewModel)
            // This keeps the DAO layer focused on data access only

            return newProfile;
        } catch (error) {
            console.error('创建配置文件失败:', error);
            throw error;
        }
    }

    /**
     * 更新配置文件
     */
    public async updateProfile(id: number, profileData: Partial<Omit<ProfileData, 'id' | 'createdAt' | 'updatedAt'>>): Promise<boolean> {
        try {
            const db = await getDb();
            const updateData: any = {};

            if (profileData.name !== undefined) updateData.name = profileData.name;
            if (profileData.gameId !== undefined) updateData.gameId = profileData.gameId;
            if (profileData.userId !== undefined) updateData.userId = profileData.userId;
            if (profileData.isActive !== undefined) updateData.isActive = profileData.isActive;

            updateData.updatedAt = new Date();

            const updated = await db.update(profiles)
                .set(updateData)
                .where(eq(profiles.id, id))
                .returning({id: profiles.id});
            return updated.length === 1;
        } catch (error) {
            console.error(`更新配置文件失败 [ID: ${id}]:`, error);
            return false;
        }
    }

    /**
     * 删除配置文件（级联删除相关数据）
     */
    public async deleteProfile(id: number): Promise<boolean> {
        try {
            const db = await getDb();

            // 由于外键约束设置了CASCADE，删除配置文件时会自动删除相关的文件夹和模组关联
            const deleted = await db.delete(profiles).where(eq(profiles.id, id)).returning({id: profiles.id});
            return deleted.length === 1;
        } catch (error) {
            console.error(`删除配置文件失败 [ID: ${id}]:`, error);
            return false;
        }
    }

    /**
     * 激活配置文件（同时取消其他配置文件的激活状态）
     */
    public async activateProfile(id: number): Promise<boolean> {
        try {
            const db = await getDb();
            const profile = await this.getProfileById(id);
            if (!profile) return false;

            // A drag must see either the old or new active profile, never a gap between them.
            const updated = await db.update(profiles)
                .set({
                    isActive: sql`${profiles.id} = ${id}`,
                    lastUsedAt: sql`CASE WHEN ${profiles.id} = ${id} THEN unixepoch() ELSE ${profiles.lastUsedAt} END`,
                    updatedAt: new Date()
                })
                .where(and(
                    eq(profiles.userId, profile.userId),
                    eq(profiles.gameId, profile.gameId),
                    sql`EXISTS (SELECT 1 FROM profiles WHERE id = ${id})`
                )).returning({id: profiles.id});
            return updated.some(row => row.id === id);
        } catch (error) {
            console.error(`激活配置文件失败 [ID: ${id}]:`, error);
            return false;
        }
    }

    /**
     * =============================
     * 配置文件文件夹操作
     * =============================
     */

    /**
     * 获取配置文件的所有文件夹
     */
    public async getProfileFolders(profileId: number): Promise<ProfileFolderData[]> {
        try {
            const db = await getDb();
            const result = await db.select().from(profileFolders)
                .where(eq(profileFolders.profileId, profileId))
                .orderBy(profileFolders.sortOrder, profileFolders.id);
            return result.map(this.mapToProfileFolderData);
        } catch (error) {
            console.error(`获取配置文件文件夹失败 [配置ID: ${profileId}]:`, error);
            throw error;
        }
    }

    /**
     * 创建文件夹
     */
    public async createFolder(folderData: Omit<ProfileFolderData, 'id' | 'createdAt' | 'updatedAt'>): Promise<ProfileFolderData | null> {
        try {
            const db = await getDb();
            const result = await db.insert(profileFolders).values({
                profileId: folderData.profileId,
                parentFolderId: folderData.parentFolderId || null,
                name: folderData.name,
                folderType: folderData.folderType || "custom",
                sortOrder: folderData.sortOrder || 0,
                isExpanded: folderData.isExpanded ?? true,
            }).returning() as any;

            return result.length > 0 ? this.mapToProfileFolderData(result[0]) : null;
        } catch (error) {
            console.error('创建文件夹失败:', error);
            throw error;
        }
    }

    /** 展开状态仅影响视图，不修改分组内容时间或操作其他配置的同名分组。 */
    public async setFolderExpanded(profileId: number, folderId: number, expanded: boolean): Promise<void> {
        const db = await initDb();
        await db.execute(
            'UPDATE profile_folders SET is_expanded = ?3 WHERE profile_id = ?1 AND id = ?2',
            [profileId, folderId, Number(expanded)]
        );
    }

    /**
     * 更新文件夹
     */
    public async updateFolder(id: number, folderData: Partial<Omit<ProfileFolderData, 'id' | 'createdAt' | 'updatedAt'>>): Promise<boolean> {
        try {
            const db = await getDb();
            const updateData: any = {};

            if (folderData.parentFolderId !== undefined) updateData.parentFolderId = folderData.parentFolderId;
            if (folderData.name !== undefined) updateData.name = folderData.name;
            if (folderData.folderType !== undefined) updateData.folderType = folderData.folderType;
            if (folderData.sortOrder !== undefined) updateData.sortOrder = folderData.sortOrder;
            if (folderData.isExpanded !== undefined) updateData.isExpanded = folderData.isExpanded;

            updateData.updatedAt = new Date();

            const updated = await db.update(profileFolders)
                .set(updateData)
                .where(eq(profileFolders.id, id))
                .returning({id: profileFolders.id});
            return updated.length === 1;
        } catch (error) {
            console.error(`更新文件夹失败 [ID: ${id}]:`, error);
            return false;
        }
    }

    /**
     * 删除文件夹（包括子文件夹和相关的模组）
     */
    public async deleteFolder(profileId: number, folderId: number): Promise<void> {
        await invoke('delete_profile_group', {profileId, folderId});
    }

    /**
     * =============================
     * 配置文件模组关联操作
     * =============================
     */

    /**
     * 获取配置文件的所有模组关联
     */
    public async getProfileMods(profileId: number): Promise<ProfileModData[]> {
        return (await this.getProfileTree(profileId)).orderedMods;
    }

    public async getProfileMod(profileId: number, modId: number): Promise<ProfileModData | null> {
        try {
            const db = await getDb();
            const result = await db.select().from(profileMods)
                .where(and(
                    eq(profileMods.profileId, profileId),
                    eq(profileMods.modId, modId)
                ))
                .limit(1);
            return result.length > 0 ? this.mapToProfileModData(result[0]) : null;
        } catch (error) {
            console.error(`获取配置文件模组关联失败 [配置ID: ${profileId}, 模组ID: ${modId}]:`, error);
            throw error;
        }
    }

    /**
     * 添加模组到配置文件（如果已存在则更新）
     */
    public async addModToProfile(modData: Omit<ProfileModData, 'id' | 'createdAt' | 'updatedAt'>): Promise<ProfileModData | null> {
        try {
            const db = await getDb();
            const result = await db.insert(profileMods).values({
                profileId: modData.profileId,
                modId: modData.modId,
                parentFolderId: modData.parentFolderId || null,
                sortOrder: modData.sortOrder || 0,
                isEnabled: modData.isEnabled ?? true,
                syncToRoom: modData.syncToRoom ?? false,
                usedVersion: modData.usedVersion || "",
            }).onConflictDoUpdate({
                target: [profileMods.profileId, profileMods.modId],
                set: {
                    parentFolderId: modData.parentFolderId || null,
                    sortOrder: modData.sortOrder || 0,
                    isEnabled: modData.isEnabled ?? true,
                    syncToRoom: modData.syncToRoom,
                    usedVersion: modData.usedVersion || "",
                    updatedAt: new Date(),
                }
            }).returning();

            return result.length > 0 ? this.mapToProfileModData(result[0]) : null;
        } catch (error) {
            console.error('addModToProfile 失败:', error);
            throw error;
        }
    }

    /** 单项和批量共用关联主键。成员已被移除时整批不写，避免只回滚了界面。 */
    public async setModsEnabled(profileId: number, profileModIds: number[], enabled: boolean): Promise<boolean> {
        if (!profileModIds.length) return false;
        const db = await initDb();
        const result = await db.execute(`
            WITH targets AS (
                SELECT id FROM profile_mods
                WHERE profile_id = ?1 AND id IN (SELECT value FROM json_each(?2))
            )
            UPDATE profile_mods SET is_enabled = ?3, updated_at = unixepoch()
            WHERE id IN (SELECT id FROM targets) AND (SELECT count(*) FROM targets) = ?4
        `, [profileId, JSON.stringify(profileModIds), Number(enabled), profileModIds.length]);
        return result.rowsAffected === profileModIds.length;
    }

    /**
     * 更新配置文件中的模组设置
     */
    public async updateProfileMod(id: number, modData: Partial<Omit<ProfileModData, 'id' | 'createdAt' | 'updatedAt'>>): Promise<boolean> {
        try {
            const db = await getDb();
            const updateData: any = {};

            if (modData.parentFolderId !== undefined) updateData.parentFolderId = modData.parentFolderId;
            if (modData.sortOrder !== undefined) updateData.sortOrder = modData.sortOrder;
            if (modData.isEnabled !== undefined) updateData.isEnabled = modData.isEnabled;
            if (modData.syncToRoom !== undefined) updateData.syncToRoom = modData.syncToRoom;
            if (modData.usedVersion !== undefined) updateData.usedVersion = modData.usedVersion;

            updateData.updatedAt = new Date();

            const updated = await db.update(profileMods)
                .set(updateData)
                .where(eq(profileMods.id, id))
                .returning({id: profileMods.id});
            return updated.length === 1;
        } catch (error) {
            console.error(`更新配置文件模组设置失败 [ID: ${id}]:`, error);
            return false;
        }
    }

    /** 删除也要核对整个集合：成员已被移走时，不能只删剩下的几项。 */
    public async removeModsFromProfile(profileId: number, modIds: number[]): Promise<boolean> {
        const db = await initDb();
        const result = await db.execute(`
            WITH targets AS MATERIALIZED (
                SELECT id FROM profile_mods WHERE profile_id=?1 AND mod_id IN (SELECT value FROM json_each(?2))
            )
            DELETE FROM profile_mods WHERE id IN (SELECT id FROM targets) AND (SELECT count(*) FROM targets)=?3
        `, [profileId, JSON.stringify(modIds), modIds.length]);
        return result.rowsAffected === modIds.length;
    }

    /**
     * =============================
     * 综合操作
     * =============================
     */

    // One SQLite statement gives the tree a single snapshot, even if the add
    // window or a drag commits while this window is refreshing.
    public async getProfileTree(profileId: number): Promise<ProfileTreeData> {
        const db = await initDb();
        type Row = {
            id: number; parentId: number | null; sortOrder: number;
            created: number; updated: number;
        } & (
            | {kind: 0; name: string; folderType: string; expanded: number}
            | {kind: 1; modId: number; enabled: number; sync: number; version: string}
        );
        const rows = await db.select<Row[]>(`
            SELECT 0 AS kind, id, parent_folder_id AS parentId, sort_order AS sortOrder,
                   created_at AS created, updated_at AS updated, name, folder_type AS folderType,
                   is_expanded AS expanded, NULL AS modId, NULL AS enabled, NULL AS sync, NULL AS version
            FROM profile_folders WHERE profile_id = ?1
            UNION ALL
            SELECT 1, id, parent_folder_id, sort_order, created_at, updated_at, NULL, NULL,
                   NULL, mod_id, is_enabled, sync_to_room, used_version
            FROM profile_mods WHERE profile_id = ?1
            ORDER BY sortOrder, kind, id`, [profileId]);

        const folderIds = new Set(rows.filter(row => row.kind === 0).map(row => row.id));
        const children = new Map<number | null, Row[]>();
        for (const row of rows) {
            // Pre-migration libraries can have orphans. Display them at root,
            // without rewriting or deleting any of those records during a read.
            const parent = folderIds.has(row.parentId) ? row.parentId : null;
            const siblings = children.get(parent);
            if (siblings) siblings.push(row);
            else children.set(parent, [row]);
        }

        const orderedMods: ProfileModData[] = [];
        const build = (parent: number | null): ProfileTreeRow[] => {
            const nodes: ProfileTreeRow[] = [];
            const siblings = children.get(parent) ?? [];
            children.delete(parent);
            for (const row of siblings) {
                const fields = {
                    id: row.id, profileId, parentFolderId: parent, sortOrder: row.sortOrder,
                    createdAt: new Date(row.created * 1000), updatedAt: new Date(row.updated * 1000),
                };
                if (row.kind === 0) {
                    nodes.push({...fields, name: row.name, folderType: row.folderType,
                        isExpanded: !!row.expanded, children: build(row.id)});
                } else {
                    const item = {...fields, modId: row.modId, isEnabled: !!row.enabled,
                        syncToRoom: !!row.sync, usedVersion: row.version};
                    nodes.push(item);
                    orderedMods.push(item);
                }
            }
            return nodes;
        };
        const root = build(null);
        if (children.size) throw new Error(`Profile ${profileId}: cyclic folder hierarchy`);
        return {children: root, orderedMods};
    }


    /**
     * =============================
     * 私有映射方法
     * =============================
     */

    private mapToProfileData(record: any): ProfileData {
        return {
            id: record.id,
            name: record.name,
            displayName: record.displayName,
            gameId: record.gameId,
            userId: record.userId,
            isActive: record.isActive,
            description: record.description,
            lastUsedAt: record.lastUsedAt,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
        };
    }

    private mapToProfileFolderData(record: any): ProfileFolderData {
        return {
            id: record.id,
            profileId: record.profileId,
            parentFolderId: record.parentFolderId,
            name: record.name,
            folderType: record.folderType,
            sortOrder: record.sortOrder,
            isExpanded: record.isExpanded,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
        };
    }

    private mapToProfileModData(record: any): ProfileModData {
        return {
            id: record.id,
            profileId: record.profileId,
            modId: record.modId,
            parentFolderId: record.parentFolderId,
            sortOrder: record.sortOrder,
            isEnabled: record.isEnabled,
            syncToRoom: record.syncToRoom,
            usedVersion: record.usedVersion,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
        };
    }
}
