import { StorageAPI } from "@/storage";
import { CacheApi } from "@/apis/CacheApi";

export class AppService {
    /**
     * 获取指定平台的 OAuth；未指定用户时读取当前活跃用户。
     * @param platform 平台名称 (如 'mod.io', 'mintcat' 等)
     */
    public async getOAuthByPlatform(platform: string, userId?: number) {
        const auths = await StorageAPI.getOAuths();
        if (userId !== undefined) return auths.getOAuthByUidAndPlatform(userId, platform);
        return await auths.getActiveUserOAuthByPlatform(platform);
    }

    /**
     * 仅为打开设置时的活跃用户保存 OAuth，避免延迟写入跨账号。
     * @param userId 用户ID
     * @param platform 平台名称
     * @param oauth OAuth令牌
     */
    public async setOAuth(userId: number, platform: string, oauth: string): Promise<void> {
        if (!userId || (await this.getActiveUser())?.id !== userId) {
            throw new Error('Active user changed');
        }
        const oauths = await StorageAPI.getOAuths();
        if (!await oauths.upsertOAuth(userId, platform, oauth)) {
            throw new Error(`Failed to save ${platform} credentials`);
        }
    }

    public async getCachePath(): Promise<string> {
        const settings = await StorageAPI.getSettings();
        return await settings.getCachePath();
    }

    public async setCachePath(path: string): Promise<void> {
        const settings = await StorageAPI.getSettings();
        await settings.setCachePath(path);
        CacheApi.clearCache();
    }

    public async getConfigPath(): Promise<string> {
        const settings = await StorageAPI.getSettings();
        return await settings.getConfigPath();
    }

    public async setConfigPath(path: string): Promise<void> {
        const settings = await StorageAPI.getSettings();
        await settings.setConfigPath(path);
    }

    public async getLanguage(): Promise<string> {
        const settings = await StorageAPI.getSettings();
        return await settings.getLanguage();
    }

    public async setLanguage(language: string): Promise<void> {
        const settings = await StorageAPI.getSettings();
        await settings.setLanguage(language);
    }

    public async getGuiTheme(): Promise<string> {
        const settings = await StorageAPI.getSettings();
        return await settings.getGuiTheme();
    }

    public async setGuiTheme(guiTheme: string): Promise<void> {
        const settings = await StorageAPI.getSettings();
        await settings.setGuiTheme(guiTheme);
    }

    public async getAppVersion(): Promise<string> {
        const settings = await StorageAPI.getSettings();
        return await settings.getAppVersion();
    }

    public async setAppVersion(version: string): Promise<void> {
        const settings = await StorageAPI.getSettings();
        await settings.setAppVersion(version);
    }

    public async getActiveUser() {
        const user = await StorageAPI.getUsers();
        return await user.getActiveUser();
    }

    public async getActiveGame() {
        const game = await StorageAPI.getGames();
        return await game.getActiveGame();
    }
}
