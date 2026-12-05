import { tr } from './language';

export type RemoteSourceId = 'modio' | 'modcat' | 'nexusmods';

export interface SourceAuthGuide {
  readonly sourceId: RemoteSourceId;
  readonly sourceName: string;
  readonly description: string;
  readonly credentialLabel: string;
  readonly placeholder: string;
  readonly portalName: string;
  readonly portalUrl: string;
  readonly actionLabel: string;
  readonly steps: readonly string[];
}

export const SOURCE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  modio: 'mod.io',
  modcat: 'ModCat',
  nexusmods: 'Nexus Mods',
});

const MAX_SOURCE_CREDENTIAL_LENGTH = 32768;

export const SOURCE_AUTH_GUIDES: Readonly<Record<RemoteSourceId, SourceAuthGuide>> = Object.freeze({
  modio: Object.freeze({
    sourceId: 'modio',
    sourceName: 'mod.io',
    description: tr('官方合作模组仓库连接器', 'Official partner mod repository connector'),
    credentialLabel: tr('个人访问令牌', 'Personal access token'),
    placeholder: tr('粘贴 mod.io 个人访问令牌', 'Paste your mod.io personal access token'),
    portalName: tr('mod.io 个人访问令牌页面', 'mod.io personal access tokens'),
    portalUrl: 'https://mod.io/me/access#tokens',
    actionLabel: tr('前往 mod.io 获取凭据', 'Get a token from mod.io'),
    steps: Object.freeze([
      tr('打开 mod.io 个人访问令牌页面并登录你的账号。', 'Open the mod.io personal access tokens page and sign in.'),
      tr('点击 Generate Token，按需勾选 Read（浏览）或 Read + Write 权限，生成后复制完整令牌。', 'Click Generate Token, choose Read (browsing) or Read + Write as needed, then copy the entire token.'),
      tr('将完整令牌粘贴到凭据输入框，点击保存即可加密存入本机系统凭据库并立即生效。', 'Paste the entire personal access token into the credential field and select Save. It is stored securely in the system credential store and takes effect immediately.'),
    ]),
  }),
  nexusmods: Object.freeze({
    sourceId: 'nexusmods',
    sourceName: 'Nexus Mods',
    description: tr('连接 Nexus Mods 模组社区', 'Connector for the Nexus Mods community'),
    credentialLabel: tr('个人 API 密钥', 'Personal API key'),
    placeholder: tr('粘贴 Nexus Mods 个人 API 密钥', 'Paste your Nexus Mods personal API key'),
    portalName: tr('Nexus Mods API 访问设置', 'Nexus Mods API access settings'),
    portalUrl: 'https://www.nexusmods.com/users/myaccount?tab=api%20access',
    actionLabel: tr('前往 Nexus Mods 获取密钥', 'Get an API key from Nexus Mods'),
    steps: Object.freeze([
      tr('打开 Nexus Mods 账号的 API 访问设置页面并登录你的账号。', 'Open the Nexus Mods API access settings page and sign in.'),
      tr('在页面底部的个人 API 密钥区域生成或复制你的 API 密钥。', 'Generate or copy your key in the Personal API Key section at the bottom of the page.'),
      tr('将 API 密钥粘贴到凭据输入框，点击保存即可加密存入本机系统凭据库并立即生效。', 'Paste the API key into the credential field and select Save. It is stored securely in the system credential store and takes effect immediately.'),
    ]),
  }),
  modcat: Object.freeze({
    sourceId: 'modcat',
    sourceName: 'ModCat',
    description: tr('中文社区镜像与索引服务', 'Chinese-language community mirror and index'),
    credentialLabel: tr('ModCat OAuth 访问令牌', 'ModCat OAuth access token'),
    placeholder: tr('粘贴 ModCat 访问令牌', 'Paste your ModCat access token'),
    portalName: tr('ModCat 官网', 'ModCat website'),
    portalUrl: 'https://modcat.top',
    actionLabel: tr('前往 ModCat 获取凭据', 'Get a token from ModCat'),
    steps: Object.freeze([
      tr('打开 ModCat 官网并登录你的账号。', 'Open the ModCat website and sign in.'),
      tr('在个人中心或账号授权页面获取并复制你的 ModCat OAuth 访问令牌。', 'Get and copy your ModCat OAuth access token from your account dashboard or authorization page.'),
      tr('将令牌粘贴到凭据输入框，点击保存即可加密存入本机系统凭据库并立即生效。', 'Paste the token into the credential field and select Save. It is stored securely in the system credential store and takes effect immediately.'),
    ]),
  }),
});

export function isRemoteSourceId(sourceId: string): sourceId is RemoteSourceId {
  return sourceId === 'modio' || sourceId === 'modcat' || sourceId === 'nexusmods';
}

export function getSourceDisplayName(sourceId: string): string {
  return SOURCE_NAMES[sourceId] ?? sourceId;
}

export function getSourceAuthGuide(sourceId: string): SourceAuthGuide | undefined {
  return isRemoteSourceId(sourceId) ? SOURCE_AUTH_GUIDES[sourceId] : undefined;
}

export function validateSourceCredentialInput(raw: string): { ok: true; value: string } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, message: tr('请输入有效的凭据后再保存。', 'Enter a valid credential before saving.') };
  }
  if (trimmed.length > MAX_SOURCE_CREDENTIAL_LENGTH) {
    return { ok: false, message: tr('凭据长度超出限制，请确认仅粘贴令牌本身。', 'The credential is too long. Make sure you pasted only the token itself.') };
  }
  if (/[^\x21-\x7E]/.test(trimmed)) {
    return { ok: false, message: tr('凭据不能包含空格、换行或非 ASCII 字符，请仅粘贴官方生成的令牌或 API 密钥本身。', 'Credentials cannot contain spaces, line breaks, or non-ASCII characters. Paste only the token or API key issued by the source.') };
  }
  return { ok: true, value: trimmed };
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* Fall through to selection copy when Clipboard API is restricted. */ }
  }
  if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '0';
    area.style.left = '0';
    area.style.opacity = '0';
    document.body.append(area);
    area.focus();
    area.select();
    area.setSelectionRange(0, text.length);
    try {
      return document.execCommand('copy');
    } catch {
      return false;
    } finally {
      area.remove();
    }
  }
  return false;
}
