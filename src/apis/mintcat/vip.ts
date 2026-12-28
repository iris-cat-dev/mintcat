import { NetworkApi } from "@/apis/NetworkApi";
import { AuthResolver } from "@/services/network";
import type { VipInfo } from "./types";
import { MintCatApiUrls } from "./urls";

const authResolver = new AuthResolver();

export async function validateVipStatus(): Promise<VipInfo | null> {
    const accessToken = await authResolver.getMintcatToken();

    if (!accessToken) {
        return null;
    }

    try {
        const { response } = await NetworkApi.request({
            url: MintCatApiUrls.auth.validateAccessToken(),
            headers: { Authorization: `Bearer ${accessToken}` },
            proxyPolicy: 'direct',
        });

        if (!response.ok) {
            return null;
        }

        const data = await response.json();
        return {
            vipType: data.vipType ?? null,
            vipStatus: data.vipStatus ?? "None",
            vipExpirationTime: data.vipExpirationTime ?? null,
        };
    } catch {
        return null;
    }
}
