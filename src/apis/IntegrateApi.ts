import {t} from "i18next";
import {message} from "antd";
import { emitEvent, listenEvent, type UnlistenFn } from "@/events";
import type { EventPayload } from "@/events";
import {invoke} from '@tauri-apps/api/core';
import {exists} from "@tauri-apps/plugin-fs";
import {StorageAPI} from "@/storage";

const DEFAULT_STEAM_APP_ID = 548430;
const STEAM_APP_IDS: Record<string, number> = {
    drg: DEFAULT_STEAM_APP_ID,
    rc: 2605790,
};

export type DrgStore = 'steam' | 'microsoft-store';

export function drgStoreForPak(path?: string): DrgStore | undefined {
    const pak = path?.split(/[\\/]/).pop()?.toLowerCase();
    if (pak === 'fsd-wingdk.pak') return 'microsoft-store';
    if (pak === 'fsd-windowsnoeditor.pak') return 'steam';
    return undefined;
}

export class IntegrateApi  {

    public static async uninstallMods() {
        const drgPakPath = (await (await StorageAPI.getGames()).getActiveGame())?.installPath;
        if (!drgPakPath || !await exists(drgPakPath)) {
            await emitEvent("app-error", t("Game Path Not Found"));
            return;
        }
        if (await IntegrateApi.uninstall(drgPakPath)) {
            message.success(t("Uninstall Success"));
        }
    }

    // A frontend hot update can run on an older host that ignores new install arguments.
    public static async requireMultiPakRuntime() {
        const capabilities = await invoke<string[]>('integrator_capabilities').catch(cause => {
            throw new Error(`${t('install.integratorUpdateRequired')} (${cause})`);
        });
        if (!capabilities.includes('multi-pak-zip') || !capabilities.includes('pak-compression')) {
            throw new Error(t('install.integratorUpdateRequired'));
        }
    }

    public static async install(
        gamePath: string,
        modListJson: string,
        skipUe4ss: boolean,
        compressModPak: boolean,
        ue4ssZipPath?: string,
        drgZipPath?: string,
        rcZipPath?: string
    ) {
        // Receiver-only installs and failed preflights can finish before invoke returns.
        let finish!: (error: EventPayload<'install-error'> | null) => void;
        const result = new Promise<EventPayload<'install-error'> | null>(resolve => { finish = resolve; });
        const stopSuccess = await listenEvent('install-success', () => finish(null));
        let stopError: UnlistenFn | undefined;
        try {
            stopError = await listenEvent('install-error', finish);
            await invoke('install_mods', {
                gamePath: gamePath,
                modListJson: modListJson,
                skipUe4ss: skipUe4ss,
                compressModPak,
                ue4ssZipPath: ue4ssZipPath ?? null,
                drgZipPath: drgZipPath ?? null,
                rcZipPath: rcZipPath ?? null,
            });
            const payload = await result;
            if (payload === null) return true;
            await emitEvent("status-bar-percent", 0);
            if (typeof payload === 'string') {
                throw new Error(t(payload === 'Load failed' ? 'error.release_check_network' : payload));
            }
            const { key, ...params } = payload;
            throw new Error(t(key, params));
        } finally {
            stopSuccess();
            stopError?.();
        }
    }

    public static async uninstall(gamePath: string, isDeleteUe4ss: boolean = true) {
        return await invoke('uninstall_mods', {
            gamePath: gamePath,
            isDeleteUe4ss: isDeleteUe4ss,
        });
    }

    public static async findGamePak(gameName: string, store: DrgStore): Promise<string> {
        return invoke('find_game_pak', {gameName, store});
    }

    /**
     * Check if game Paks directory contains .pak files that are neither game nor MintCat-generated.
     * @returns { hasForeign: boolean, fileNames: string[] } fileNames are the foreign .pak base names.
     */
    public static async checkForeignPaksInPaksDir(gamePath: string): Promise<{ hasForeign: boolean; fileNames: string[] }> {
        const fileNames = await invoke<string[]>('check_foreign_paks_in_paks_dir', { gamePath });
        return { hasForeign: fileNames.length > 0, fileNames };
    }

    public static async launchGame(name: string, gamePath: string) {
        const gameName = name.toLowerCase();
        if (gameName !== 'rc' && drgStoreForPak(gamePath) === 'microsoft-store') {
            try {
                return await invoke<void>('launch_drg_microsoft_store');
            } catch (error) {
                throw new Error(`${t("game.xboxLaunchFailed")} (${error})`);
            }
        }
        const steamAppId = gameName ? STEAM_APP_IDS[gameName] ?? DEFAULT_STEAM_APP_ID : DEFAULT_STEAM_APP_ID;
        return await invoke('launch_steam_game', { steamAppId });
    }

    public static async checkSteamGame(gamePath: string) {
        const store = drgStoreForPak(gamePath);
        if (await invoke<boolean>('check_steam_game', {exeName: 'FSD.exe'})) return true;
        if (!store) return false;
        const exeName = store === 'microsoft-store' ? 'FSD-WinGDK-Shipping.exe' : 'FSD-Win64-Shipping.exe';
        return invoke<boolean>('check_steam_game', {exeName});
    }

    public static async checkInstalled(gamePath: string, installTime: number): Promise<string> {
        return await invoke('check_installed', {
            gamePath: gamePath,
            installTime: installTime,
        });
    }

    public static async validateZipFile(path: string): Promise<boolean> {
        return await invoke<boolean>('validate_zip_file', { path });
    }

    public static async openDevTools() {
        return await invoke('open_devtools');
    }

}
