import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { NetworkApi } from "@/apis/NetworkApi";
import { AuthResolver } from "@/services/network";
import i18n from "@/locales/i18n";
import type { CloudBackupConfig, CloudBackupMetadata, CloudBackupRecord } from "./types";
import { getMintcatApiOrigin, MINTCAT_API_ORIGINS, MintCatApiUrls } from "./urls";

const authResolver = new AuthResolver();
const urls = MintCatApiUrls.cloudBackup;

function failure(reason: string) {
    return new Error(i18n.t(`cloudBackup.error.${reason}`));
}

async function config(): Promise<CloudBackupConfig> {
    const baseUrl = getMintcatApiOrigin();
    if (!MINTCAT_API_ORIGINS.some(({ origin }) => origin === baseUrl)) {
        throw failure("invalid_endpoint");
    }
    return { baseUrl, accessToken: await authResolver.getMintcatToken() };
}

function requireId(id: string) {
    if (typeof id !== "string" || !id.trim() || [".", ".."].includes(id.trim()) || /[\x00-\x1f\x7f]/.test(id)) {
        throw failure("invalid_response");
    }
}

function record(value: CloudBackupRecord): CloudBackupRecord {
    requireId(value?.id);
    if (!Number.isSafeInteger(value.size) || value.size <= 0 || typeof value.createdAt !== "string" ||
        [value.appVersion, value.note, value.checksum].some(field => field != null && typeof field !== "string")) {
        throw failure("invalid_response");
    }
    return value;
}

async function json(response: Response) {
    try {
        return await response.json();
    } catch {
        throw failure("invalid_response");
    }
}

function checked(response: Response): Response {
    if (!response.ok) {
        throw new Error(i18n.t("cloudBackup.error.request_failed", { status: response.status }));
    }
    return response;
}

async function request(
    { accessToken }: CloudBackupConfig,
    url: string,
    method = "GET",
    body?: BodyInit,
    headers?: Record<string, string>,
) {
    if (!accessToken) throw failure("auth_required");
    const { response } = await NetworkApi.request({
        url, method, body,
        headers: { Authorization: `Bearer ${accessToken}`, ...headers },
        proxyPolicy: "direct",
        redirect: "error",
        timeoutMs: 60_000,
        // A timed-out upload may already have committed. Never replay it.
        maxTry: 1,
    });
    return checked(response);
}

async function sha256Hex(bytes: ArrayBuffer) {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function verifyMetadata(item: CloudBackupRecord, size: number, checksum: string) {
    if (item.size !== size || (item.checksum != null && item.checksum.toLowerCase().replace(/^sha256:/, "") !== checksum)) {
        throw failure("integrity");
    }
}

async function download(item: CloudBackupRecord): Promise<ArrayBuffer> {
    record(item);
    const account = await config();
    const response = await request(account, urls.download(item.id, account.baseUrl), "GET", undefined, {
        Accept: "application/octet-stream",
    });
    let bytes = await response.arrayBuffer();
    // JSON may be an actual portable snapshot. Keep its original bytes intact.
    if (response.headers.get("content-type")?.toLowerCase().includes("application/json")) {
        let data;
        try {
            data = JSON.parse(new TextDecoder().decode(bytes));
        } catch {
            throw failure("invalid_response");
        }
        if (data?.downloadUrl != null) {
            if (typeof data.downloadUrl !== "string") throw failure("invalid_response");
            bytes = await snapshot("fetch_signed_cloud_snapshot", { url: data.downloadUrl, size: item.size });
        }
    }
    verifyMetadata(item, bytes.byteLength, await sha256Hex(bytes));
    return bytes;
}

async function snapshot<T>(command: string, input?: ArrayBuffer | { url: string; size: number }): Promise<T> {
    try {
        return await invoke<T>(command, input);
    } catch (reason) {
        const known = typeof reason === "string" && i18n.exists(`cloudBackup.error.${reason}`);
        throw failure(known ? reason : "snapshot_failed");
    }
}

async function mutate(id: string, method: "PATCH" | "DELETE", note?: string) {
    requireId(id);
    const account = await config();
    const response = await request(account, urls.byId(id, account.baseUrl), method,
        note ? JSON.stringify({ note }) : undefined,
        note ? { "Content-Type": "application/json" } : undefined,
    );
    if (response.status !== 204 && (await json(response))?.success !== true) {
        throw failure("invalid_response");
    }
}

export class CloudBackupApi {
    public static async listBackups(): Promise<CloudBackupRecord[]> {
        const account = await config();
        if (!account.accessToken) return [];
        const response = await request(account, urls.list(account.baseUrl));
        const data = await json(response);
        const items = Array.isArray(data) ? data : data?.items;
        if (!Array.isArray(items)) throw failure("invalid_response");
        return items.map(record);
    }

    public static async createBackup(note?: string): Promise<CloudBackupRecord> {
        const account = await config();
        if (!account.accessToken) throw failure("auth_required");
        const bytes = await snapshot<ArrayBuffer>("export_cloud_snapshot");
        const checksum = await sha256Hex(bytes);
        const metadata: CloudBackupMetadata = {
            createdAt: new Date().toISOString(),
            size: bytes.byteLength,
            checksum,
            appVersion: await getVersion(),
            note: note?.trim() || undefined,
        };
        const form = new FormData();
        form.append("metadata", JSON.stringify(metadata));
        form.append("file", new Blob([bytes], { type: "application/octet-stream" }), "mintcat.sqlite");
        const data = await json(await request(account, urls.list(account.baseUrl), "POST", form));
        const created = record(data?.backup ?? data?.data ?? data);
        verifyMetadata(created, bytes.byteLength, checksum);
        return created;
    }

    public static async downloadBackup(item: CloudBackupRecord): Promise<boolean> {
        return snapshot("save_cloud_snapshot", await download(item));
    }

    public static async stageRestore(item: CloudBackupRecord): Promise<string> {
        return snapshot("stage_cloud_snapshot", await download(item));
    }

    public static async renameBackup(id: string, note: string): Promise<void> {
        if (!note.trim()) throw failure("name_required");
        await mutate(id, "PATCH", note.trim());
    }

    public static async deleteBackup(id: string, confirmed: boolean): Promise<void> {
        if (!confirmed) throw failure("confirmation_required");
        await mutate(id, "DELETE");
    }
}
