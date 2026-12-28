import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { IoC } from '@/core/IoC.ts';
import { StorageAPI } from '@/storage';
import { AppViewModel } from '@/AppViewModel';
import {
    getMintcatApiOriginLanguageFallback,
    getMintcatOriginByPresetId,
    isMintcatApiOriginId,
    normalizeMintcatApiOrigin,
    setMintcatApiResolvedOrigin,
} from '@/apis/mintcat/urls';
import {
    NETWORK_SERVER_AUTO_ORIGIN_KEY,
    NETWORK_SERVER_MODE_KEY,
    type MintcatServerMode,
    probeOrigin,
    refreshAutoMintcatApiRoutingInBackground,
} from '@/apis/mintcat/routing';
import { resetDb } from '@/storage/db/Client';
import { setMintcatProxyModeResolved } from '@/services/network';
import { initializeTaskSystem } from '@/tasks';

/**
 * Application initialization phases
 */
export enum InitPhase {
    NotStarted = 'not_started',
    Database = 'database',
    CoreViewModel = 'core_viewmodel',
    TaskSystem = 'task_system',
    Complete = 'complete',
    Failed = 'failed'
}

/**
 * Central application initialization manager
 * Ensures correct startup sequence across all windows
 *
 * @example
 * ```typescript
 * // In main window
 * await AppInitializer.initializeCore();
 *
 * // In secondary window
 * if (!AppInitializer.isCoreReady()) {
 *     await AppInitializer.initializeCore(); // Safe to call multiple times
 * }
 * ```
 */
export class AppInitializer {
    private static currentPhase: InitPhase = InitPhase.NotStarted;
    private static initialization?: Promise<void>;

    /** 同一窗口共享进行中的初始化；失败后允许下一次显式调用重试。 */
    static initializeCore(): Promise<void> {
        return this.initialization ??= this.run();
    }

    private static async run(): Promise<void> {
        try {
            // Phase 1: Database
            this.currentPhase = InitPhase.Database;
            console.log('[AppInitializer] Initializing database...');
            await IoC.get(StorageAPI);

            // 应用网络代理设置（使后端下载等请求可走 Clash 等代理）
            await this.applyNetworkProxy();
            await this.applyMintcatProxyMode();

            await this.initApiServerRouting();

            // Phase 2: Core ViewModel
            this.currentPhase = InitPhase.CoreViewModel;
            console.log('[AppInitializer] Initializing AppViewModel...');
            await IoC.get(AppViewModel);

            if (getCurrentWindow().label === 'main') {
                this.currentPhase = InitPhase.TaskSystem;
                await initializeTaskSystem();
            }

            this.currentPhase = InitPhase.Complete;
            console.log('[AppInitializer] Core initialization complete');
        } catch (error) {
            // IoC 自动移除失败的实例；只需释放数据库客户端缓存的失败 Promise。
            if (!IoC.isReady(StorageAPI)) resetDb();
            this.currentPhase = InitPhase.Failed;
            this.initialization = undefined;
            console.error('[AppInitializer] Initialization failed:', error);
            if (error instanceof Error) throw error;
            const message = error && typeof error === 'object' && 'message' in error ? error.message : error;
            throw new Error(String(message));
        }
    }

    /**
     * Get current initialization phase
     *
     * @returns Current initialization phase
     *
     * @example
     * ```typescript
     * const phase = AppInitializer.getPhase();
     * if (phase === InitPhase.Complete) {
     *     // App is ready
     * }
     * ```
     */
    static getPhase(): InitPhase {
        return this.currentPhase;
    }

    /**
     * Check if core is ready
     *
     * @returns True if initialization is complete
     *
     * @example
     * ```typescript
     * if (AppInitializer.isCoreReady()) {
     *     // Safe to use AppViewModel and database
     * }
     * ```
     */
    static isCoreReady(): boolean {
        return this.currentPhase === InitPhase.Complete;
    }

    /**
     * 从 settings 读取 network.proxy 并同步到后端，使下载等请求走 Clash 等代理。
     */
    private static async applyNetworkProxy(): Promise<void> {
        try {
            const settings = await StorageAPI.getSettings();
            const raw = await settings.getNetworkProxy();
            const proxy = raw?.trim() ? raw.trim() : null;
            await invoke('set_network_proxy', { proxy });
        } catch (error) {
            console.warn('[AppInitializer] Failed to apply network proxy:', error);
        }
    }

    /**
     * 从 settings 读取 MintCat 反代模式并写入运行时缓存。
     * 该设置仅影响外部请求是否借助 MintCat /proxy，不影响 MintCat 自身 API。
     */
    private static async applyMintcatProxyMode(): Promise<void> {
        try {
            const settings = await StorageAPI.getSettings();
            setMintcatProxyModeResolved(await settings.getMintcatProxyMode());
        } catch (error) {
            console.warn('[AppInitializer] Failed to apply MintCat proxy mode:', error);
        }
    }

    /**
     * 根据设置解析 MintCat API 源站（手动线路 / 自动探测）。
     */
    private static async initApiServerRouting(): Promise<void> {
        try {
            const settings = await StorageAPI.getSettings();
            const modeRaw = await settings.getValue(NETWORK_SERVER_MODE_KEY);
            const mode: MintcatServerMode = (modeRaw?.trim() as MintcatServerMode) || 'auto';
            const autoCached = (await settings.getValue(NETWORK_SERVER_AUTO_ORIGIN_KEY))?.trim() ?? '';

            const applyLanguageFallback = () => {
                setMintcatApiResolvedOrigin(getMintcatApiOriginLanguageFallback());
            };

            if (isMintcatApiOriginId(mode)) {
                setMintcatApiResolvedOrigin(getMintcatOriginByPresetId(mode));
                return;
            }

            // auto（含历史 custom：设置页已迁移为自动）
            if (autoCached) {
                const normalizedCached = normalizeMintcatApiOrigin(autoCached);
                const probe = await probeOrigin(normalizedCached, 1500);
                if (probe.ok) {
                    setMintcatApiResolvedOrigin(normalizedCached);
                    void refreshAutoMintcatApiRoutingInBackground();
                    return;
                }
                console.warn('[AppInitializer] Cached API origin failed validation:', normalizedCached, probe.error);
            }

            applyLanguageFallback();
            void refreshAutoMintcatApiRoutingInBackground();
        } catch (error) {
            console.warn('[AppInitializer] Failed to init API server routing:', error);
            setMintcatApiResolvedOrigin(getMintcatApiOriginLanguageFallback());
        }
    }
}
