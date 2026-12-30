/** 业务接口固定在 API 站点；资源节点只负责更新清单和清单中的相对路径。 */
const API_ORIGIN = 'https://api.mintcat.work';
const BACKUPS = `${API_ORIGIN}/v1/backups`;

export const MintCatApiUrls = {
    auth: {
        validateAccessToken: () => `${API_ORIGIN}/v1/validate-access-token`,
    },
    cloudBackup: {
        list: () => BACKUPS,
        byId: (backupId: string) => `${BACKUPS}/${encodeURIComponent(backupId)}`,
        download: (backupId: string) => `${BACKUPS}/${encodeURIComponent(backupId)}/download`,
    },
} as const;
