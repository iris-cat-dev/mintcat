import type { ConfiguredSource } from '@mintcat/sdk-ts';
import { invoke } from '@tauri-apps/api/core';
import {
  copyTextToClipboard,
  getSearchShortcutLabel,
  getSharedRuntime,
  getSourceAuthGuide,
  getSourceDisplayName,
  getUiLanguage,
  getUiTheme,
  isRemoteSourceId,
  mountReactView,
  navigateUi,
  openDataDir,
  openExternalUrl,
  presentUiError,
  setUiTheme,
  tr,
  UiErrorNotice,
  validateSourceCredentialInput,
} from '@mintcat/sdk-ui';
import type { Disposable, GameModuleList, RemoteSourceId, UiContext, UiErrorPresentation, UiThemeName } from '@mintcat/sdk-ui';
import { AnimeBackdropPreference, ClipboardMonitorPreference, LanguagePreference, WindowGlassPreference } from './appearance-preferences';
import './storage-view.css';

export { mountStorageSettings } from './storage-view';

interface ThemeOption {
  id: UiThemeName;
  name: string;
  windowBg: string;
  accent: string;
  swatchFg: string;
  text: string;
}

export const THEME_OPTIONS: readonly ThemeOption[] = [
  {
    id: 'Pink',
    name: tr('白粉', 'White & pink'),
    windowBg: '#fff',
    accent: '#b82d63',
    swatchFg: '#ffffff',
    text: '#42263a',
  },
  {
    id: 'Dark',
    name: tr('墨蓝杏橙', 'Ink & amber'),
    windowBg: '#1c1e24',
    accent: '#ffb76e',
    swatchFg: '#0b0e14',
    text: '#f2f2f5',
  },
  {
    id: 'Blue',
    name: tr('青金雾蓝', 'Lapis Blue'),
    windowBg: '#f2f5f6',
    accent: '#346883',
    swatchFg: '#ffffff',
    text: '#24333e',
  },
  {
    id: 'NightCity',
    name: tr('夜城霓虹', 'Neon Night City'),
    windowBg: '#160e23',
    accent: '#f2f52e',
    swatchFg: '#0b0e14',
    text: '#f5effb',
  },
];

const countFormat = new Intl.NumberFormat(getUiLanguage());

const SOURCE_DOT_CLASSES: Record<string, string> = {
  modio: 'settings-source-dot--modio',
  modcat: 'settings-source-dot--modcat',
  nexusmods: 'settings-source-dot--nexusmods',
};

export function mountAppearanceSettings(root: HTMLElement): Disposable {
  const { React, Icons } = getSharedRuntime();
  const h = React.createElement;

  function AppearanceView() {
    const [theme, setThemeState] = React.useState<UiThemeName>(getUiTheme());

    React.useEffect(() => {
      const handler = (): void => setThemeState(getUiTheme());
      window.addEventListener('mintcat-ui-theme', handler);
      return () => window.removeEventListener('mintcat-ui-theme', handler);
    }, []);

    return h('div', { className: 'settings-page-shell mc-settings-sheet' },
      h('section', { className: 'settings-row-list' },
        h('h3', { className: 'settings-group-title' }, tr('外观', 'Appearance')),
        h('div', { className: 'settings-flat-row' },
          h('span', { className: 'settings-flat-row-title' }, tr('主题', 'Theme')),
          h('div', { className: 'settings-theme-grid', role: 'radiogroup', 'aria-label': tr('主题', 'Theme') },
            ...THEME_OPTIONS.map(option => h('label', { key: option.id, className: 'settings-theme-card' },
              h('input', { type: 'radio', name: 'ui-theme', value: option.id, checked: theme === option.id, onChange: () => setUiTheme(option.id) }),
              h('span', { className: 'settings-theme-preview', style: { background: `linear-gradient(135deg, ${option.windowBg} 50%, ${option.accent} 50%)` } }),
              option.name,
              theme === option.id ? h(Icons.CheckOutlined, { 'aria-hidden': true }) : null)))),
        h(AnimeBackdropPreference),
        h(LanguagePreference),
        h(WindowGlassPreference),
      ),
      h('section', { className: 'settings-row-list' },
        h('h3', { className: 'settings-group-title' }, tr('偏好', 'Preferences')),
        h(ClipboardMonitorPreference),
        h('div', { className: 'settings-flat-row' },
          h('div', { className: 'settings-flat-row-info' },
            h('div', { className: 'settings-flat-row-title' }, tr('搜索模组', 'Search mods')),
            h('div', { className: 'settings-flat-row-desc' }, tr('在模组管理或在线模组中聚焦搜索框。', 'Focus search in Mod Library or Browse mods.'))),
          h('kbd', { className: 'settings-kbd-badge' }, getSearchShortcutLabel()))));
  }

  return mountReactView(root, h(AppearanceView));
}

