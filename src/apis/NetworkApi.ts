import { IoC } from '@/core/IoC';
import { NetworkClient, type NetworkRequestConfig, type NetworkResponse } from '@/services/network';

export class NetworkApi {
    public static async request<T = Response>(config: NetworkRequestConfig): Promise<NetworkResponse<T>> {
        const client = await IoC.get(NetworkClient);
        return client.request<T>(config);
    }

    public static async get(url: string, headers?: Record<string, string>): Promise<Response> {
        const { response } = await this.request({ url, headers, proxyPolicy: 'mintcatProxyFallback' });
        return response;
    }
}
