import {invoke} from '@tauri-apps/api/core';
import {listenEvent, type EventPayload, type UnlistenFn} from "@/events";

export type DownloadProgressCallBack = (downloaded: number, total: number, speed: number, eta: number) => void
export type DownloadStatusCallBack = (status: string, error?: string, filePath?: string) => void

type DownloadStatus = EventPayload<'download-status'>;

export class DownloadError extends Error {
    constructor(message: string, readonly httpStatus?: number, readonly errorCode?: string) {
        super(message);
        this.name = 'DownloadError';
    }
}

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
    /** Rust owns routing and retries, and may emit a terminal status before returning the ID. */
    public static async downloadFile(
        url: string,
        filePath: string,
        options?: DownloadOptions,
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
                        else if (status === 'failed') reject(new DownloadError(error || 'Download failed', payload.httpStatus, payload.errorCode));
                        else reject(new DownloadError('Download cancelled', undefined, 'cancelled'));
                    }
                    statusCallback?.(status, error, path);
                };

                // Match the backend's total deadline, allowing only for IPC delivery.
                const timeoutMs = (options?.timeoutSecs ?? 300) * 1000 + 30_000;
                timer = setTimeout(() => {
                    closed = true;
                    reject(new DownloadError('Download timed out (no status event received)', undefined, 'timeout'));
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
                    const result = await invoke<DownloadResult>('download_file', {
                        url,
                        filePath,
                        options: options ?? null,
                    });
                    downloadId = result.downloadId;
                    if (closed) {
                        cancelTimedOut(downloadId);
                        return;
                    }
                    const early = earlyStatuses.get(downloadId);
                    earlyStatuses = undefined;
                    if (early) onStatus(early);
                };
                start().catch(() => reject(new DownloadError('Could not start download')));
            });
        } finally {
            closed = true;
            earlyStatuses = undefined;
            clearTimeout(timer);
            for (const unlisten of unlisteners) unlisten();
        }
    }

    /**
     * Cancel an active download
     * @param downloadId - The download ID to cancel
     */
    public static async cancelDownload(downloadId: string): Promise<void> {
        await invoke('cancel_download', { downloadId });
    }
}