type NetworkProxyMode = 'direct' | 'steamcommunity302' | 'manual';
const STEAMCOMMUNITY_302_PROXY = 'http://127.0.0.1:80';

export function mountRuntimeSettings(
  root: HTMLElement,
  context: UiContext,
  onNavigateRoute: (route: string) => void,
  onOpenRescue: () => void,
): Disposable {
  const { React, Antd, Icons } = getSharedRuntime();
  const h = React.createElement;
  let alive = true;
  let loading = true;
  let loadError: UiErrorPresentation | undefined;
  let clearError: UiErrorPresentation | undefined;
  let directoryError: UiErrorPresentation | undefined;
  let loadGeneration = 0;
  let inventory: GameModuleList | undefined;
  let sources: ConfiguredSource[] = [];
  let editingSourceId: RemoteSourceId | undefined;
  let secretInput = '';
  let modalError: '' | UiErrorPresentation = '';
  let saving = false;
  let clearingSourceId = '';
  let copiedUrl = '';
  let copyResetTimer: ReturnType<typeof setTimeout> | undefined;
  let proxyMode: NetworkProxyMode = 'direct';
  let proxyUrl = '';
  let proxyRevision: number | undefined;
  let proxySaving = false;
  let proxyMessage = '';
  let proxyError: '' | UiErrorPresentation = '';
  let directories: { dataDir: string; configDir?: string } | undefined;
  let redraw = (): void => {};

  const active = (): boolean => alive && !context.signal.aborted;
  const clearCopyTimer = (): void => {
    if (copyResetTimer !== undefined) {
      clearTimeout(copyResetTimer);
      copyResetTimer = undefined;
    }
    copiedUrl = '';
  };
  const closeModal = (): void => {
    if (saving) return;
    editingSourceId = undefined;
    secretInput = '';
    modalError = '';
    if (active()) redraw();
  };
  const openModal = (sourceId: RemoteSourceId): void => {
    editingSourceId = sourceId;
    clearError = undefined;
    secretInput = '';
    modalError = '';
    if (active()) redraw();
  };
  const openPortal = (url: string): void => {
    void openExternalUrl(url).catch(cause => {
      if (!active() || !editingSourceId || getSourceAuthGuide(editingSourceId)?.portalUrl !== url) return;
      modalError = {
        ...presentUiError(cause, 'host', { operation: tr('打开凭据获取页面', 'Open credential portal'), sensitive: true }),
        description: tr('无法自动打开浏览器，请复制链接后手动访问。', 'Could not open the browser. Copy the link and open it manually.'),
      };
      redraw();
    });
  };
  const copyPortal = (url: string): void => {
    void copyTextToClipboard(url).then(copied => {
      if (!active()) return;
      if (!copied) { context.notify(tr('复制失败，请手动选中链接复制。', 'Could not copy the link. Select and copy it manually.')); return; }
      clearCopyTimer();
      copiedUrl = url;
      context.notify(tr('已复制凭据获取链接。', 'Credential portal link copied.'));
      redraw();
      copyResetTimer = setTimeout(() => { copyResetTimer = undefined; copiedUrl = ''; if (active()) redraw(); }, 2_000);
    });
  };
  const load = async (): Promise<void> => {
    const generation = ++loadGeneration;
    loading = true;
    loadError = clearError = directoryError = undefined;
    proxyError = '';
    if (active()) redraw();
    try {
      const [mods, src, settings, paths] = await Promise.allSettled([
        context.request<GameModuleList>('modules.list', {}),
        context.call('sources.list', {}),
        context.request<{ values: Record<string, unknown>; revision: number }>('settings.get', { scope: { kind: 'global' }, section: 'network' }),
        context.call('system.status', {}).then(async ({ dataDir }) => {
          const subdirectories = await invoke<{ configDir: string }>('data_directories', { dataDir }).catch(cause => {
            if (active() && generation === loadGeneration) {
              directoryError = presentUiError(cause, 'host', { operation: tr('读取配置目录', 'Read configuration directory') });
              if (directoryError.kind === 'generic') directoryError.description = tr(
                '请检查数据盘是否已连接、目录是否可读，再点「刷新状态」。',
                'Check that the data drive is connected and the folder is readable, then refresh the status.');
            }
            return undefined;
          });
          return { dataDir, ...subdirectories };
        }),
      ]);
      if (!active() || generation !== loadGeneration) return;
      if (mods.status === 'fulfilled') inventory = mods.value;
      else loadError = presentUiError(mods.reason, 'host', { operation: tr('读取游戏插件', 'Read game plugins') });
      if (src.status === 'fulfilled') sources = src.value.sources;
      else loadError ??= presentUiError(src.reason, 'host', { operation: tr('读取模组来源', 'Read mod sources'), sensitive: true });
      const netSettings = settings.status === 'fulfilled' ? settings.value : undefined;
      if (settings.status === 'rejected') proxyError = presentUiError(settings.reason, 'host', { operation: tr('读取网络设置', 'Read network settings'), sensitive: true });
      const netValues: Record<string, unknown> = netSettings?.values ?? {};
      proxyRevision = netSettings?.revision;
      proxyMessage = '';
      proxyMode = netValues.mode === 'steamcommunity302' || netValues.mode === 'manual' ? netValues.mode : 'direct';
      proxyUrl = proxyMode === 'manual' && typeof netValues.proxyUrl === 'string' ? netValues.proxyUrl : '';
      directories = paths.status === 'fulfilled' ? paths.value : undefined;
      if (paths.status === 'rejected') directoryError = presentUiError(paths.reason, 'host', { operation: tr('读取本机目录', 'Read local directories') });
    } finally {
      if (active() && generation === loadGeneration) {
        loading = false;
        redraw();
      }
    }
  };
  const saveProxy = async (): Promise<void> => {
    if (proxyRevision === undefined || proxySaving || loading) return;
    const address = proxyMode === 'steamcommunity302' ? STEAMCOMMUNITY_302_PROXY : proxyMode === 'manual' ? proxyUrl.trim() : '';
    if (proxyMode === 'manual' && !/^https?:\/\/.+/i.test(address)) {
      proxyError = {
        kind: 'invalid-input', title: tr('保存代理设置：地址无效', 'Save proxy settings: Invalid address'),
        description: tr('手动代理模式下请输入有效的 http:// 或 https:// 代理地址（例如 http://127.0.0.1:7890）。', 'Enter a valid http:// or https:// proxy address, such as http://127.0.0.1:7890.'),
        retryable: false, diagnostics: [],
      };
      proxyMessage = '';
      if (active()) redraw();
      return;
    }
    proxySaving = true;
    proxyError = '';
    proxyMessage = '';
    if (active()) redraw();
    try {
      const saved = await context.request<{ values: Record<string, unknown>; revision: number }>('settings.update', {
        scope: { kind: 'global' },
        section: 'network',
        expectedRevision: proxyRevision,
        values: { mode: proxyMode, proxyUrl: address },
      }, crypto.randomUUID());
      if (!active()) return;
      proxyRevision = saved.revision;
      proxyMessage = proxyMode === 'steamcommunity302'
        ? tr('已启用 302 加速代理。', 'Steamcommunity 302 proxy enabled.')
        : address
          ? tr('已启用 HTTP 代理。', 'HTTP proxy enabled.')
          : tr('已切换为直连模式，立即生效。', 'Requests now connect directly.');
    } catch (cause) {
      if (!active()) return;
      proxyError = presentUiError(cause, 'host', { operation: tr('保存代理设置', 'Save proxy settings'), sensitive: true });
      if (proxyError.code === 'REVISION_CONFLICT') {
        proxyError.description = tr('网络设置已在别处更改。刷新状态以读取生效设置，再重新输入地址并保存。', 'Network settings changed elsewhere. Refresh status to read the current settings before reentering the address and saving.');
      } else if (proxyError.code === 'INVALID_ARGUMENT') {
        proxyError.description = tr('请检查代理地址和端口。刷新状态核对已保存的设置后，再进行修改。', 'Check the proxy address and port. Refresh status to verify the saved settings before making further changes.');
      }
    } finally {
      if (active()) {
        proxySaving = false;
        redraw();
      }
    }
  };
  const saveCredential = async (): Promise<void> => {
    if (!editingSourceId || saving) return;
    const targetSourceId = editingSourceId;
    const validated = validateSourceCredentialInput(secretInput);
    if (!validated.ok) {
      const name = getSourceDisplayName(targetSourceId);
      modalError = {
        kind: 'source-credential-invalid', title: tr(`保存 ${name} 凭据：格式无效`, `Save ${name} credentials: Invalid format`),
        description: validated.message, retryable: false, diagnostics: [],
      };
      if (active()) redraw();
      return;
    }
    saving = true;
    modalError = '';
    if (active()) redraw();
    try {
      const result = await context.call('sources.credentials.set', { sourceId: targetSourceId, secret: validated.value }, crypto.randomUUID());
      if (!active()) { secretInput = ''; return; }
      sources = sources.map(item => item.sourceId === result.sourceId
        ? { ...item, credentialConfigured: result.credentialConfigured }
        : item);
      secretInput = '';
      modalError = '';
      editingSourceId = undefined;
      context.invalidate('');
      const sourceName = getSourceDisplayName(targetSourceId);
      context.notify(tr(`已保存 ${sourceName} 凭据到本机系统凭据库。`, `Saved ${sourceName} credentials to this device’s system credential store.`));
    } catch (cause) {
      if (!active()) return;
      const name = getSourceDisplayName(targetSourceId);
      modalError = presentUiError(cause, 'host', { operation: tr(`保存 ${name} 凭据`, `Save ${name} credentials`), sensitive: true });
      if (modalError.kind === 'generic') modalError.description = tr(
        '请解锁系统凭据库并允许 MintCat 访问，刷新状态后核对是否已保存。请勿将凭据发给他人。',
        'Unlock the system credential store and allow access. Refresh the status to check whether the credential was saved. Do not share it.');
    } finally {
      if (active()) {
        saving = false;
        redraw();
      }
    }
  };
  const clearCredential = async (sourceId: RemoteSourceId): Promise<void> => {
    if (clearingSourceId) return;
    clearingSourceId = sourceId;
    clearError = undefined;
    if (active()) redraw();
    try {
      const result = await context.call('sources.credentials.clear', { sourceId }, crypto.randomUUID());
      if (!active()) return;
      sources = sources.map(item => item.sourceId === result.sourceId
        ? { ...item, credentialConfigured: result.credentialConfigured }
        : item);
      context.invalidate('');
      const sourceName = getSourceDisplayName(sourceId);
      context.notify(tr(`已清除 ${sourceName} 已保存的凭据。`, `Cleared saved ${sourceName} credentials.`));
    } catch (cause) {
      const name = getSourceDisplayName(sourceId);
      if (active()) {
        clearError = presentUiError(cause, 'host', { operation: tr(`清除 ${name} 凭据`, `Clear ${name} credentials`), sensitive: true });
        if (clearError.kind === 'generic') clearError.description = tr(
          '请检查系统凭据库权限，再点「刷新状态」核对是否已清除。',
          'Check access to the system credential store, then refresh the status to see whether the credential was removed.');
      }
    } finally {
      if (active()) {
        clearingSourceId = '';
        redraw();
      }
    }
  };

  function problem(error: UiErrorPresentation) {
    return h(UiErrorNotice, { error, hideAction: error.action === 'proxy' });
  }

  const directoryRow = (title: string, action: string, path?: string) =>
    h('div', { className: 'settings-flat-row' },
      h('div', { className: 'settings-flat-row-info' },
        h('div', { className: 'settings-flat-row-title' }, title),
        h('div', { className: 'settings-flat-row-desc settings-directory-path' },
          path || (loading || loadError || directoryError ? '—' : tr('未读到路径，请检查后台连接后刷新。', 'Check the background connection and refresh to read this path.')))),
      h(Antd.Button, {
        size: 'small',
        icon: h(Icons.FolderOpenOutlined),
        disabled: !path,
        onClick: () => {
          if (!path) return;
          void openDataDir(path).catch(cause => {
            if (!active()) return;
            directoryError = {
              ...presentUiError(cause, 'host', { operation: action }),
              description: tr('无法自动打开目录，请手动前往显示的路径。', 'Could not open the directory. Open the displayed path manually.'),
            };
            redraw();
          });
        },
      }, action));

  function RuntimeView() {
    const [, setTick] = React.useState(0);
    const credentialIssue = React.useRef<HTMLDivElement>(null);
    React.useLayoutEffect(() => {
      if (modalError) credentialIssue.current?.scrollIntoView?.({ block: 'nearest' });
    }, [modalError]);
    redraw = () => setTick(v => v + 1);
    const gameModules = (inventory?.modules ?? []).filter(item => item.game);
    const modalGuide = editingSourceId ? getSourceAuthGuide(editingSourceId) : undefined;
    const editingSource = editingSourceId ? sources.find(item => item.sourceId === editingSourceId) : undefined;

    const { createPortal } = getSharedRuntime();
    const pageActionsNode = h(Antd.Button, {
      size: 'small', icon: h(Icons.ReloadOutlined, { spin: loading }), disabled: loading || proxySaving,
      onClick: () => context.guard(load)(),
    }, tr('刷新状态', 'Refresh status'));
    return h('div', { className: 'settings-page-shell mc-settings-sheet' },
      context.pageActions
        ? createPortal(pageActionsNode, context.pageActions)
        : h('div', { className: 'settings-section-header' }, pageActionsNode),
      loadError ? problem(loadError) : null,

      sources.length || inventory && !loadError ? h('section', null,
        h('h3', { className: 'settings-group-title' }, tr('模组来源', 'Mod sources')),
        clearError ? problem(clearError) : null,
        sources.length
          ? h('div', { className: 'settings-row-list' }, ...sources.map(source => {
            const guide = getSourceAuthGuide(source.sourceId);
            const dotClass = SOURCE_DOT_CLASSES[source.sourceId] ?? '';
            const configured = Boolean(source.credentialConfigured);
            const remoteId = isRemoteSourceId(source.sourceId) ? source.sourceId : undefined;
            return h('div', { key: source.sourceId, className: 'settings-flat-row' },
              h('div', { className: 'settings-flat-row-info' },
                h('div', { className: 'settings-item-title-row' },
                  h('span', { className: `settings-source-dot ${dotClass}` }),
                  h('span', { className: 'settings-flat-row-title' }, guide?.sourceName ?? getSourceDisplayName(source.sourceId)),
                  h(Antd.Tag, { color: configured ? 'success' : 'warning' }, configured ? tr('已配置凭据', 'Credentials configured') : tr('未配置凭据', 'No credentials configured'))),
                guide ? h('div', { className: 'settings-flat-row-desc' }, guide.credentialLabel) : null),
              remoteId ? h('div', { className: 'settings-source-actions' },
                h(Antd.Button, {
                  size: 'small',
                  icon: h(Icons.KeyOutlined),
                  disabled: clearingSourceId === remoteId,
                  onClick: () => openModal(remoteId),
                }, configured ? tr('更换凭据', 'Replace credentials') : tr('配置凭据', 'Set credentials')),
                configured ? h(Antd.Button, {
                  size: 'small',
                  danger: true,
                  loading: clearingSourceId === remoteId,
                  onClick: () => context.guard(() => clearCredential(remoteId))(),
                }, tr('清除凭据', 'Clear credentials')) : null) : null);
          }))
          : h('div', { className: 'settings-flat-row' },
            h('div', { className: 'settings-flat-row-info' },
              h('div', { className: 'settings-flat-row-title' }, tr('暂无已启用的在线来源', 'No enabled online sources')),
              h('div', { className: 'settings-flat-row-desc' }, tr('仍可通过本地导入管理离线模组文件。', 'You can still import local mod files.'))))) : null,

      h('section', null,
        h('h3', { className: 'settings-group-title' }, tr('网络', 'Network')),
        proxyRevision === undefined
          ? loading ? h('p', { className: 'settings-flat-row-desc', role: 'status' }, tr('正在读取设置…', 'Reading settings…'))
            : proxyError ? problem(proxyError) : null
          : h('div', { className: 'settings-row-list' },
          h('div', { className: 'settings-flat-row' },
            h('div', { className: 'settings-flat-row-info' },
              h('div', { className: 'settings-flat-row-title' }, tr('代理模式', 'Proxy mode')),
              h('div', { className: 'settings-flat-row-desc' }, tr('用于搜索、下载和助手。直连不读取环境变量。', 'Applies to search, downloads and the assistant. Direct mode ignores environment variables.'))),
            h(Antd.Select<NetworkProxyMode>, {
              size: 'small',
              style: { width: 170 },
              value: proxyMode,
              'aria-label': tr('代理模式', 'Proxy mode'),
              disabled: loading || proxySaving,
              options: [
                { value: 'direct', label: tr('直连（默认）', 'Direct (default)') },
                { value: 'steamcommunity302', label: tr('302 加速', 'Steamcommunity 302') },
                { value: 'manual', label: tr('手动 HTTP 代理', 'Manual HTTP proxy') },
              ],
              onChange: (value: NetworkProxyMode) => { proxyMode = value; proxyError = ''; proxyMessage = ''; redraw(); },
            })),
          proxyMode !== 'direct' ? h('div', { className: 'settings-flat-row' },
            h('div', { className: 'settings-flat-row-info' },
              h('div', { className: 'settings-flat-row-title' }, tr('代理服务器地址', 'Proxy server address')),
              h('div', { className: 'settings-flat-row-desc' }, proxyMode === 'steamcommunity302'
                ? tr('请先启动 Steamcommunity 302。若修改过 302 的 HTTP 监听端口，请使用手动代理。', 'Start Steamcommunity 302 first. Use Manual HTTP proxy if you changed its HTTP port.')
                : tr('支持 http:// 或 https:// 协议，例如 http://127.0.0.1:7890。', 'Use http:// or https://, for example http://127.0.0.1:7890.'))),
            h(proxyMode === 'manual' ? Antd.Input.Password : Antd.Input, {
              autoComplete: 'off',
              spellCheck: false,
              size: 'small',
              style: { width: 260 },
              value: proxyMode === 'steamcommunity302' ? STEAMCOMMUNITY_302_PROXY : proxyUrl,
              placeholder: 'http://127.0.0.1:7890',
              'aria-label': tr('代理服务器地址', 'Proxy server address'),
              disabled: loading || proxySaving,
              readOnly: proxyMode === 'steamcommunity302',
              onChange: (event: { target: { value: string } }) => { proxyUrl = event.target.value; proxyError = ''; proxyMessage = ''; redraw(); },
            })) : null,
          h('div', { className: 'settings-flat-row' },
            h('div', { className: 'settings-flat-row-info' },
              proxyError
                ? problem(proxyError)
                : proxyMessage
                  ? h(Antd.Typography.Text, { type: 'success' }, proxyMessage)
                  : h('div', { className: 'settings-flat-row-desc' }, tr('保存后立即生效。', 'Changes take effect when saved.'))),
            h(Antd.Button, {
              size: 'small',
              type: 'primary',
              className: 'glass-primary-action',
              loading: proxySaving,
              disabled: loading,
              onClick: () => context.guard(saveProxy)(),
            }, tr('保存代理设置', 'Save proxy settings'))))),

      inventory ? h('section', null,
        h('h3', { className: 'settings-group-title' }, tr('游戏支持插件', 'Game support plugins')),
        gameModules.length
          ? h('div', { className: 'settings-row-list' }, ...gameModules.map(mod => {
            const game = mod.game!;
            const variants = game.descriptor?.variants.length ?? 0;
            return h('div', { key: mod.moduleId, className: 'settings-flat-row' },
              h('div', { className: 'settings-flat-row-info' },
                h('div', { className: 'settings-item-title-row' },
                  h('span', { className: 'settings-flat-row-title' }, game.displayName),
                  h(Antd.Tag, { color: mod.enabled ? 'success' : 'default' }, mod.enabled ? tr('已启用', 'Enabled') : tr('未启用', 'Disabled'))),
                h('div', { className: 'settings-flat-row-desc' }, variants
                  ? tr(`支持 ${countFormat.format(variants)} 个游戏版本`, `Supports ${countFormat.format(variants)} ${variants === 1 ? 'game variant' : 'game variants'}`)
                  : tr('已签名的游戏支持插件', 'Signed game support plugin'))),
              mod.enabled && game.descriptor
                ? h(Antd.Button, { size: 'small', onClick: () => onNavigateRoute(`/${mod.moduleId}/settings`) }, tr('游戏设置', 'Game settings'))
                : null);
          }))
          : h('p', { className: 'settings-flat-row-desc' },
            tr('安装已签名的游戏支持插件后，可在这里打开游戏设置。', 'Install a signed game support plugin to open its settings here.'))) : null,

      h('section', null,
        h('h3', { className: 'settings-group-title' }, tr('本机与后台', 'Local files & background service')),
        directoryError ? problem(directoryError) : null,
        h('div', { className: 'settings-row-list' },
          h('div', { className: 'settings-flat-row' },
            h('div', { className: 'settings-flat-row-title' }, tr('下载缓存', 'Download cache')),
            h(Antd.Button, { size: 'small', onClick: () => navigateUi('storage') }, tr('管理存储空间', 'Manage storage'))),
          directoryRow(tr('配置目录', 'Configuration directory'), tr('打开配置目录', 'Open configuration directory'), directories?.configDir),
          directoryRow(tr('数据目录', 'Data directory'), tr('打开目录', 'Open directory'), directories?.dataDir),
          h('div', { className: 'settings-flat-row' },
            h('div', { className: 'settings-flat-row-info' },
              h('div', { className: 'settings-flat-row-title' }, tr('后台服务', 'Background service')),
              h('div', { className: 'settings-flat-row-desc' }, tr('查看连接、日志、安全模式和恢复点。', 'Check the connection, logs, safe mode and recovery points.'))),
            h(Antd.Button, { size: 'small', icon: h(Icons.ToolOutlined), onClick: onOpenRescue }, tr('诊断与恢复', 'Diagnostics & recovery'))))),

      h(Antd.Modal, {
        open: Boolean(editingSourceId && modalGuide),
        title: modalGuide
          ? editingSource?.credentialConfigured
            ? tr(`更换 ${modalGuide.sourceName} 凭据`, `Replace ${modalGuide.sourceName} credentials`)
            : tr(`配置 ${modalGuide.sourceName} 凭据`, `Set ${modalGuide.sourceName} credentials`)
          : tr('配置来源凭据', 'Set source credentials'),
        okText: tr('保存凭据', 'Save credentials'),
        cancelText: tr('取消', 'Cancel'),
        confirmLoading: saving,
        destroyOnHidden: true,
        centered: true,
        styles: { body: { maxHeight: 'calc(100vh - 164px)', overflowY: 'auto' } },
        okButtonProps: { disabled: saving || !secretInput.trim(), className: 'glass-primary-action' },
        onCancel: closeModal,
        onOk: () => context.guard(saveCredential)(),
      }, modalGuide ? h('div', { className: 'settings-cred-modal' },
        h('div', { className: 'settings-cred-portal' },
          h('div', { className: 'settings-cred-portal-info' },
            h('span', { className: 'settings-cred-portal-label' }, tr(`官方获取入口 · ${modalGuide.portalName}`, `Official credential portal · ${modalGuide.portalName}`)),
            h('a', {
              href: modalGuide.portalUrl,
              target: '_blank',
              rel: 'noopener noreferrer',
              className: 'settings-cred-portal-url',
              onClick: (event: { preventDefault(): void }) => { event.preventDefault(); openPortal(modalGuide.portalUrl); },
            }, modalGuide.portalUrl, ' ', h(Icons.ExportOutlined))),
          h('div', { className: 'settings-cred-portal-actions' },
            h(Antd.Button, { size: 'small', icon: h(Icons.ExportOutlined), onClick: () => openPortal(modalGuide.portalUrl) }, modalGuide.actionLabel),
            h(Antd.Button, { size: 'small', icon: h(copiedUrl === modalGuide.portalUrl ? Icons.CheckOutlined : Icons.CopyOutlined), onClick: () => copyPortal(modalGuide.portalUrl) }, copiedUrl === modalGuide.portalUrl ? tr('已复制', 'Copied') : tr('复制链接', 'Copy link')))),
        h('ol', { className: 'settings-cred-steps' }, ...modalGuide.steps.map((step, index) => h('li', { key: index }, step))),
        h('div', { className: 'settings-cred-field' },
          h('label', { className: 'settings-cred-field-label', htmlFor: 'settings-source-cred-input' }, modalGuide.credentialLabel),
          h(Antd.Input.Password, {
            id: 'settings-source-cred-input',
            value: secretInput,
            placeholder: modalGuide.placeholder,
            'aria-label': tr('来源凭据输入框', 'Source credentials'),
            autoComplete: 'off',
            visibilityToggle: false,
            spellCheck: false,
            allowClear: true,
            disabled: saving,
            onChange: (event: { target: { value: string } }) => {
              secretInput = event.target.value;
              if (modalError) modalError = '';
              redraw();
            },
            onPressEnter: () => {
              if (!saving && secretInput.trim()) context.guard(saveCredential)();
            },
          }),
          modalError ? h('div', { ref: credentialIssue }, h(UiErrorNotice, { error: modalError, hideAction: true })) : null),
        h('div', { className: 'settings-cred-note' },
          h(Icons.LockOutlined),
          h('span', null, tr('凭据将直接加密保存在本机系统凭据库中，不会以明文写入配置文件、数据库或日志。', 'Credentials are encrypted in this device’s system credential store and never written in plain text to configuration files, databases, or logs.')))) : null));
  }

  const view = mountReactView(root, h(RuntimeView));
  const sub = context.onInventoryChanged(() => { context.guard(load)(); });
  context.guard(load)();

  return {
    dispose() {
      alive = false;
      clearCopyTimer();
      secretInput = '';
      modalError = '';
      sub.dispose();
      view.dispose();
    },
  };
}
