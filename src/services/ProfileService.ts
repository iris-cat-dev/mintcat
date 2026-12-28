import { StorageAPI } from '@/storage';
import type { ProfileDAO, ProfileData } from '@/storage/dao/ProfileDAO';
import { ProfileTreeService } from './ProfileTreeService';

/**
 * ProfileService
 * 负责 Profile 的业务逻辑（不涉及树结构细节）
 * 处理 Profile CRUD 和状态管理
 *
 * Note: 此服务通过 IoC 作为单例管理，使用 await IoC.get(ProfileService) 获取实例
 */
export class ProfileService {
    private readonly lastUpdate = new Map<number, number>();
    private treeService: ProfileTreeService;

    // 锁机制：防止并发调用 ensureActiveProfile 导致重复创建 profile
    private ensureProfileLock: Promise<ProfileData> | null = null;

    constructor() {
        this.treeService = new ProfileTreeService();
    }

    // ====================================
    // Profile 查询和状态管理
    // ====================================

    /**
     * 确保有活跃的 profile，如果没有则创建
     * Migrated from ProfileViewModel.ensureActiveProfile
     *
     * 使用锁机制防止并发调用导致重复创建 profile
     */
    public async ensureActiveProfile(profileDAO?: ProfileDAO): Promise<ProfileData> {
        // 如果已有进行中的操作，等待它完成并返回结果
        if (this.ensureProfileLock) {
            return this.ensureProfileLock;
        }

        // 创建新的锁并执行实际逻辑
        this.ensureProfileLock = this._doEnsureActiveProfile(profileDAO);
        try {
            return await this.ensureProfileLock;
        } finally {
            this.ensureProfileLock = null;
        }
    }

    /**
     * 实际执行 ensureActiveProfile 逻辑（内部方法）
     */
    private async _doEnsureActiveProfile(profileDAO?: ProfileDAO): Promise<ProfileData> {
        const dao = profileDAO ?? await StorageAPI.getProfiles();
        const games = await StorageAPI.getGames();
        const users = await StorageAPI.getUsers();

        const activeGame = await games.getActiveGame();
        const activeUser = await users.getActiveUser();

        if (!activeGame || !activeUser) {
            throw new Error("[ProfileService] No active game or user");
        }

        // 只获取当前游戏和用户的 profile
        let profileList = await dao.getProfilesByUserAndGame(activeUser.id!, activeGame.id!);

        if (profileList.length === 0) {
            const created = await this.createDefaultProfile(dao, activeGame.id!, activeUser.id!);
            if (created) {
                profileList = [created];
            }
        }

        let activeProfile = profileList.find(p => p.isActive);
        if (!activeProfile && profileList.length > 0) {
            const first = profileList[0];
            await dao.updateProfile(first.id!, { isActive: true });
            activeProfile = { ...first, isActive: true };
        }

        if (!activeProfile) {
            throw new Error("[ProfileService] No profile available");
        }

        return activeProfile;
    }

    /**
     * 获取当前活跃游戏的所有 profile 的名称列表
     */
    public async getProfileList(): Promise<string[]> {
        // 先确保有活跃的 profile（使用锁机制防止并发创建）
        await this.ensureActiveProfile();

        const profiles = await StorageAPI.getProfiles();
        const games = await StorageAPI.getGames();
        const users = await StorageAPI.getUsers();

        const activeGame = await games.getActiveGame();
        const activeUser = await users.getActiveUser();

        if (!activeGame || !activeUser) {
            return [];
        }

        // 只获取当前游戏和用户的 profile
        const profileData = await profiles.getProfilesByUserAndGame(activeUser.id!, activeGame.id!);

        return profileData.map(p => p.name);
    }

    /**
     * 获取活跃 profile 的数据
     */
    public async getActiveProfileData(): Promise<ProfileData> {
        return this.ensureActiveProfile();
    }

    /**
     * 仅在当前用户和游戏下切换配置，同名的其他游戏配置不受影响。
     */
    public async setActiveProfile(profileName: string): Promise<void> {
        const targetProfile = await this.getProfileByName(profileName);
        if (!targetProfile) throw new Error(`Profile not found: ${profileName}`);
        const profiles = await StorageAPI.getProfiles();
        if (!await profiles.activateProfile(targetProfile.id!)) {
            throw new Error(`Failed to activate profile: ${profileName}`);
        }
    }

    // ====================================
    // Profile CRUD 操作
    // ====================================

    /**
     * 创建新 profile
     * @param data Profile 数据
     */
    public async createProfile(data: Omit<ProfileData, 'id' | 'createdAt' | 'updatedAt'>): Promise<ProfileData | null> {
        const profiles = await StorageAPI.getProfiles();
        const newProfile = await profiles.createProfile(data);

        // 为新 profile 创建"默认分组"文件夹
        if (newProfile?.id) {
            await profiles.createFolder({
                profileId: newProfile.id,
                name: '默认分组',
                folderType: 'custom',
                sortOrder: 0,
                isExpanded: true,
            });
        }

        return newProfile;
    }

    public async getProfileByName(name: string): Promise<ProfileData | null> {
        const active = await this.ensureActiveProfile();
        const profiles = await StorageAPI.getProfiles();
        return profiles.getProfileByName(name, active.gameId, active.userId);
    }

    /**
     * 删除 profile
     */
    public async deleteProfile(profileId: number): Promise<boolean> {
        const profiles = await StorageAPI.getProfiles();
        return await profiles.deleteProfile(profileId);
    }

    /**
     * 重命名 profile
     */
    public async renameProfile(profileId: number, newName: string): Promise<boolean> {
        const profiles = await StorageAPI.getProfiles();
        return await profiles.updateProfile(profileId, { name: newName });
    }

    public getLastUpdate(profileId: number): number {
        return this.lastUpdate.get(profileId) ?? 0;
    }

    public setLastUpdate(profileId: number, timestamp: number): void {
        this.lastUpdate.set(profileId, timestamp);
    }

    // ====================================
    // Private 辅助方法
    // ====================================

    /**
     * 创建默认 profile
     */
    private async createDefaultProfile(profileDAO: ProfileDAO, gameId: number, userId: number): Promise<ProfileData | null> {
        const newProfile = await profileDAO.createProfile({
            name: "default",
            displayName: "default",
            gameId: gameId,
            userId: userId,
            isActive: true
        });

        // 为默认 profile 创建"默认分组"文件夹
        if (newProfile?.id) {
            await profileDAO.createFolder({
                profileId: newProfile.id,
                name: '默认分组',
                folderType: 'custom',
                sortOrder: 0,
                isExpanded: true,
            });
        }

        return newProfile;
    }

    /**
     * 获取 ProfileTreeService 实例（供 ViewModel 使用）
     */
    public getTreeService(): ProfileTreeService {
        return this.treeService;
    }
}
