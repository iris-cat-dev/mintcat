import { COMMAND_SPECS } from '@mintcat/sdk-ts';
import type { CommandName, CommandParams, CommandResult } from '@mintcat/sdk-ts';
import { Disposables, QueryCache, SessionStore, UserFacingError, createOnlineModJobs, getLastUiSelection, getSharedRuntime, kit, mountGameSettings, mountReactView, openConfirmDialog, presentUiError, publishUiSelection, renderUiError, subscribeUiSelection, tr } from '@mintcat/sdk-ui';
import type { Disposable, GameModuleList, PageMount, UiContext, UiNavigationIcon, UiOnlineModJobs } from '@mintcat/sdk-ui';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { createLibraryPages, mountGameDirectories, type LibraryPages } from '../../../modules/library/ui';
import { mountSearch } from '../../../modules/ui-search/ui';
import { mountInstall } from '../../../modules/install/ui';
import { mountBackupPage } from '../../../modules/feature-backup/ui';
import { mountAgentPage, type AgentPanel } from '../../../modules/feature-agent/ui';
import '../../../modules/library/ui/library.css';
import '../../../modules/ui-search/ui/styles.css';
import '../../../modules/install/ui/styles.css';
import '../../../modules/feature-backup/ui/styles.css';
import '../../../modules/feature-agent/ui/styles.css';
import { requestApplication } from './daemon';
import { monitorModLinks } from './clipboard-monitor';
import { publishNotification } from './chrome-notifications';
import { mountAppearanceSettings, mountRuntimeSettings, mountStorageSettings } from './settings-overview';
import { mountOnboarding, type LegacyDataDirectory, type OnboardingOptions } from './onboarding';

interface Page {
  moduleId: string; route: string; title: string; subtitle?: string; icon: UiNavigationIcon;
  placement: 'sidebar' | 'titlebar' | 'settings'; settingsGroup?: 'system' | 'game';
  gameId?: string;
  mount: PageMount;
}
interface MountedPage { page: Page | typeof onboardingPage; disposable?: Disposable; controller: AbortController; lifetime: Disposables; dirty: boolean }
type MountedAgent = MountedPage & { disposable?: AgentPanel };
export interface WorkbenchOptions {
  firstRunSetup?: boolean;
  actionsRoot?: HTMLElement;
  detectLegacyDirectories?: () => Promise<LegacyDataDirectory[]>;
  openLegacyDirectory?: (directoryPath: string) => Promise<void>;
}
type SetupEntry = Pick<OnboardingOptions, 'initialStep' | 'initialImportMode'>;

const agentPage = { moduleId: 'mintcat.feature.agent', route: '/mintcat.feature.agent/agent', title: tr('Agent 助手', 'Agent assistant'), icon: 'robot', placement: 'titlebar', mount: mountAgentPage } satisfies Page;

const libraryRoute = '/mintcat.library/library';
const legacyGameDirectoriesRoute = '/mintcat.library/game-directories';
const storageRoute = '/mintcat.desktop/storage';
const setupRoute = '/mintcat.desktop/setup';
const onboardingPage = { moduleId: 'mintcat.desktop', route: setupRoute, title: tr('首次使用引导', 'First-run setup'), placement: 'onboarding' } as const;
const setupDismissedKey = 'workbench/setup-dismissed';
const emptyGameSettingsPage: Page = {
  moduleId: 'mintcat.library',
  route: legacyGameDirectoriesRoute,
  title: tr('游戏设置', 'Game settings'),
  icon: 'settings',
  placement: 'settings',
  settingsGroup: 'game',
  mount: mountGameDirectories,
};
const createBuiltinPages = ({ mountLibrary, mountDownloads }: LibraryPages): readonly Page[] => [
  { moduleId: 'mintcat.library', route: libraryRoute, title: tr('模组管理', 'Mod Library'), icon: 'home', placement: 'sidebar', mount: mountLibrary },
  { moduleId: 'mintcat.ui.search', route: '/mintcat.ui.search/search', title: tr('在线模组', 'Browse mods'), icon: 'search', placement: 'sidebar', mount: mountSearch },
  { moduleId: 'mintcat.library', route: '/mintcat.library/downloads', title: tr('任务中心', 'Task Center'), icon: 'downloads', placement: 'sidebar', mount: mountDownloads },
  agentPage,
  { moduleId: 'mintcat.install', route: '/mintcat.install/tasks', title: tr('安装与打包', 'Install & package'), icon: 'install', placement: 'titlebar', mount: mountInstall },
  { moduleId: 'mintcat.desktop.storage', route: storageRoute, title: tr('存储空间', 'Storage'), icon: 'storage', placement: 'settings', settingsGroup: 'system', mount: mountStorageSettings },
  {
    moduleId: 'mintcat.desktop.appearance',
    route: '/mintcat.desktop/settings',
    title: tr('外观偏好', 'Appearance'),
    icon: 'settings',
    placement: 'settings',
    settingsGroup: 'system',
    mount: root => mountAppearanceSettings(root),
  },
  {
    moduleId: 'mintcat.feature.backup',
    route: '/mintcat.feature.backup/backups',
    title: tr('备份恢复', 'Backup & restore'),
    icon: 'cloud',
    placement: 'settings',
    settingsGroup: 'system',
    mount: mountBackupPage,
  },
  {
    moduleId: 'mintcat.desktop.runtime',
    route: '/mintcat.desktop/runtime',
    title: tr('网络来源', 'Network & sources'),
    icon: 'proxy',
    placement: 'settings',
    settingsGroup: 'system',
    mount: (root, context) => mountRuntimeSettings(
      root,
      context,
      route => { window.location.hash = `#${route}`; },
      () => { window.dispatchEvent(new CustomEvent('mintcat-open-rescue')); },
    ),
  },
];

