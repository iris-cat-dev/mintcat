import {invoke} from "@tauri-apps/api/core";
import Database from "@tauri-apps/plugin-sql";
import {drizzle} from "drizzle-orm/sqlite-proxy";

let dbInitPromise: Promise<Database> | undefined;

async function openDb(): Promise<Database> {
    const path = await invoke<string>("prepare_library");
    try {
        // SQLx decodes percent escapes and interprets '?' as the start of URL parameters.
        const url = `sqlite:${path.replace(/%/g, "%25").replace(/\?/g, "%3F")}`;
        const db = await Database.load(url, {autoCreate: false});
        // WAL persists on disk. SQLx enables foreign keys and a 5s timeout per connection;
        // bundled SQLite defaults to FULL. A one-off SET on a pooled connection is not enough.
        const ready = await db.select<{pins: number}[]>(`
            SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='profile_mod_files') AS pins
            FROM pragma_journal_mode, pragma_synchronous, pragma_foreign_keys, pragma_busy_timeout
            WHERE journal_mode = 'wal' AND synchronous = 2 AND foreign_keys = 1 AND timeout >= 5000`);
        if (!ready.length) throw new Error("SQLite 连接的日志、同步、外键或等待设置不符合要求");
        if (!ready[0].pins) throw new Error('当前客户端不支持按配置锁定文件，请更新完整客户端。');
        return db;
    } catch (error) {
        throw new Error(`无法连接数据库 ${path}。请先退出 MintCat 并备份数据库及其日志文件。原因：${String(error)}`);
    }
}

export function initDb(): Promise<Database> {
    return dbInitPromise ??= openDb();
}

export function resetDb(): void {
    // The pool belongs to the whole app. Closing it here would disconnect the other window.
    dbInitPromise = undefined;
}

export async function getDb() {
    const db = await initDb();
    return drizzle(async (sql, params, method) => {
        if (method === "run") {
            await db.execute(sql, params);
            return {rows: []};
        }
        const rows = await db.select<Record<string, unknown>[]>(sql, params);
        return {rows: rows.map(row => Object.values(row))};
    });
}
