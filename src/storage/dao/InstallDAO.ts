import {initDb} from '@/storage/db/Client';

export interface Pin {
    profileModId: number;
    fileId: string;
    version: string;
    cachePath: string;
    fileSize: number;
}

export interface InstallTarget {
    gameId: number;
    gameName: string;
    gamePath: string;
    profileId: number | null;
}

export async function activeTarget(): Promise<InstallTarget | undefined> {
    const db = await initDb();
    // UserDAO.getActiveUser currently resolves the local user (id 1).
    const [target] = await db.select<InstallTarget[]>(`
        SELECT g.id AS gameId,g.name AS gameName,g.install_path AS gamePath,p.id AS profileId
        FROM games g LEFT JOIN profiles p ON p.game_id=g.id AND p.user_id=1 AND p.is_active=1
        WHERE g.is_active=1 LIMIT 1`);
    return target;
}

export async function profilePins(profileId: number): Promise<Map<number, Pin>> {
    const db = await initDb();
    const rows = await db.select<Pin[]>(`
        SELECT f.profile_mod_id AS profileModId, f.version, f.file_id AS fileId,
               f.cache_path AS cachePath, f.file_size AS fileSize
        FROM profile_mods p JOIN profile_mod_files f ON f.profile_mod_id=p.id AND f.version=p.used_version
        WHERE p.profile_id=?`, [profileId]);
    return new Map(rows.map(row => [row.profileModId, row]));
}

export async function currentSelection(profileModId: number, modId: number) {
    const db = await initDb();
    const [item] = await db.select<{version: string; fileId: string | null}[]>(`
        SELECT p.used_version AS version, f.file_id AS fileId FROM profile_mods p
        LEFT JOIN profile_mod_files f ON f.profile_mod_id=p.id AND f.version=p.used_version
        WHERE p.id=? AND p.mod_id=?`, [profileModId, modId]);
    return item;
}

export async function installHashes(profileId: number, gameId: number) {
    const db = await initDb();
    const profileKey = `profile_${profileId}_installHash`;
    const gameKey = `game_${gameId}_installedHash`;
    const rows = await db.select<{name: string; value: string}[]>(
        'SELECT name,value FROM settings WHERE name IN (?,?)', [profileKey, gameKey]);
    return {savedHash: rows.find(r => r.name === profileKey)?.value,
        installedHash: rows.find(r => r.name === gameKey)?.value};
}

export async function saveInstallHashes(target: InstallTarget, hash: string): Promise<void> {
    const db = await initDb();
    await db.execute(`INSERT INTO settings(name,value) VALUES (?,?),(?,?)
        ON CONFLICT(name) DO UPDATE SET value=excluded.value, updated_at=unixepoch()`,
        [`profile_${target.profileId}_installHash`, hash, `game_${target.gameId}_installedHash`, hash]);
}