export class Workbench implements Disposable {
  private readonly session: SessionStore;
  private readonly onlineModJobs: UiOnlineModJobs;
  private readonly queries = new QueryCache();
  private readonly inventoryEvents = new EventTarget();
  private readonly navigation = kit.element('nav');
  private readonly content = kit.element('section');
  private readonly workspace = kit.element('div');
  private readonly bodyRow = kit.element('div');
  private readonly routes = kit.element('div');
  private readonly auxiliaryRoot = kit.element('section');
  private readonly gamesPanel = kit.element('details');
  private readonly notice = kit.element('div');
  private sidebarView?: Disposable;
  private renderedPages?: readonly Page[];
  private storageOrigin?: string;
  private readonly returnFromStorage = (): void => { void this.navigate(this.storageOrigin ?? libraryRoute); };
  private mounted?: MountedPage;
  private auxiliary?: MountedAgent;
  private readonly libraryController = new AbortController();
  private readonly builtinPages: readonly Page[];
  private pages: readonly Page[];
  private inventory?: GameModuleList;
  private inventoryFailureTitle?: string;
  private route: string;
  private closed = false;
  private pageOpened = false;
  private refreshing?: Promise<void>;
  private noticeTimer?: number;
  private readonly inventoryTimer?: number;
  private readonly stopClipboardMonitor: () => void;
  private readonly hashHandler = (): void => { void this.navigate(location.hash.slice(1)); };
  private readonly openSetup = (event: Event): void => {
    const detail = (event as CustomEvent<{ step?: SetupEntry['initialStep']; importMode?: SetupEntry['initialImportMode'] }>).detail;
    void this.navigate(setupRoute, this.route === setupRoute, { initialStep: detail?.step ?? 'welcome', initialImportMode: detail?.importMode });
  };
  private readonly finishSetup = (): void => {
    if (this.closed || this.route !== setupRoute) return;
    this.session.set(setupDismissedKey, 1, true);
    void this.navigate(libraryRoute);
  };
  private readonly beforeUnload = (event: BeforeUnloadEvent): void => {
    if (this.mounted?.dirty || this.auxiliary?.dirty) { event.preventDefault(); event.returnValue = ''; }
  };
  private readonly renderErrorHandler = (event: Event): void => {
    const { root, error } = (event as CustomEvent<{ root: HTMLElement; error: Error }>).detail;
    if (this.closed) return;
    if (this.mounted && this.content.contains(root)) this.pageError(error);
    else if (this.auxiliary && this.auxiliaryRoot.contains(root)) { this.unmountAuxiliary(); this.showFailure(error, 'assistant'); }
  };
  private readonly navigationHandler = (event: Event): void => {
    const { icon, volume } = (event as CustomEvent<{ icon: UiNavigationIcon; volume?: string }>).detail;
    if (icon === 'diagnostics') { window.dispatchEvent(new Event('mintcat-open-rescue')); return; }
    if (icon === 'local') {
      void this.navigate('/mintcat.library/library').then(() => {
        window.dispatchEvent(new CustomEvent('mintcat-open-import-modal', { detail: { tab: 'local' } }));
      });
      return;
    }
    const page = this.pages.find(item => item.icon === icon);
    if (page) void this.navigate(icon === 'settings' ? legacyGameDirectoriesRoute : page.route, false, undefined, volume);
  };
  private readonly openCloudSync = async (): Promise<void> => {
    const route = '/mintcat.feature.backup/backups';
    await this.navigate(route);
    if (this.mounted?.page.route === route) {
      this.content.querySelector<HTMLElement>('#cloud-snapshot-sync')?.focus();
      this.content.querySelector('#cloud-snapshot-sync')?.scrollIntoView({ block: 'start' });
    }
  };

