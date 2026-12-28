import {invoke} from '@tauri-apps/api/core';
import {listenEvent, type EventPayload, type UnlistenFn} from "@/events";
import {NetworkApi} from "@/apis/NetworkApi.ts";
import { IoC } from "@/core/IoC";
import { RequestLogger, type NetworkResolvedRoute } from "@/services/network";

export type DownloadProgressCallBack = (downloaded: number, total: number, speed: number, eta: number) => void
export type DownloadStatusCallBack = (status: string, error?: string, filePath?: string) => void

type DownloadStatus = EventPayload<'download-status'>;

// Only failures of an attempted transfer can benefit from a proxy fallback.
class DownloadRouteError extends Error {}

type DownloadResult = {
    downloadId: string,
    filePath: string
}

export type DownloadOptions = {
    checksum?: string,
    checksumType?: 'md5' | 'sha256',
    timeoutSecs?: number,
    retryCount?: number,
    resume?: boolean,
    headers?: Record<string, string>
}

export class DownloadApi {
    private static fallbackLogger = new RequestLogger();

    private static buildRequestId(): string {
        return `download-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    }

    private static async getLogger(): Promise<RequestLogger> {
        try {
            return await IoC.get(RequestLogger);
        } catch {
            return this.fallbackLogger;
        }
    }

    /** Rust can emit the terminal status before download_file returns its ID. */
    private static async downloadFileOnce(
        urlToTry: string,
        filePath: string,
        options: DownloadOptions | null,
        progressCallback?: DownloadProgressCallBack,
        statusCallback?: DownloadStatusCallBack
    ): Promise<string> {
        let downloadId: string | undefined;
        let earlyStatuses: Map<string, DownloadStatus> | undefined;
        let closed = false;
        let timer: ReturnType<typeof setTimeout>;
        const unlisteners: UnlistenFn[] = [];

        // A registration may finish after the other one failed or the attempt timed out.
        const track = (unlisten: UnlistenFn) => {
            if (closed) unlisten();
            else unlisteners.push(unlisten);
        };
        const cancelTimedOut = (id: string) => {
            // The backend may already have removed a completed task.
            void DownloadApi.cancelDownload(id).catch(() => {});
        };

        try {
            return await new Promise<string>((resolve, reject) => {
                const onStatus = (payload: DownloadStatus) => {
                    if (closed) return;
                    const {status, error, filePath: path} = payload;
                    const terminal = status === 'completed' || status === 'failed' || status === 'cancelled';
                    if (earlyStatuses) {
                        if (terminal && !earlyStatuses.has(payload.downloadId)) {
                            earlyStatuses.set(payload.downloadId, payload);
                        }
                        return;
                    }
                    if (payload.downloadId !== downloadId) return;

                    // Settle before notifying callers: a throwing callback cannot lose the result.
                    if (terminal) {
                        closed = true;
                        if (status === 'completed') resolve(payload.downloadId);
                        else if (status === 'failed') reject(new DownloadRouteError(error || 'Download failed'));
                        else reject(new Error('Download cancelled'));
                    }
                    statusCallback?.(status, error, path);
                };

                const timeoutMs = (options?.timeoutSecs || 900) * 1000 + 30_000;
                timer = setTimeout(() => {
                    closed = true;
                    reject(new DownloadRouteError('Download timed out (no status event received)'));
                    if (downloadId) cancelTimedOut(downloadId);
                }, timeoutMs);

                const start = async () => {
                    await Promise.all([
                        listenEvent('download-progress', payload => {
                            if (closed || payload.downloadId !== downloadId) return;
                            progressCallback?.(
                                payload.downloadedBytes,
                                payload.totalBytes,
                                payload.speedBytesPerSec,
                                payload.etaSecs
                            );
                        }).then(track),
                        listenEvent('download-status', onStatus).then(track),
                    ]);
                    if (closed) return;

                    // Buffer only during this invoke. Concurrent attempts share the event channel.
                    earlyStatuses = new Map();
                    try {
                        const result = await invoke<DownloadResult>('download_file', {
                            url: urlToTry,
                            filePath,
                            options,
                        });
                        downloadId = result.downloadId;
                    } catch (error) {
                        throw new DownloadRouteError(error instanceof Error ? error.message : String(error));
                    }
                    if (closed) {
                        cancelTimedOut(downloadId);
                        return;
                    }
                    const early = earlyStatuses.get(downloadId);
                    earlyStatuses = undefined;
                    if (early) onStatus(early);
                };
                start().catch(reject);
            });
        } finally {
            closed = true;
            earlyStatuses = undefined;
            clearTimeout(timer);
            for (const unlisten of unlisteners) unlisten();
        }
    }

    /**
     * Download a file using the backend download manager.
     * 直连失败时会用当前线路对应的代理地址重试一次。
     * @param url - The URL to download from (will be transformed with proxy if needed)
     * @param filePath - The local file path to save to
     * @param options - Download options (checksum, retry, timeout, etc.)
     * @param progressCallback - Called with progress updates
     * @param statusCallback - Called when download completes/fails
     * @returns Promise that resolves with the download ID
     */
    public static async downloadFile(
        url: string,
        filePath: string,
        options?: DownloadOptions,
        progressCallback?: DownloadProgressCallBack,
        statusCallback?: DownloadStatusCallBack
    ): Promise<string> {
        const opts = options || null;
        const logger = await DownloadApi.getLogger();
        const requestId = DownloadApi.buildRequestId();
        const plan = await NetworkApi.resolveRoutePlan(url, 'mintcatProxyFallback');
        const routes = [plan.primary, plan.fallback].filter(Boolean) as NetworkResolvedRoute[];
        let firstErr: unknown;

        for (let i = 0; i < routes.length; i++) {
            const route = routes[i];
            const startedAt = Date.now();
            logger.logAttemptStart({
                requestId,
                service: 'download.file',
                method: 'DOWNLOAD',
                attempt: i + 1,
                route,
                headers: opts?.headers,
            });
            try {
                const result = await DownloadApi.downloadFileOnce(
                    route.resolvedUrl,
                    filePath,
                    opts,
                    progressCallback,
                    statusCallback
                );
                logger.logAttemptSuccess({
                    requestId,
                    service: 'download.file',
                    method: 'DOWNLOAD',
                    attempt: i + 1,
                    route,
                    durationMs: Date.now() - startedAt,
                    status: 200,
                    headers: opts?.headers,
                });
                return result;
            } catch (error) {
                const routeFailure = error instanceof DownloadRouteError;
                const final = !routeFailure || i >= routes.length - 1;
                if (firstErr === undefined) {
                    firstErr = error;
                }
                logger.logAttemptFailure({
                    requestId,
                    service: 'download.file',
                    method: 'DOWNLOAD',
                    attempt: i + 1,
                    route,
                    durationMs: Date.now() - startedAt,
                    error,
                    final,
                    headers: opts?.headers,
                });
                if (!routeFailure) throw error;
                if (final) throw firstErr;
            }
        }

        throw firstErr instanceof Error ? firstErr : new Error('Download failed');
    }

    /**
     * Cancel an active download
     * @param downloadId - The download ID to cancel
     */
    public static async cancelDownload(downloadId: string): Promise<void> {
        await invoke('cancel_download', { downloadId });
    }

    /**
     * Legacy method for backward compatibility
     * @deprecated Use downloadFile instead
     */
    public static async downloadLargeFile(
        url: string,
        filePath: string,
        callback?: DownloadProgressCallBack
    ): Promise<string> {
        return this.downloadFile(url, filePath, undefined, callback);
    }
}
