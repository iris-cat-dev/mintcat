import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { IoC } from '@/core/IoC.ts';
import { StorageAPI } from '@/storage';
import { AppViewModel } from '@/AppViewModel';
import { initializeReleaseRouting } from '@/apis/mintcat/routing';
import { resetDb } from '@/storage/db/Client';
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

            const settings = await StorageAPI.getSettings();
            const proxy = (await settings.getNetworkProxy())?.trim() || null;
            await invoke('set_network_proxy', { proxy });
            await invoke('set_network_route', { mode: await settings.getMintcatProxyMode() });

            // Phase 2: Core ViewModel
            this.currentPhase = InitPhase.CoreViewModel;
            console.log('[AppInitializer] Initializing AppViewModel...');
            await IoC.get(AppViewModel);

            if (getCurrentWindow().label === 'main') {
                // 主窗口负责更新和安装；语言偏好已由 AppViewModel 加载。
                await initializeReleaseRouting();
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
}
