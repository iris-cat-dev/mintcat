import {invoke} from '@tauri-apps/api/core';
import {drgStoreForPak} from '@/apis/IntegrateApi';
import type {CompleteModData} from '@/storage/dao/ModDAO';
import type {ProfileModData} from '@/storage/dao/ProfileDAO';
import {md5} from '@/utils/CryptApi';

type ManifestStat = [size: number, mtime: number, isUnpacked: boolean];

export type RoomSyncStatus = 'missing' | 'ue4ss' | 'ready';

export interface RoomSyncOptions {
    status?: RoomSyncStatus;
    resource?: string;
    selected: Set<number>;
    receiverOnly: boolean;
}

export async function getRoomSyncOptions(
    gamePath: string | undefined,
    ue4ssEnabled: boolean,
    enabledProfileMods: ProfileModData[],
): Promise<RoomSyncOptions> {
    const steam = drgStoreForPak(gamePath) === 'steam';
    const resource = steam ? await invoke<string | null>('room_sync_resource') : null;
    const status: RoomSyncStatus | undefined = !steam ? undefined
        : !resource ? 'missing' : !ue4ssEnabled ? 'ue4ss' : 'ready';
    const selected = new Set<number>();
    if (status === 'ready') {
        for (const item of enabledProfileMods) {
            if (item.isEnabled && item.syncToRoom) selected.add(item.modId);
        }
    }
    return {
        status,
        resource: status === 'ready' && resource ? resource : undefined,
        selected,
        receiverOnly: status === 'ready' && enabledProfileMods.length === 0,
    };
}

export async function computeInstallManifestHash(
    enabledMods: CompleteModData[],
    ue4ssEnabled: boolean,
    compressModPak: boolean,
    assetPaths: { ue4ssZipPath?: string; drgZipPath?: string; rcZipPath?: string } | null,
    room: RoomSyncOptions,
    gamePath: string,
): Promise<string> {
    return (await inspectManifest(enabledMods, ue4ssEnabled, compressModPak, assetPaths, room, gamePath)).hash;
}

export async function inspectManifest(
    enabledMods: CompleteModData[],
    ue4ssEnabled: boolean,
    compressModPak: boolean,
    assetPaths: {ue4ssZipPath?: string; drgZipPath?: string; rcZipPath?: string} | null,
    room: RoomSyncOptions,
    gamePath: string,
) {
    const paths = enabledMods.map(mod => mod.download?.cachePath || "");
    const modCount = paths.length;
    paths.push(
        ue4ssEnabled ? assetPaths?.ue4ssZipPath || "" : "",
        assetPaths?.drgZipPath || "",
        assetPaths?.rcZipPath || "",
    );
    const stats = await invoke<ManifestStat[]>('install_manifest_stats', {paths, modCount});

    const modEntries = enabledMods.map((mod, index) => {
        const [fileSize, mtime, isUnpacked] = stats[index];
        return {
            modId: mod.modId,
            nameId: mod.nameId || "",
            roomLabel: room.selected.has(mod.modId!) ? (mod.displayName || mod.nameId || '') : undefined,
            cachePath: paths[index],
            fileSize,
            mtime,
            isUnpacked,
        };
    });
    const asset = (index: number) => {
        const [size, mtime] = stats[index];
        return { path: paths[index], size, mtime };
    };

    const manifest = {
        // The same profile can target separate Steam and Xbox installations.
        gamePath,
        mods: modEntries,
        roomReceiver: room.resource,
        ue4ssMode: ue4ssEnabled ? "Enabled" : "Disabled",
        // Single-PAK installers could already record compression but omit later ZIP members.
        multiPakZip: true,
        compressModPak,
        ue4ssZip: asset(modCount),
        drgZip: asset(modCount + 1),
        rcZip: asset(modCount + 2),
    };
    return {hash: await md5(JSON.stringify(manifest)), files: modEntries};
}
