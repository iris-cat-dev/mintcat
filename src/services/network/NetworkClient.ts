import { invoke } from '@tauri-apps/api/core';
import { AuthResolver } from './AuthResolver';
import {
    type NetworkParseAs,
    NetworkRequestError,
    type NetworkRequestConfig,
    type NetworkResponse,
} from './RequestTypes';

// Both directions use [u32 LE metadata length][UTF-8 JSON metadata][raw body].
// The frame itself is the invoke payload, not a byte array nested inside JSON.
async function encodeRequest(config: NetworkRequestConfig, method: string, headers: Headers) {
    let body: ArrayBuffer | undefined;
    if (config.body != null) {
        // Serialize once so that a FormData boundary always matches the wire bytes.
        const encoded = new Response(config.body);
        const contentType = encoded.headers.get('content-type');
        if (contentType && (config.body instanceof FormData || !headers.has('content-type'))) {
            headers.set('content-type', contentType);
        }
        body = await encoded.arrayBuffer();
    }
    const metadata = new TextEncoder().encode(JSON.stringify({
        url: config.url,
        method,
        headers: Object.fromEntries(headers),
        policy: config.proxyPolicy === 'mintcatProxyFallback' ? 'external' : 'direct',
        redirect: config.redirect,
        timeoutMs: config.timeoutMs,
        maxTry: config.maxTry,
    }));
    const frame = new Uint8Array(4 + metadata.length + (body?.byteLength ?? 0));
    new DataView(frame.buffer).setUint32(0, metadata.length, true);
    frame.set(metadata, 4);
    if (body) frame.set(new Uint8Array(body), 4 + metadata.length);
    return frame;
}

function decodeResponse(frame: ArrayBuffer, method: string): Response {
    const length = new DataView(frame).getUint32(0, true);
    const metadata = new TextDecoder().decode(new Uint8Array(frame, 4, length));
    const { status, headers } = JSON.parse(metadata) as { status: number; headers: [string, string][] };
    const noBody = method === 'HEAD' || status === 204 || status === 205 || status === 304;
    return new Response(noBody ? null : new Uint8Array(frame, 4 + length), { status, headers });
}

function transportError(error: unknown): NetworkRequestError {
    // IPC failures may include request details. Only expose known codes and numeric statuses.
    const failure = error as { code?: unknown; status?: unknown };
    if (failure?.code === 'timeout') {
        return new NetworkRequestError('Network request timed out', 'timeout');
    }
    if (failure?.code === 'http' && typeof failure.status === 'number') {
        return new NetworkRequestError(`HTTP ${failure.status}`, 'http', failure.status);
    }
    return new NetworkRequestError('Network request failed', 'network');
}

async function parseResponse<T>(response: Response, parseAs?: NetworkParseAs): Promise<T> {
    if (!parseAs || parseAs === 'response') return response as T;
    try {
        if (parseAs === 'bytes') return new Uint8Array(await response.arrayBuffer()) as T;
        const text = await response.text();
        if (parseAs === 'text') return text as T;
        return text ? JSON.parse(text) : undefined;
    } catch {
        throw new NetworkRequestError('Failed to parse response body', 'parse', response.status);
    }
}

export class NetworkClient {
    public constructor(private readonly authResolver = new AuthResolver()) {}

    public async request<T = Response>(config: NetworkRequestConfig): Promise<NetworkResponse<T>> {
        let response: Response;
        try {
            const method = (config.method ?? 'GET').toUpperCase();
            const headers = new Headers(await this.authResolver.resolveHeaders(config.authPolicy));
            for (const [name, value] of Object.entries(config.headers ?? {})) {
                headers.set(name, value);
            }
            const frame = await encodeRequest(config, method, headers);
            response = decodeResponse(await invoke<ArrayBuffer>('network_request', frame), method);
        } catch (error) {
            throw transportError(error);
        }
        if (config.throwOnHttpError && !response.ok) {
            throw new NetworkRequestError(`HTTP ${response.status}`, 'http', response.status);
        }
        return { data: await parseResponse<T>(response, config.parseAs), response };
    }
}
