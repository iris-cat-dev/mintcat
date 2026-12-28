import {message} from "antd";
import {t} from "i18next";
import { ProfileService } from "@/services/ProfileService";
import { IoC } from "@/core/IoC";

/**
 * ProfileViewModel manages profile-level operations
 * Delegates business logic to ProfileService
 * Simplified version after refactoring
 *
 * Note: ProfileService 通过 IoC 单例管理，使用懒加载获取
 */
export class ProfileViewModel {
    private _profileService: ProfileService | null = null;

    constructor() {
    }

    /**
     * 获取 ProfileService 单例（懒加载）
     */
    public async getProfileService(): Promise<ProfileService> {
        if (!this._profileService) {
            this._profileService = await IoC.get(ProfileService);
        }
        return this._profileService;
    }

    // ====================================
    // DB-backed profile accessors
    // Delegated to ProfileService
    // ====================================

    public async getProfileList(): Promise<string[]> {
        const profileService = await this.getProfileService();
        return await profileService.getProfileList();
    }

    // ====================================
    // Profile CRUD Operations
    // Delegated to ProfileService
    // ====================================

    public async addProfile(name: string): Promise<void> {
        const profileService = await this.getProfileService();
        const profileList = await profileService.getProfileList();
        const isFirstProfile = profileList.length === 0;

        if (profileList.some(p => p === name)) {
            message.error(t("Profile Already Exists"));
            return;
        }

        const {gameId, userId} = await profileService.getActiveProfileData();
        await profileService.createProfile({
            name,
            displayName: name,
            gameId,
            userId,
            isActive: isFirstProfile
        });

    }

    public async removeProfile(name: string): Promise<void> {
        const profileService = await this.getProfileService();
        const profileList = await profileService.getProfileList();

        if (profileList.length <= 1) {
            message.error(t("profile.mustKeepAtLeastOne"));
            return;
        }

        const targetProfile = await profileService.getProfileByName(name);

        if (!targetProfile || !targetProfile.id) {
            message.error(t("Profile not found"));
            return;
        }

        const activeProfile = await profileService.getActiveProfileData();
        const wasActive = activeProfile.name === name;

        await profileService.deleteProfile(targetProfile.id);

        if (wasActive) {
            const remainingProfiles = profileList.filter(p => p !== name);
            if (remainingProfiles.length > 0) {
                await profileService.setActiveProfile(remainingProfiles[0]);
            }
        }

    }

    public async renameProfile(oldName: string, newName: string): Promise<void> {
        const profileService = await this.getProfileService();
        const profileList = await profileService.getProfileList();

        if (profileList.some(p => p === newName)) {
            message.error(t("Profile Already Exists"));
            return;
        }

        const profileData = await profileService.getActiveProfileData();
        if (profileData.name === oldName) {
            await profileService.renameProfile(profileData.id!, newName);
        }

    }

    public async copyProfile(sourceName: string, newName: string): Promise<void> {
        const profileService = await this.getProfileService();
        const profileList = await profileService.getProfileList();

        if (profileList.some(p => p === newName)) {
            message.error(t("Profile Already Exists"));
            return;
        }

        const sourceProfile = await profileService.getProfileByName(sourceName);

        if (!sourceProfile || !sourceProfile.id) {
            message.error(t("Source profile not found"));
            return;
        }

        try {
            await profileService.getTreeService().copyProfile(sourceProfile.id, newName);
        } catch (error) {
            console.error('[ProfileViewModel] Failed to copy profile:', error);
            message.error(t("Copy Failed"));
        }
    }

}