  constructor(private root: HTMLElement, private dataDir: string, private rescue: (error: unknown) => void, gamesContainer?: HTMLElement, navigationRoot?: HTMLElement, private toolbarRoot?: HTMLElement, private readonly options: WorkbenchOptions = {}) {
    this.session = new SessionStore(window.localStorage, `mintcat.workbench.session.v1/${encodeURIComponent(dataDir)}`);
    this.onlineModJobs = createOnlineModJobs(this.session);
    this.builtinPages = createBuiltinPages(createLibraryPages({
      ...this.applicationContext(this.libraryController.signal),
      onlineModJobs: this.onlineModJobs,
      openNexusDownload: isTauri() ? async actionId => {
        try {
          await invoke('open_nexus_download', { dataDir, actionId });
          if (this.notice.dataset.source === 'downloads') this.clearNotice();
        } catch {
          throw new UserFacingError(tr(
            '未能打开 Nexus Mods 下载窗口。请在「任务中心」重新打开窗口，或取消下载。',
            'Could not open the Nexus Mods download window. Reopen it in Task Center or cancel the download.',
          ), undefined, 'downloads');
        }
      } : undefined,
      reportFailure: error => { if (!this.closed) this.showFailure(error, 'downloads'); },
    }));
    this.pages = [...this.builtinPages, emptyGameSettingsPage];
    this.route = this.session.get('workbench/route', 1, '');
    this.navigation.ariaLabel = tr('工作台导航', 'Workbench navigation'); this.navigation.className = 'app-sidebar';
    this.workspace.className = 'workbench-content';
    this.bodyRow.className = 'workbench-body';
    const gameSwitcher = kit.element('div'); gameSwitcher.id = 'mc-game-switcher';
    this.routes.className = 'mc-navigation-pages';
    this.navigation.append(gameSwitcher, this.routes);
    this.content.className = 'module-page'; this.auxiliaryRoot.className = 'module-panel-host';
    this.notice.role = 'status'; this.notice.className = 'module-notice';
    this.gamesPanel.className = 'game-plugins';
    this.bodyRow.append(this.content);
    this.workspace.append(this.notice, this.bodyRow);
    (navigationRoot ?? root).append(this.navigation);
    root.append(this.workspace, this.auxiliaryRoot);
    (gamesContainer ?? this.workspace).append(this.gamesPanel);
    window.addEventListener('hashchange', this.hashHandler);
    window.addEventListener('beforeunload', this.beforeUnload);
    window.addEventListener('mintcat-ui-navigate', this.navigationHandler);
    window.addEventListener('mintcat-storage-back', this.returnFromStorage);
    window.addEventListener('mintcat-open-cloud-sync', this.openCloudSync);
    window.addEventListener('mintcat-open-setup', this.openSetup);
    window.addEventListener('mintcat-finish-setup', this.finishSetup);
    window.addEventListener('mintcat-ui-render-error', this.renderErrorHandler);
    this.inventoryTimer = window.setInterval(() => { void this.refresh(); }, 10_000);
    this.stopClipboardMonitor = monitorModLinks(async clipboardText => {
      if (!this.mounted || this.mounted.dirty || this.route === setupRoute) return false;
      await this.navigate(libraryRoute);
      if (this.mounted?.page.route !== libraryRoute) return false;
      window.dispatchEvent(new CustomEvent('mintcat-open-import-modal', { detail: { clipboardText } }));
      return true;
    });
  }

