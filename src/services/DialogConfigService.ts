import { stat, remove } from "@tauri-apps/plugin-fs";
import { configDir, dataDir, join } from "@tauri-apps/api/path";
import { openPath } from "@tauri-apps/plugin-opener";
import { MigrationBase } from "@/storage/migration";
import { ConfigMigrationV2 } from "@/storage/migration/ConfigMigrationV2";
import { ConfigMigrationV3 } from "@/storage/migration/ConfigMigrationV3";
import { ConfigMigrationV4 } from "@/storage/migration/ConfigMigrationV4";
import type { ConfigDataType } from "@/storage/DataType";

export class DialogConfigService {
    public async getExistingConfigList() {
        const configs: ConfigDataType[] = [];
        const bases = new Set([await configDir(), await dataDir()]);
        const current = await join(await configDir(), "com.mint.cat", "mintcat.sqlite");
        for (const base of bases) {
            for (const [version, relative] of [
                ["1.0", "work.mintcat.vnext/config/library.sqlite"],
                ["1.0", "work.mintcat.vnext/vnext/config/library.sqlite"],
                ["0.5 / 0.6", "com.mint.cat/mintcat.sqlite"],
            ]) {
                const path = await join(base, relative);
                if (path === current) continue;
                const info = await stat(path).catch(() => null);
                if (info?.isFile) configs.push({version, path, saveTime: info.mtime?.toISOString() ?? ""});
            }
        }
        return configs.concat(await MigrationBase.getExistingConfigList());
    }

    public async deleteConfigPath(path: string): Promise<void> {
        await remove(path, { recursive: true });
    }

    public async openPath(path: string): Promise<void> {
        await openPath(path);
    }

    public async importConfig(config: ConfigDataType): Promise<boolean> {
        switch (config.version) {
            case "0.4": return new ConfigMigrationV4().migrate();
            case "0.3": return new ConfigMigrationV3().migrate();
            case "0.2": return new ConfigMigrationV2().migrate();
            default: throw new Error("Unsupported JSON configuration");
        }
    }
}
