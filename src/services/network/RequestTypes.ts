export type MintcatProxyMode = 'auto' | 'enabled' | 'disabled';
export const NETWORK_MINTCAT_PROXY_MODE_KEY = 'network.mintcat_proxy_mode';

export function normalizeMintcatProxyMode(value?: string | null): MintcatProxyMode {
    return value === 'enabled' || value === 'disabled' ? value : 'auto';
}

export type NetworkProxyPolicy = 'direct' | 'mintcatProxyFallback';
export type NetworkAuthPolicy = 'none' | 'mintcatToken' | 'modioToken' | 'modcatToken';
export type NetworkParseAs = 'response' | 'json' | 'text' | 'bytes';

export interface NetworkRequestConfig {
    url: string;
    method?: string;
    headers?: Record<string, string>;
    body?: BodyInit | null;
    redirect?: 'follow' | 'error';
    timeoutMs?: number;
    /** Total attempts, including the first. Native policy may restrict this further. */
    maxTry?: number;
    proxyPolicy?: NetworkProxyPolicy;
    authPolicy?: NetworkAuthPolicy;
    throwOnHttpError?: boolean;
    parseAs?: NetworkParseAs;
}

export interface NetworkResponse<T = Response> {
    data: T;
    response: Response;
}

export type NetworkErrorCode = 'network' | 'timeout' | 'http' | 'parse';

export class NetworkRequestError extends Error {
    public constructor(message: string, public readonly code: NetworkErrorCode, public readonly status?: number) {
        super(message);
        this.name = 'NetworkRequestError';
    }
}