  refresh(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.refreshing) return this.refreshing;
    const pending = this.refreshInventory().finally(() => { if (this.refreshing === pending) this.refreshing = undefined; });
    this.refreshing = pending;
    return pending;
  }
  private async refreshInventory(): Promise<void> {
    try {
      const inventory = await requestApplication<GameModuleList>(this.dataDir, 'modules.list', {});
      if (this.closed) return;
      const changed = JSON.stringify(this.inventory?.modules) !== JSON.stringify(inventory.modules);
      this.inventory = inventory;
      if (changed) {
        const games = inventory.modules.flatMap(module => module.enabled && module.game?.descriptor ? [{ moduleId: module.moduleId, game: module.game }] : []);
        const gameSettingPages: Page[] = games.length
          ? games.map(({ moduleId, game }): Page => ({
            moduleId,
            route: `/${moduleId}/settings`,
            title: game.displayName,
            subtitle: tr('安装目录与运行参数', 'Installations & runtime options'),
            icon: 'settings',
            placement: 'settings',
            settingsGroup: 'game',
            gameId: game.gameId,
            mount: (root, context) => mountGameSettings(root, context, game.gameId, { embedded: true }),
          }))
          : [emptyGameSettingsPage];
        this.pages = [...this.builtinPages, ...gameSettingPages];
        this.gamesPanel.replaceChildren(kit.element('summary', tr('游戏支持插件', 'Game support plugins')));
        for (const module of inventory.modules) {
          if (!module.game) continue;
          const row = kit.element('div'); row.className = 'game-plugin-row';
          const name = kit.element('span', module.game.displayName); name.className = 'game-plugin-name';
          const badge = kit.element('span', module.enabled ? tr('已启用', 'Enabled') : tr('未启用', 'Disabled'));
          badge.className = `game-plugin-badge ${module.enabled ? 'game-plugin-badge--enabled' : 'game-plugin-badge--disabled'}`;
          row.append(name, badge);
          if (module.digest) {
            const digest = kit.element('code', `${module.digest.slice(0, 19)}…`);
            digest.className = 'game-plugin-digest';
            digest.title = module.digest;
            row.append(digest);
          }
          this.gamesPanel.append(row);
        }
        if (!games.length) {
          const empty = kit.element('p', tr('尚未安装游戏支持插件；模组管理、备份恢复和 Agent 助手仍可使用。', 'No game support plugins are installed. You can still use Mod Library, Backup & restore, and Agent assistant.'));
          empty.className = 'game-plugin-empty';
          this.gamesPanel.append(empty);
        }
        window.dispatchEvent(new CustomEvent('mintcat-ui-contributions', { detail: {
          icons: [...new Set([...this.pages.map(page => page.icon), 'settings'])],
          games: inventory.modules.flatMap(module => module.enabled && module.game ? [{ gameId: module.game.gameId, displayName: module.game.displayName }] : []),
        } }));
        this.renderSlots();
        this.inventoryEvents.dispatchEvent(new Event('inventory'));
      }
      if (!this.pageOpened) {
        const route = location.hash.slice(1) || this.route;
        const openSetup = this.options.firstRunSetup && await this.shouldOpenSetup(route);
        if (!this.pageOpened) await this.navigate(openSetup ? setupRoute : route, true);
      }
      if (this.inventoryFailureTitle && this.notice.dataset.source === 'inventory') this.clearNotice();
      this.inventoryFailureTitle = undefined;
      if (!this.closed) window.dispatchEvent(new CustomEvent('mintcat-connection', { detail: true }));
    } catch (error) {
      if (!this.closed) {
        window.dispatchEvent(new CustomEvent('mintcat-connection', { detail: false }));
        if (!this.inventory) this.rescue(error);
        else this.showFailure(error, 'inventory');
      }
    }
  }
  private async shouldOpenSetup(route: string): Promise<boolean> {
    if (location.hash || (route && route !== libraryRoute) || this.session.get(setupDismissedKey, 1, false)) return false;
    // Existing installations should open directly, even if they predate the guide's completion marker.
    try {
      let cursor: string | undefined;
      do {
        const result: CommandResult['games.list'] = await requestApplication(this.dataDir, 'games.list', { pageSize: 100, ...(cursor ? { cursor } : {}) });
        if (result.items.some(game => game.installations.some(installation => installation.state === 'configured' && installation.rootPath))) return false;
        cursor = result.nextCursor;
      } while (cursor && !this.closed);
      return true;
    } catch {
      return false;
    }
  }
  private async allowDiscard(): Promise<boolean> {
    if (!this.mounted?.dirty) return true;
    const { confirmed } = await openConfirmDialog({
      title: tr('离开当前页面', 'Leave this page?'),
      description: tr('当前页面有未保存修改。离开后草稿将保留，后台任务会继续运行。', 'This page has unsaved changes. Your draft will be kept and background tasks will continue running.'),
      confirmText: tr('离开页面', 'Leave page'),
      cancelText: tr('留在此页', 'Stay here'),
      signal: this.mounted.controller.signal,
    });
    return confirmed;
  }
  private applicationContext(signal: AbortSignal): Pick<UiContext, 'call' | 'request' | 'signal'> {
    const active = (): boolean => !signal.aborted && !this.closed;
    const assertActive = (): void => { if (!active()) throw new DOMException('Page closed', 'AbortError'); };
    const check = (method: string): string => {
      assertActive();
      const spec = COMMAND_SPECS.find(spec => spec.method === method);
      if (!spec) throw new Error(`Unknown Application command: ${method}`);
      return spec.classification;
    };
    const request = async <T>(method: string, params: object, key?: string): Promise<T> => {
      const classification = check(method);
      const result = await requestApplication<T>(this.dataDir, method, params, key);
      // Accepted mutations and their JobRefs survive page disposal. Reads do not.
      if (classification === 'read') assertActive();
      return result;
    };
    return {
      signal,
      call: <M extends CommandName>(method: M, params: CommandParams[M], key?: string): Promise<CommandResult[M]> => request(method, params, key),
      request,
    };
  }
  private context(mounted: MountedPage, moduleIdOverride?: string): UiContext {
    const { page, controller, lifetime } = mounted; const signal = controller.signal;
    const moduleId = moduleIdOverride ?? page.moduleId;
    if (moduleIdOverride) lifetime.add({ dispose: () => this.queries.releasePending(`${moduleId}/`) });
    const active = (): boolean => !signal.aborted && !this.closed;
    const assertActive = (): void => { if (!active()) throw new DOMException('Page closed', 'AbortError'); };
    const workbench = this;
    return {
      ...this.applicationContext(signal), moduleId, kit, onlineModJobs: this.onlineModJobs,
      get toolbar() { return active() && mounted === workbench.mounted ? workbench.toolbarRoot : undefined; },
      get pageActions() {
        if (!active() || mounted !== workbench.mounted) return undefined;
        return workbench.options.actionsRoot
          ?? workbench.toolbarRoot?.closest('.title-bar')?.querySelector<HTMLElement>('#mc-page-actions')
          ?? undefined;
      },
      revealLocalMod: isTauri() ? async (originalPath, artifactDigest) => {
        assertActive();
        await invoke('reveal_local_mod', { dataDir: this.dataDir, originalPath, artifactDigest });
      } : undefined,
      query: async (key, load, ttl) => { assertActive(); const result = await this.queries.get(`${moduleId}/${key}`, load, ttl); assertActive(); return result; },
      invalidate: prefix => this.queries.invalidate(`${moduleId}/${prefix}`),
      state: (key, version, fallback) => this.session.get(`${moduleId}/${key}`, version, fallback),
      saveState: (key, version, value) => this.session.set(`${moduleId}/${key}`, version, value),
      dirty: value => { if (active()) mounted.dirty = value; },
      notify: (text, inboxSummary) => {
        if (!active()) return;
        this.showNotice(text);
        if (inboxSummary) publishNotification(inboxSummary);
      },
      guard: action => (...args) => { if (active()) Promise.resolve().then(() => { if (active()) return action(...args); }).catch(error => { if (active()) this.showFailure(error); }); },
      own: disposable => lifetime.add(disposable),
      onInventoryChanged: listener => {
        const handler = (): void => { if (active()) Promise.resolve().then(() => { if (active()) return listener(); }).catch(error => { if (active()) this.showFailure(error); }); };
        this.inventoryEvents.addEventListener('inventory', handler);
        return lifetime.add({ dispose: () => this.inventoryEvents.removeEventListener('inventory', handler) });
      },
      interval: (action, milliseconds) => {
        let pending = false;
        const timer = window.setInterval(() => {
          if (pending || !active()) return;
          pending = true;
          Promise.resolve().then(() => { if (active()) return action(); }).catch(error => { if (active()) this.showFailure(error); }).finally(() => { pending = false; });
        }, milliseconds);
        return lifetime.add({ dispose: () => clearInterval(timer) });
      },
    };
  }
  private clearNotice(): void {
    if (this.noticeTimer !== undefined) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = undefined;
    }
    this.notice.replaceChildren();
    delete this.notice.dataset.tone;
    delete this.notice.dataset.source;
  }
  private showNotice(text: string): void {
    this.clearNotice();
    this.notice.dataset.tone = 'info';
    this.notice.classList.remove('mc-error-box');
    const content = kit.element('span', text);
    content.className = 'module-notice-text';
    const dismiss = kit.button('×', () => { this.clearNotice(); });
    dismiss.className = 'module-notice-dismiss';
    dismiss.ariaLabel = tr('关闭提示', 'Dismiss notice');
    this.notice.replaceChildren(content, dismiss);
    this.noticeTimer = window.setTimeout(() => { this.clearNotice(); }, 5_000);
  }
  private showFailure(cause: unknown, source?: 'inventory' | 'assistant' | 'downloads'): void {
    const operation = source === 'inventory' ? tr('刷新游戏支持插件', 'Refresh game plugins')
      : source === 'downloads' ? tr('处理下载授权', 'Handle download authorization')
      : source === 'assistant' ? tr('打开助手', 'Open assistant') : this.mounted?.page.title;
    const error = presentUiError(cause, 'host', { operation });
    if (source === 'inventory' && this.inventoryFailureTitle === error.title) return;
    this.clearNotice();
    this.notice.dataset.tone = 'error';
    publishNotification(error);
    if (source === 'inventory') this.inventoryFailureTitle = error.title;
    if (source) this.notice.dataset.source = source;
    const body = kit.element('div');
    body.className = 'module-notice-error-body';
    renderUiError(body, error);
    const dismiss = kit.button('×', () => { this.clearNotice(); });
    dismiss.className = 'module-notice-dismiss';
    dismiss.ariaLabel = tr('关闭提示', 'Dismiss notice');
    this.notice.classList.remove('mc-error-box');
    this.notice.replaceChildren(body, dismiss);
  }
  private renderSlots(): void {
    if (this.closed) return;
    const { React, Icons, Antd } = getSharedRuntime(); const h = React.createElement;
    const currentPage = this.route === setupRoute ? onboardingPage : this.pages.find(page => page.route === this.route);
    this.navigation.hidden = currentPage?.placement === 'onboarding';
    if (this.renderedPages !== this.pages) {
      this.sidebarView?.dispose();
      const games = this.pages.filter(item => item.settingsGroup === 'game' && item.gameId);
      const selected = this.session.get<{ gameId?: string }>('mintcat.library/library', 1, {}).gameId;
      const GamePicker = () => {
        const [route, setRoute] = React.useState(this.route);
        React.useEffect(() => {
          const change = () => setRoute(this.route);
          window.addEventListener('mintcat-ui-active-page', change);
          return () => window.removeEventListener('mintcat-ui-active-page', change);
        }, []);
        const [id, setId] = React.useState(getLastUiSelection()?.gameId ?? selected);
        React.useEffect(() => subscribeUiSelection(value => setId(value.gameId)), []);
        if (this.pages.some(page => page.route === route && page.placement === 'sidebar')) return null;
        const game = games.find(item => item.gameId === id) ?? games[0];
        if (!game) return h('button', { className: 'mc-game-setup', onClick: () => this.openSetup(new CustomEvent('mintcat-open-setup', { detail: { step: 'games' } })) }, h(Icons.PlusOutlined), h('span', null, tr('关联游戏', 'Set up a game')));
        return h('div', { className: 'library-game-picker', title: game.title },
          h(Antd.Select<string>, { className: 'library-game-select', 'aria-label': tr('切换游戏', 'Switch game'),
            prefix: h('span', { className: 'library-game-emblem' + (game.gameId === 'game:drg' ? ' library-game-emblem--drg' : '') }, game.gameId === 'game:drg' ? null : h(Icons.AppstoreOutlined)),
            value: game.gameId, options: games.map(item => ({ value: item.gameId!, label: item.title })), popupMatchSelectWidth: 238,
            onChange: async (gameId: string) => {
              const target = games.find(item => item.gameId === gameId)!;
              if (this.mounted?.page.placement === 'settings' && this.mounted.page.settingsGroup === 'game') {
                await this.navigate(target.route);
                if (this.route !== target.route) return;
              }
              publishUiSelection({ gameId, gameName: target.title });
            },
          }));
      };
      const link = (route: string, title: string, icon: typeof Icons.HomeOutlined) =>
        h(Antd.Tooltip, { key: route, title, placement: 'right', trigger: ['hover', 'focus'], mouseEnterDelay: 0.5, classNames: { root: 'mc-rail-hint' } },
          h('a', { className: 'sidebar-link', href: '#' + route, 'aria-label': title,
            onClick: (event: React.MouseEvent) => { event.preventDefault(); void this.navigate(route); },
          }, h(icon), h('span', { className: 'sidebar-label' }, title)));
      const entry = (icon: UiNavigationIcon, glyph: typeof Icons.HomeOutlined) => {
        const page = this.pages.find(item => item.icon === icon)!;
        return link(page.route, page.title, glyph);
      };
      this.sidebarView = mountReactView(this.routes, h(React.Fragment, null,
        h('div', { className: 'mc-other-game' }, h(GamePicker)),
        entry('home', Icons.AppstoreOutlined), entry('search', Icons.CompassOutlined), entry('downloads', Icons.ProfileOutlined),
        h('div', { className: 'sidebar-category' }, tr('设置', 'Settings')),
        link(legacyGameDirectoriesRoute, tr('游戏设置', 'Game settings'), Icons.ControlOutlined),
        entry('storage', Icons.HddOutlined), entry('cloud', Icons.HistoryOutlined), entry('proxy', Icons.GlobalOutlined), entry('settings', Icons.SettingOutlined),
        h('div', { className: 'mc-nap', 'aria-hidden': true })));
      this.renderedPages = this.pages;
    }
    const selectedRoute = currentPage?.placement === 'settings' && currentPage.settingsGroup === 'game' ? legacyGameDirectoriesRoute : this.route;
    for (const link of this.routes.querySelectorAll('a')) {
      link.ariaCurrent = link.hash === '#' + selectedRoute ? 'page' : null;
    }
    window.dispatchEvent(new CustomEvent('mintcat-ui-active-page', {
      detail: {
        route: this.route,
        title: currentPage?.title ?? '',
        placement: currentPage?.placement ?? 'sidebar',
      },
    }));
  }
  private openAgent(): void {
    if (this.closed) return;
    if (this.auxiliary) { this.auxiliary.disposable?.setOpen(true); return; }
    const mounted: MountedAgent = { page: agentPage, controller: new AbortController(), lifetime: new Disposables(), dirty: false };
    this.auxiliary = mounted;
    const pageRoot = kit.element('section'); pageRoot.dataset.module = agentPage.moduleId; this.auxiliaryRoot.replaceChildren(pageRoot);
    try {
      const panel = agentPage.mount(pageRoot, this.context(mounted));
      if (mounted.controller.signal.aborted) panel.dispose(); else mounted.disposable = panel;
    } catch (error) { if (!mounted.controller.signal.aborted) { this.unmountAuxiliary(); this.showFailure(error, 'assistant'); } }
  }
  private unmountAuxiliary(): void {
    const mounted = this.auxiliary; this.auxiliary = undefined;
    if (mounted) this.disposePage(mounted);
    this.auxiliaryRoot.replaceChildren();
  }
  async navigate(route: string, force = false, setupEntry?: SetupEntry, volume?: string): Promise<void> {
    if (this.closed) return;
    if (route === agentPage.route) {
      if (!this.mounted) await this.navigate(libraryRoute, true);
      else if (location.hash === `#${route}`) history.replaceState(null, '', `#${this.route}`);
      this.openAgent();
      return;
    }
    if (!force && route === this.route && this.mounted) return;
    if (!force && !await this.allowDiscard()) { if (!this.closed) history.replaceState(null, '', `#${this.route}`); return; }
    if (this.closed) return;
    this.clearNotice();
    this.auxiliary?.disposable?.setOpen(false);
    this.unmountPage();
    const [routePath, query] = route.split('?', 2);
    const resolvedRoute = routePath === legacyGameDirectoriesRoute
      ? this.resolveGameSettingsRoute(new URLSearchParams(query).get('gameId')) : route;
    const page = resolvedRoute === setupRoute ? onboardingPage : this.pages.find(page => page.route === resolvedRoute) ?? this.pages[0];
    this.pageOpened = true;
    const flags = document.documentElement.dataset;
    delete flags.storageVolume;
    delete flags.storageBack;
    if (page.route === storageRoute) {
      if (volume) flags.storageVolume = volume;
      if (this.route && this.route !== storageRoute) this.storageOrigin = this.route;
      if (this.storageOrigin) flags.storageBack = 'true';
    } else this.storageOrigin = undefined;
    this.route = page.route;
    if (page.placement !== 'onboarding') this.session.set('workbench/route', 1, this.route);
    this.renderSlots();
    history.replaceState(null, '', `#${this.route}`);
    const pageRoot = kit.element('section'); pageRoot.dataset.module = page.moduleId; this.content.replaceChildren(pageRoot);
    const mounted: MountedPage = { page, controller: new AbortController(), lifetime: new Disposables(), dirty: false }; this.mounted = mounted;
    try {
      const disposable = await (page.placement === 'onboarding'
        ? mountOnboarding(pageRoot, this.context(mounted, 'mintcat.feature.backup'), this.context(mounted, 'mintcat.library'), {
          ...setupEntry,
          detectLegacyDirectories: this.options.detectLegacyDirectories,
          openLegacyDirectory: this.options.openLegacyDirectory,
          onComplete: this.finishSetup,
          onDataChanged: () => this.queries.invalidate('mintcat.library/'),
        })
        : page.settingsGroup === 'game' && page.gameId
          ? this.mountUnifiedGameSettings(pageRoot, mounted, page)
          : page.mount(pageRoot, this.context(mounted)));
      if (this.mounted !== mounted || mounted.controller.signal.aborted) disposable.dispose(); else mounted.disposable = disposable;
    } catch (error) { if (!mounted.controller.signal.aborted) this.pageError(error); }
  }
  private resolveGameSettingsRoute(gameId: string | null): string {
    const gamePages = this.pages.filter(page => page.settingsGroup === 'game' && page.gameId);
    if (!gamePages.length) return legacyGameDirectoriesRoute;
    const savedLibrary = this.session.get<{ gameId?: string }>('mintcat.library/library', 1, {});
    const targetGameId = gameId ?? getLastUiSelection()?.gameId ?? savedLibrary.gameId;
    const matched = gamePages.find(page => page.gameId === targetGameId);
    return (matched ?? gamePages[0]).route;
  }
  private async mountUnifiedGameSettings(pageRoot: HTMLElement, mounted: MountedPage, page: Page): Promise<Disposable> {
    const gameId = page.gameId!;
    const disposables = new Disposables();
    const shell = kit.element('div');
    shell.className = 'settings-page-shell';
    const directoriesHost = kit.element('div');
    directoriesHost.className = 'settings-game-section';
    const paramsHost = kit.element('div');
    paramsHost.className = 'settings-game-section';
    shell.append(directoriesHost, paramsHost);
    pageRoot.append(shell);

    const libraryContext = this.context(mounted, 'mintcat.library');
    disposables.add(await mountGameDirectories(directoriesHost, libraryContext, { gameId, embedded: true }));
    if (mounted.controller.signal.aborted) { disposables.dispose(); return disposables; }

    const descriptor = this.inventory?.modules.find(module => module.enabled && module.game?.gameId === gameId)?.game?.descriptor;
    const hasSettingsSchema = Boolean(
      descriptor
      && Number.isSafeInteger(descriptor.settingsSchemaVersion)
      && descriptor.settingsSchemaVersion >= 1
      && descriptor.settingsSchema
      && typeof descriptor.settingsSchema === 'object'
      && descriptor.settingsSchema.properties,
    );
    if (hasSettingsSchema) {
      disposables.add(await mountGameSettings(paramsHost, this.context(mounted), gameId, { embedded: true }));
    } else {
      paramsHost.remove();
    }
    return disposables;
  }
  private pageError(error: unknown): void {
    const page = this.mounted?.page.title;
    this.unmountPage();
    const card = kit.element('div'); card.className = 'page-error-card';
    const heading = kit.element('h2', page ? tr(`无法加载「${page}」`, `Could not load “${page}”`) : tr('页面加载失败', 'Page failed to load'));
    heading.className = 'page-error-title';
    const failure = kit.element('div');
    const problem = presentUiError(error);
    renderUiError(failure, problem.kind === 'generic' ? {
      ...problem, title: tr('页面没有正常显示', 'Page could not be displayed'),
      description: tr('请重新加载此页。若仍无法打开，请检查后台状态，并复制技术详情反馈。', 'Reload this page. If it still fails, check service status and copy technical details for support.'),
    } : problem);
    const retry = kit.button(tr('重新加载页面', 'Reload page'), () => { void this.navigate(this.route, true); });
    retry.className = 'page-error-retry';
    card.append(heading, failure, retry);
    this.content.replaceChildren(card);
  }
  private disposePage(mounted: MountedPage): void {
    mounted.controller.abort(); this.queries.releasePending(`${mounted.page.moduleId}/`);
    try { mounted.disposable?.dispose(); } catch (error) { this.showFailure(error); }
    mounted.lifetime.dispose();
  }
  private unmountPage(): void {
    const mounted = this.mounted; this.mounted = undefined;
    if (mounted) this.disposePage(mounted);
  }
  dispose(): void {
    if (this.closed) return;
    this.closed = true; this.clearNotice(); this.unmountAuxiliary(); this.unmountPage(); clearInterval(this.inventoryTimer);
    this.stopClipboardMonitor();
    this.libraryController.abort();
    window.removeEventListener('hashchange', this.hashHandler); window.removeEventListener('beforeunload', this.beforeUnload);
    window.removeEventListener('mintcat-ui-navigate', this.navigationHandler); window.removeEventListener('mintcat-ui-render-error', this.renderErrorHandler);
    window.removeEventListener('mintcat-storage-back', this.returnFromStorage);
    delete document.documentElement.dataset.storageVolume;
    delete document.documentElement.dataset.storageBack;
    window.removeEventListener('mintcat-open-cloud-sync', this.openCloudSync);
    window.removeEventListener('mintcat-open-setup', this.openSetup);
    window.removeEventListener('mintcat-finish-setup', this.finishSetup);
    window.dispatchEvent(new CustomEvent('mintcat-ui-active-page', { detail: { route: '', title: '', placement: 'sidebar' } }));
    this.sidebarView?.dispose(); this.gamesPanel.remove(); this.navigation.remove();
    window.dispatchEvent(new CustomEvent('mintcat-ui-contributions', { detail: { icons: [], games: [] } }));
    this.root.replaceChildren();
  }
}
