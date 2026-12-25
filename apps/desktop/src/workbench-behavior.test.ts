// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import './ui-runtime';
import { Webview, type DragDropEvent } from '@tauri-apps/api/webview';
import { PhysicalPosition } from '@tauri-apps/api/dpi';
import { mockIPC, mockWindows, clearMocks } from '@tauri-apps/api/mocks';
import { getSharedRuntime, navigateUi, SessionStore, setUiTheme } from '@mintcat/sdk-ui';
import type { Disposable } from '@mintcat/sdk-ui';
import { requestApplication } from './daemon';
import { Workbench, type WorkbenchOptions } from './workbench';
import { mountChrome } from './chrome';
import { mountDesktop } from './bootstrap';
import * as windowSurface from './window-surface';
import type { GameSummary, ModSummary, ProfileSummary } from '@mintcat/sdk-ts';
import { MintcatRpcError } from '@mintcat/sdk-ts';

vi.mock('./daemon', () => ({ requestApplication: vi.fn(), hasNativeDaemonConnector: () => true }));
const { React } = getSharedRuntime();
const jobTimes = { createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
let workbench: Workbench | undefined;
beforeAll(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const jsdomEnvironment: unknown = Reflect.get(globalThis, 'jsdom');
  if (!jsdomEnvironment || typeof jsdomEnvironment !== 'object' || !('window' in jsdomEnvironment)) throw new Error('jsdom environment is required');
  const storageWindow = jsdomEnvironment.window;
  if (!storageWindow || typeof storageWindow !== 'object' || !('localStorage' in storageWindow) || !('sessionStorage' in storageWindow)) throw new Error('jsdom browser storage is required');
  vi.stubGlobal('localStorage', storageWindow.localStorage);
  vi.stubGlobal('sessionStorage', storageWindow.sessionStorage);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: (query: string) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }) });
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  localStorage.clear(); sessionStorage.clear(); history.replaceState(null, '', '/');
  vi.mocked(requestApplication).mockReset();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
});
afterEach(async () => {
  await React.act(async () => { workbench?.dispose(); workbench = undefined; setUiTheme('Pink'); });
  vi.useRealTimers(); vi.restoreAllMocks(); document.body.replaceChildren();
});

async function open(setup?: WorkbenchOptions) {
  const root = document.createElement('main'), toolbar = document.createElement('header'); document.body.append(toolbar, root);
  const rescue = vi.fn();
  await React.act(async () => { workbench = new Workbench(root, '/isolated-test', rescue, undefined, undefined, toolbar, setup); await workbench.refresh(); });
  return { root, toolbar, rescue };
}
function emptyBackend() {
  vi.mocked(requestApplication).mockImplementation(async (_directory, method) => {
    if (method === 'modules.list') return { generationId: 'builtin-services', modules: [] };
    if (method === 'games.list') return { items: [] };
    if (method === 'sources.list') return { sources: [{ sourceId: 'modio' }] };
    if (method === 'backup.cloud.list') return [];
    throw new Error(`Unexpected request ${method}`);
  });
}

function labeledButton(container: ParentNode, label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find(button =>
    button.textContent?.trim() === label || button.getAttribute('aria-label') === label || button.title === label);
}

async function clickButton(container: ParentNode, label: string): Promise<void> {
  const button = labeledButton(container, label);
  expect(button, label).toBeDefined();
  expect(button?.disabled, label).toBe(false);
  await React.act(async () => { button!.click(); });
}

async function fillInput(container: ParentNode, label: string, value: string): Promise<void> {
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('bundled workbench pages', () => {
  it('keeps the first connection error until the desktop actually receives an inventory', async () => {
    vi.spyOn(windowSurface, 'initializeWindowSurface').mockReturnValue(() => {});
    const root = document.createElement('div');
    document.body.append(root);
    history.replaceState(null, '', '#/mintcat.library/downloads');
    vi.mocked(requestApplication).mockRejectedValue(new Error('connection failed at /private/desktop/config'));
    try {
      await React.act(async () => { await mountDesktop(root, '/isolated-test'); await vi.dynamicImportSettled(); });
      const panel = root.querySelector<HTMLDetailsElement>('.rescue')!;
      expect(panel.open).toBe(true);
      expect(panel.querySelector('.rescue-status .mc-error-title')?.textContent).toContain('后台连接失败');
      expect(panel.textContent).not.toContain('/private/');
      expect(root.querySelector('.status-dot--connected')).toBeNull();
      emptyBackend();
      await React.act(async () => { panel.querySelector<HTMLButtonElement>('.rescue-btn--primary')!.click(); });
      expect(root.querySelector('.status-dot--connected')).not.toBeNull();
      expect(panel.querySelector('.rescue-status .mc-error-title')).toBeNull();
    } finally {
      await React.act(async () => { window.dispatchEvent(new Event('pagehide')); });
    }
  });
  it('records one safe inbox entry per backend outage and marks it read when opened', async () => {
    const host = document.createElement('div'); document.body.append(host);
    let view!: Disposable;
    await React.act(async () => { view = mountChrome(host, document.createElement('footer'), document.createElement('div'), vi.fn(), false); });
    const trigger = labeledButton(host, '通知消息')!;
    try {
      emptyBackend(); await open();
      expect(trigger.getAttribute('aria-label')).toBe('通知消息');
      const outage = new Error('connection failed at /private/desktop/config');
      vi.mocked(requestApplication).mockRejectedValue(outage);
      await React.act(async () => { await workbench!.refresh(); await workbench!.refresh(); });
      expect(trigger.getAttribute('aria-label')).toBe('通知消息，1 条未读');
      await React.act(async () => { trigger.click(); });
      const inbox = document.querySelector('.chrome-inbox')!;
      expect(inbox.querySelectorAll('li')).toHaveLength(1);
      expect(inbox.textContent).toContain('后台连接失败');
      expect(inbox.textContent).not.toContain('/private/');
      expect(trigger.getAttribute('aria-label')).toBe('通知消息');
      await React.act(async () => { inbox.querySelector('button')!.click(); });
      expect(inbox.textContent).toContain('本次会话暂无通知');
      await React.act(async () => { trigger.click(); await workbench!.refresh(); });
      expect(trigger.getAttribute('aria-label')).toBe('通知消息');
      emptyBackend(); await React.act(async () => { await workbench!.refresh(); });
      vi.mocked(requestApplication).mockRejectedValue(outage);
      await React.act(async () => { await workbench!.refresh(); });
      expect(trigger.getAttribute('aria-label')).toBe('通知消息，1 条未读');
    } finally { await React.act(async () => { view.dispose(); }); }
  });
  it('keeps official navigation and builtin services usable without any game plugin', async () => {
    emptyBackend(); const { root, toolbar, rescue } = await open();
    expect(root.textContent).toContain('尚未安装游戏支持插件');
    await React.act(async () => { navigateUi('downloads'); });
    expect(root.querySelector('.library-tasks-empty')).not.toBeNull();
    for (const [route, label] of [
      ['/mintcat.library/game-directories', '尚未安装游戏支持插件'],
      ['/mintcat.install/tasks', '一键安装到游戏'], ['/mintcat.feature.backup/backups', '便携备份（.json）'],
      ['/mintcat.ui.search/search', '尚未安装游戏支持插件'],
    ]) {
      await React.act(async () => { await workbench!.navigate(route); }); expect(root.textContent).toContain(label);
    }
    expect(toolbar.querySelector('.mintcat-search-header--portal')).not.toBeNull();
    await React.act(async () => { navigateUi('robot'); }); expect(root.textContent).toContain('Agent 助手');
    expect(rescue).not.toHaveBeenCalled();
    const requests = vi.mocked(requestApplication).mock.calls.length;
    await React.act(async () => { workbench!.dispose(); });
    expect(vi.getTimerCount()).toBe(0);
    expect(vi.mocked(requestApplication).mock.calls).toHaveLength(requests);
    expect(vi.mocked(requestApplication).mock.calls.some(([, method]) => method === 'jobs.cancel')).toBe(false);
  });
  it('opens setup inside the desktop shell on first run, then restores desktop chrome and remembers Skip', async () => {
    emptyBackend();
    const shell = document.createElement('section'); shell.className = 'app';
    const header = document.createElement('header'), root = document.createElement('main'), footer = document.createElement('footer');
    const brand = document.createElement('div'), navHost = document.createElement('aside');
    shell.append(brand, navHost, header, root, footer); document.body.append(shell);
    const rescue = vi.fn();
    let chrome!: Disposable;
    await React.act(async () => { chrome = mountChrome(header, footer, brand, rescue, false); });
    try {
      await React.act(async () => {
        workbench = new Workbench(root, '/isolated-test', rescue, undefined, navHost, header.querySelector<HTMLElement>('#mc-page-toolbar')!,
          { firstRunSetup: true, detectLegacyDirectories: async () => [] });
        await workbench.refresh();
      });
      const navigation = navHost.querySelector<HTMLElement>('[aria-label="工作台导航"]')!;
      expect(location.hash).toBe('#/mintcat.desktop/setup');
      expect(shell.dataset.onboarding).toBe('true');
      expect(navigation.hidden).toBe(true);
      expect(root.querySelector('h2')?.textContent).toContain('欢迎使用 MintCat');
      expect(header.textContent).toContain('首次使用引导');
      for (const label of ['帮助文档', '主题', '跳过引导']) expect(labeledButton(header, label)).toBeDefined();
      for (const label of ['Agent 助手', '通知消息', '云端快照同步', '用户菜单']) expect(labeledButton(header, label)).toBeUndefined();
      expect(header.textContent).not.toContain('搜索在线模组');

      await clickButton(header, '跳过引导');
      expect(location.hash).toBe('#/mintcat.library/library');
      expect(shell.hasAttribute('data-onboarding')).toBe(false);
      expect(navigation.hidden).toBe(false);
      for (const label of ['Agent 助手', '通知消息', '云端快照同步', '用户菜单']) expect(labeledButton(header, label)).toBeDefined();
      expect(labeledButton(header, '跳过引导')).toBeUndefined();

      await clickButton(header, '用户菜单');
      const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
        .find(menuItem => menuItem.textContent === '使用引导与旧版导入')!;
      await React.act(async () => { item.click(); });
      expect(location.hash).toBe('#/mintcat.desktop/setup');
      expect(shell.dataset.onboarding).toBe('true');
      await clickButton(header, '跳过引导');
    } finally {
      await React.act(async () => { workbench?.dispose(); workbench = undefined; chrome.dispose(); });
      shell.remove();
    }
    history.replaceState(null, '', '/');
    const second = await open({ firstRunSetup: true });
    expect(location.hash).toBe('#/mintcat.library/library');
    expect(second.root.querySelector<HTMLElement>('[aria-label="工作台导航"]')?.hidden).toBe(false);
  });
  it('bypasses automatic setup if a configured installation is found on a later game page', async () => {
    let createdProfile: Record<string, unknown> | undefined;
    vi.mocked(requestApplication).mockImplementation(async (_directory, method, params) => {
      switch (method) {
        case 'modules.list': return { generationId: 'builtins', modules: [] };
        case 'games.list': {
          const existing = { gameId: 'game:drg', gameKey: 'drg', displayName: 'DRG', active: true,
            installations: [{ installationId: 'steam', rootPath: '/existing', state: 'configured', incarnationId: 'steam' }] };
          if ('gameId' in params || 'cursor' in params) return { items: [existing] };
          return { items: [], nextCursor: 'configured-game' };
        }
        case 'profiles.list': return { items: createdProfile ? [createdProfile] : [] };
        case 'profiles.create': {
          const p = params as { gameId: string; name: string; displayName?: string; active?: boolean };
          createdProfile = { profileId: 'profile:default', gameId: p.gameId, name: p.name, displayName: p.displayName ?? p.name,
            active: Boolean(p.active), revision: 1, contentRevision: 1, incarnationId: 'inc:default', description: '' };
          return createdProfile;
        }
        case 'mods.list': return { profileId: 'profile:default', contentRevision: 1, total: 0, items: [] };
        case 'groups.list': return { profileId: 'profile:default', contentRevision: 1, items: [] };
        case 'profiles.contentState': return { profileId: 'profile:default', contentRevision: 1, writable: true, recoveryRequired: false, operations: [] };
        case 'install.receipts': return { items: [] };
        default: throw new Error(`Unexpected setup request ${method}`);
      }
    });
    const { root, toolbar } = await open({ firstRunSetup: true });
    expect(location.hash).toBe('#/mintcat.library/library');
    expect(root.querySelector('#mc-game-switcher')?.textContent).toContain('DRG');
    expect(toolbar.textContent).toContain('默认配置');
  });
  it('probes a legacy source without starting work, refuses a non-empty Library, and checks the reviewed revision again before import', async () => {
    const path = '/previous-install/mintcat.sqlite';
    let refuse = true, state = 'awaiting-approval', revision = 7;
    const actionId = 'legacy-approval', jobId = 'legacy-import', command = 'library.import-legacy';
    const profileSummaries = [
      { name: '正式', game: 'Deep Rock Galactic', mods: 16, enabled: 10 },
      { name: '空配置', game: 'Rogue Core', mods: 0, enabled: 0 },
    ];
    const calls = vi.mocked(requestApplication);
    const requests = (method: string) => calls.mock.calls.filter(([, actual]) => actual === method);
    calls.mockImplementation(async (_directory, method, params) => {
      const lastSeq = state === 'awaiting-approval' ? 1 : state === 'running' ? 2 : 3;
      const snapshot = { jobId, command, state, lastSeq, generationId: 'builtins',
        createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
        result: state === 'succeeded' ? {
          alreadyImported: false, counts: { games: 1, profiles: 2, mods: 42, groups: 4 },
          importedCredentials: 0, warnings: ['有一条旧版记录已跳过。'],
          profileSummaries,
        } : undefined };
      switch (method) {
        case 'modules.list': return { generationId: 'builtins', modules: [] };
        case 'games.list': return { items: [] };
        case 'library.import-legacy':
          if (refuse) throw Object.assign(new Error('library.not_empty'), { appError: { code: 'CONFLICT', messageKey: 'library.not_empty' } });
          return { jobId };
        case 'jobs.get': return snapshot;
        case 'jobs.watch': return { snapshot,
          events: 'afterSeq' in params && params.afterSeq === 0 ? [{ seq: 1, details: { actionId } }] : [],
          nextAfterSeq: lastSeq, retentionStartSeq: 1, resetRequired: false };
        case 'actions.get': return { actionId, revision, kind: 'backup-owner-import', state: 'pending',
          target: { method: command, ownerId: 'mintcat.library', sourceDigest: 'sha256:1234567890abcdef', profileSummaries } };
        case 'actions.approve': state = 'running'; return {};
        default: throw new Error(`Unexpected setup request ${method}`);
      }
    });
    const openedDirs: string[] = [];
    const { root } = await open({
      firstRunSetup: true,
      detectLegacyDirectories: async () => [
        { id: 'mintcat-0.5-sqlite', version: '0.5 / 0.6', format: 'legacy-sqlite', directoryPath: '/previous-install', importPath: path, sizeBytes: 2048 },
        { id: 'mint-0.2-json', version: '0.2', format: 'legacy-json', directoryPath: '/previous-mint/config', sizeBytes: 512 },
      ],
      openLegacyDirectory: async dir => { openedDirs.push(dir); },
    });
    expect(root.textContent).toContain('已发现旧版数据');
    expect(requests(command)).toHaveLength(0);
    expect(requests('backup.cloud.list')).toHaveLength(0);
    await React.act(async () => {
      [...root.querySelectorAll<HTMLButtonElement>('button.mc-onboarding-choice')].find(button => button.textContent?.includes('导入数据'))!.click();
    });
    expect(root.textContent).toContain('旧版数据目录');
    expect(root.textContent).toContain('0.5 / 0.6');
    expect(root.textContent).toContain('/previous-mint/config');
    await clickButton(root, '打开 0.2 目录');
    expect(openedDirs).toEqual(['/previous-mint/config']);
    expect(requests(command)).toHaveLength(0);

    await clickButton(root, '导入');
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('不会覆盖已有配置');
    expect(requests('jobs.get')).toHaveLength(0);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(requests('actions.approve')).toHaveLength(0);
    expect(requests(command)[0]?.slice(2)).toEqual([{ sourcePath: path }, expect.any(String)]);

    refuse = false;
    await clickButton(root, '导入');
    const dialog = () => document.querySelector('[role="dialog"]')!;
    expect(dialog().textContent).toContain('确认导入旧版数据');
    expect(dialog().textContent).toContain(path);
    expect(dialog().querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(false);
    const expectedProfiles = ['正式Deep Rock Galactic16 个模组 · 10 已启用', '空配置Rogue Core0 个模组 · 0 已启用'];
    expect([...dialog().querySelectorAll('.mintcat-import-profiles li')].map(row => row.textContent)).toEqual(expectedProfiles);
    expect(requests('actions.approve')).toHaveLength(0);

    revision++;
    await clickButton(dialog(), '确认导入');
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('导入请求已变更');
    expect(requests('actions.approve')).toHaveLength(0);
    await clickButton(root, '确认导入');
    await clickButton(dialog(), '确认导入');
    expect(requests('actions.approve').map(call => call.slice(2))).toEqual([[{
      actionId, expectedRevision: 8, response: { approved: true, importCredentials: false },
    }, expect.any(String)]]);
    expect(root.textContent).not.toContain('旧版数据导入完成');
    state = 'succeeded';
    await React.act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    const report = root.querySelector('.mintcat-import-result');
    expect(report?.textContent).toContain('旧版数据导入完成');
    expect([...report!.querySelectorAll('.mintcat-import-profiles li')].map(row => row.textContent)).toEqual(expectedProfiles);
    expect(report?.querySelector('details')?.textContent).toContain('有一条旧版记录已跳过。');
    await clickButton(root, '下一步：关联游戏目录');
    expect(location.hash).toBe('#/mintcat.desktop/setup');
    expect(root.querySelector('.mintcat-import-result')).toBeNull();
  });
  it('reviews a portable archive separately and lets the user cancel without approving it', async () => {
    const archive = '/previous-install/portable.json';
    const jobId = 'restore-job', actionId = 'restore-approval', command = 'backup.restore', revision = 4;
    let cancelled = false;
    const calls = vi.mocked(requestApplication);
    calls.mockImplementation(async (_directory, method, params) => {
      const state = cancelled ? 'cancelled' : 'awaiting-approval', lastSeq = cancelled ? 2 : 1;
      const snapshot = { jobId, command, state, lastSeq, generationId: 'builtins',
        createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
      switch (method) {
        case 'modules.list': return { generationId: 'builtins', modules: [] };
        case 'games.list': return { items: [] };
        case 'backup.restore': return { jobId };
        case 'jobs.get': return snapshot;
        case 'jobs.watch': return { snapshot,
          events: 'afterSeq' in params && params.afterSeq === 0 ? [{ seq: 1, details: { actionId } }] : [],
          nextAfterSeq: lastSeq, retentionStartSeq: 1, resetRequired: false };
        case 'actions.get': return { actionId, revision, kind: 'backup-owner-import', state: 'pending',
          target: { method: command, ownerId: 'mintcat.library', sourceDigest: 'sha256:1234567890abcdef' } };
        case 'actions.reject': cancelled = true; return {};
        default: throw new Error(`Unexpected setup request ${method}`);
      }
    });
    mockIPC(cmd => cmd === 'pick_local_path' ? archive : null);
    vi.stubGlobal('isTauri', true);
    try {
      history.replaceState(null, '', '#/mintcat.desktop/setup');
      const { root } = await open();
      await React.act(async () => {
        [...root.querySelectorAll<HTMLButtonElement>('button.mc-onboarding-choice')].find(button => button.textContent?.includes('导入数据'))!.click();
      });
      await clickButton(root, '恢复便携备份（.json）');
      expect(calls).toHaveBeenCalledWith('/isolated-test', command, { sourcePath: archive }, expect.any(String));
      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog.textContent).toContain('便携备份不包含账号凭据');
      expect(dialog.querySelector('input[type="checkbox"]')).toBeNull();
      expect(calls.mock.calls.some(([, method]) => method === 'actions.approve')).toBe(false);
      await clickButton(dialog, '取消');
      expect(calls).toHaveBeenCalledWith('/isolated-test', 'actions.reject', {
        actionId, expectedRevision: revision, reason: expect.any(String),
      }, expect.any(String));
      expect(calls.mock.calls.some(([, method]) => method === 'actions.approve')).toBe(false);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(root.textContent).toContain('导入已取消');
      expect(root.textContent).not.toContain('便携备份恢复完成');
    } finally {
      vi.stubGlobal('isTauri', false);
      clearMocks();
    }
  });
  it('opens game setup from the empty Library and registers a discovered installation only on confirmation', async () => {
    const gameId = 'game:drg', variantId = 'steam', rootPath = '/steam/DRG', installationId = 'registered-drg';
    const otherGameId = 'game:other';
    // The desktop's ES2020 test config does not expose Promise.withResolvers.
    let finishOtherDiscovery!: (result: { items: [] }) => void;
    const otherDiscovery = new Promise<{ items: [] }>(resolve => { finishOtherDiscovery = resolve; });
    const installation = { installationId, variantId, rootPath, state: 'configured', incarnationId: 'registered-revision' };
    let registered = false;
    let createdProfile: Record<string, unknown> | undefined;
    const calls = vi.mocked(requestApplication);
    calls.mockImplementation(async (_directory, method, params) => {
      switch (method) {
        case 'modules.list': return { generationId: 'games', modules: [
          { moduleId: 'mintcat.game.drg', enabled: true, game: { gameId, displayName: 'DRG', descriptor: {
            variants: [{ variantId, displayName: 'Steam', store: 'steam', storeAppId: '548430' }], sourceBindings: [],
          } } },
          { moduleId: 'mintcat.game.other', enabled: true, game: { gameId: otherGameId, displayName: 'Other Game', descriptor: {
            variants: [{ variantId, displayName: 'Steam' }],
          } } },
        ] };
        case 'games.list': return { items: [{ gameId, gameKey: 'drg', displayName: 'DRG', active: true,
          installations: registered ? [installation] : [] }] };
        case 'games.discover':
          if ('gameId' in params && params.gameId === otherGameId) return otherDiscovery;
          return { items: [{ gameId, variantId, rootPath, mainPakPath: `${rootPath}/game.pak`,
            confidence: 'store-manifest', evidence: ['found regular file game.pak'] }] };
        case 'games.register': registered = true; return { gameId, definitionRevision: 1, installation };
        case 'profiles.list': return { items: createdProfile ? [createdProfile] : [] };
        case 'profiles.create': {
          const p = params as { gameId: string; name: string; displayName?: string; active?: boolean };
          createdProfile = { profileId: 'profile:default', gameId: p.gameId, name: p.name, displayName: p.displayName ?? p.name,
            active: Boolean(p.active), revision: 1, contentRevision: 1, incarnationId: 'inc:default', description: '' };
          return createdProfile;
        }
        case 'mods.list': return { profileId: 'profile:default', contentRevision: 1, total: 0, items: [] };
        case 'groups.list': return { profileId: 'profile:default', contentRevision: 1, items: [] };
        case 'profiles.contentState': return { profileId: 'profile:default', contentRevision: 1, writable: true, recoveryRequired: false, operations: [] };
        case 'install.receipts': return { items: [] };
        default: throw new Error(`Unexpected setup request ${method}`);
      }
    });
    const { root, toolbar } = await open();
    expect(location.hash).toBe('#/mintcat.library/library');
    await clickButton(root, '打开快速设置向导');
    expect(location.hash).toBe('#/mintcat.desktop/setup');
    // Only the selected game's panel is displayed first; switching tabs discovers the other game on demand.
    expect(root.querySelectorAll('.mc-onboarding-game')).toHaveLength(1);
    expect(root.querySelectorAll('.mc-onboarding-game-tab')).toHaveLength(2);
    expect(calls).toHaveBeenCalledWith('/isolated-test', 'games.discover', { gameId, roots: [], includeSteam: true }, undefined);
    expect(calls).not.toHaveBeenCalledWith('/isolated-test', 'games.discover', { gameId: otherGameId, roots: [], includeSteam: true }, undefined);
    expect(root.textContent).toContain(rootPath);
    expect(calls.mock.calls.some(([, method]) => method === 'games.register')).toBe(false);
    await clickButton(root, '关联此目录');
    expect(calls).toHaveBeenCalledWith('/isolated-test', 'games.register', { gameId, variantId, rootPath }, expect.any(String));
    expect(root.querySelector('.mc-onboarding-ready')?.textContent).toContain('已就绪');
    expect(root.querySelector('.mc-onboarding-rail')?.textContent).toContain('1/2 已就绪');
    await React.act(async () => {
      [...root.querySelectorAll<HTMLButtonElement>('.mc-onboarding-game-tab')].find(button => button.textContent?.includes('Other Game'))!.click();
    });
    expect(calls).toHaveBeenCalledWith('/isolated-test', 'games.discover', { gameId: otherGameId, roots: [], includeSteam: true }, undefined);
    await React.act(async () => { finishOtherDiscovery({ items: [] }); });
    await React.act(async () => {
      [...root.querySelectorAll<HTMLButtonElement>('.mc-onboarding-game-tab')].find(button => button.textContent?.includes('DRG'))!.click();
    });
    await clickButton(root, '完成引导，进入模组管理');
    expect(location.hash).toBe('#/mintcat.library/library');
    expect(root.querySelector('#mc-game-switcher')?.textContent).toContain('DRG');
    expect(toolbar.textContent).toContain('默认配置');
    expect(calls).toHaveBeenCalledWith('/isolated-test', 'profiles.create', {
      gameId, name: 'Default', displayName: '默认配置', active: true,
    }, expect.any(String));
    expect(calls.mock.calls.filter(([, method]) => method === 'games.register')).toHaveLength(1);
    expect(labeledButton(root, '打开快速设置向导')).toBeUndefined();
    expect(root.textContent).toContain('当前配置暂无模组');
    expect(root.textContent).not.toContain('点击配置选择器旁的编辑按钮');
  });
  it.each(['reply', 'failed', 'cancelled'])('tracks a real Agent turn across drawer close and navigation: %s', async outcome => {
    const storage = new SessionStore(localStorage, `mintcat.workbench.session.v1/${encodeURIComponent('/isolated-test')}`);
    const sessionId = 'agent-session:example', jobId = 'job:turn';
    const configuration = { baseUrl: 'https://example.org/v1', model: 'example' };
    storage.set('mintcat.feature.agent/conversation', 1, { sessionId, turnJobId: '', ...configuration });
    storage.set('mintcat.feature.agent/prompt', 1, '新问题');
    let state = 'idle', jobState = 'running';
    const timeline = [{ id: 'history', role: 'assistant', content: '已有回复' }];
    vi.mocked(requestApplication).mockImplementation(async (_dir, method, params) => {
      switch (method) {
        case 'modules.list': return { generationId: 'builtin-services', modules: [] };
        case 'games.list': return { items: [] };
        case 'backup.cloud.list': return [];
        case 'agent.credentials.status': return { credentialConfigured: false };
        case 'agent.sessions.get': return { sessionId, configuration, target: {}, state, revision: timeline.length, timeline: [...timeline], bindings: [] };
        case 'agent.sessions.send':
          expect(params).toMatchObject({ sessionId, content: '新问题' });
          state = 'sending'; timeline.push({ id: 'question', role: 'user', content: '新问题' });
          return { jobId };
        case 'jobs.get': return { jobId, command: 'agent.sessions.send', state: jobState, lastSeq: 1 };
        default: throw new Error(`Unexpected request ${method}`);
      }
    });
    const header = document.createElement('header'), footer = document.createElement('footer'), brand = document.createElement('div');
    document.body.append(header, footer, brand);
    let chrome!: Disposable;
    await React.act(async () => { chrome = mountChrome(header, footer, brand, () => {}, false); });
    try {
      const { root } = await open(), trigger = header.querySelector<HTMLButtonElement>('.chrome-agent-btn')!;
      await React.act(async () => { trigger.click(); });
      const panel = root.querySelector('.mintcat-agent-surface')!;
      expect(panel.textContent).toContain('已有回复');
      await React.act(async () => { trigger.click(); });
      expect(root.querySelector('.mintcat-agent-surface')).toBe(panel);
      await React.act(async () => { panel.querySelector<HTMLButtonElement>('.mintcat-agent-send-btn')!.click(); });
      expect(trigger.getAttribute('aria-busy')).toBe('true');
      await React.act(async () => { panel.querySelector<HTMLButtonElement>('.ant-drawer-close')!.click(); });
      await React.act(async () => { await workbench!.navigate('/mintcat.feature.backup/backups'); });
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(trigger.classList.contains('chrome-agent-btn--unread')).toBe(false);
      jobState = outcome === 'reply' ? 'succeeded' : outcome;
      await React.act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      // Job success alone is not a model reply. Failed/cancelled jobs stop the eyes without a dot.
      expect(trigger.getAttribute('aria-busy')).toBe(String(outcome === 'reply'));
      expect(trigger.classList.contains('chrome-agent-btn--unread')).toBe(false);
      if (outcome === 'reply') {
        state = 'idle'; timeline.push({ id: 'reply', role: 'assistant', content: '新的回复' });
        await React.act(async () => { await vi.advanceTimersByTimeAsync(2000); });
        expect(trigger.getAttribute('aria-busy')).toBe('false');
        expect(trigger.classList.contains('chrome-agent-btn--unread')).toBe(true);
        await React.act(async () => { trigger.click(); });
        expect(root.querySelector('.mintcat-agent-surface')).toBe(panel);
        expect(panel.textContent).toContain('新的回复');
        expect(trigger.classList.contains('chrome-agent-btn--unread')).toBe(false);
      }
    } finally { await React.act(async () => { chrome.dispose(); }); }
  });
  it('groups consecutive Agent tool timeline items into a single disclosure while keeping isolated calls standalone', async () => {
    const storage = new SessionStore(localStorage, `mintcat.workbench.session.v1/${encodeURIComponent('/isolated-test')}`);
    const sessionId = 'agent-session:tools';
    const configuration = { baseUrl: 'https://example.org/v1', model: 'example' };
    storage.set('mintcat.feature.agent/conversation', 1, { sessionId, turnJobId: '', ...configuration });
    const timeline = [
      { id: 'u1', role: 'user', content: '查一下模组' },
      { id: 't1', role: 'tool', toolName: 'mods.list', content: '{"items":[]}' },
      { id: 'a1', role: 'assistant', content: '已查完' },
      { id: 'u2', role: 'user', content: '批量看详情' },
      { id: 't2', role: 'tool', toolName: 'mods.list', content: '{"ok":1}' },
      { id: 't3', role: 'tool', toolName: 'mods.get', content: '{"ok":2}' },
      { id: 't4', role: 'tool', toolName: 'mods.get', content: '{"ok":3}' },
      { id: 'e1', role: 'error', content: 'agent turn limit reached' },
    ];
    vi.mocked(requestApplication).mockImplementation(async (_dir, method) => {
      switch (method) {
        case 'modules.list': return { generationId: 'builtin-services', modules: [] };
        case 'games.list': return { items: [] };
        case 'backup.cloud.list': return [];
        case 'agent.credentials.status': return { credentialConfigured: false };
        case 'agent.sessions.get': return { sessionId, configuration, target: {}, state: 'failed', revision: 1, timeline, bindings: [] };
        default: throw new Error(`Unexpected request ${method}`);
      }
    });
    const { root } = await open();
    await React.act(async () => { navigateUi('robot'); });
    const panel = root.querySelector('.mintcat-agent-surface')!;
    const standalone = panel.querySelectorAll('.mintcat-agent-tool-item');
    const groups = panel.querySelectorAll('.mintcat-agent-tool-group');
    expect(standalone).toHaveLength(1);
    expect(standalone[0]!.textContent).toContain('获取模组列表');
    expect(groups).toHaveLength(1);
    expect(groups[0]!.querySelector('.mintcat-agent-tool-summary')?.textContent).toContain('已调用 3 次工具');
    expect(groups[0]!.querySelector('.mintcat-agent-tool-meta')?.textContent).toContain('获取模组列表、查看模组详情 ×2');
    expect(groups[0]!.querySelectorAll('.mintcat-agent-tool-subitem')).toHaveLength(3);
  });
  it('registers a discovered directory from settings and restores the selected target and profile in Library', async () => {
    const gameId = 'game:drg';
    const steamPath = String.raw`D:\SteamLibrary\steamapps\common\Deep Rock Galactic`;
    const networkPath = String.raw`\\server\games\Deep Rock Galactic`;
    const discoveredPath = String.raw`\\?\UNC\server\games\Deep Rock Galactic`;
    const installations = [{ installationId: 'original', rootPath: '\\\\?\\' + steamPath, state: 'configured', incarnationId: 'first' }];
    const profiles = ['active', 'pinned'].map(profileId => ({ profileId, gameId, displayName: profileId, name: profileId, active: profileId === 'active', revision: 1, contentRevision: 1, incarnationId: profileId, description: '' }));
    const session = new SessionStore(localStorage, `mintcat.workbench.session.v1/${encodeURIComponent('/isolated-test')}`);
    session.set('mintcat.library/library', 1, { gameId, profileId: 'pinned', query: '', jobs: [] });
    const calls = vi.mocked(requestApplication);
    let inventoryGate: Promise<void> | undefined;
    calls.mockImplementation(async (_dir, method, params, key) => {
      switch (method) {
        case 'modules.list': return { generationId: 'games', modules: [{ moduleId: 'mintcat.game.drg', enabled: true,
          game: { gameId, displayName: 'DRG', descriptor: { variants: [{ variantId: 'steam', displayName: 'Steam' }, { variantId: 'other', displayName: '其他版本' }], sourceBindings: [] } } }] };
        case 'games.list':
          await inventoryGate;
          return { items: [{ gameId, displayName: 'DRG', gameKey: 'drg', active: true, installations: [...installations] }] };
        case 'games.discover':
          expect(params).toEqual({ gameId, roots: [], includeSteam: true });
          return { items: [{ gameId, variantId: 'other', rootPath: discoveredPath, mainPakPath: String.raw`${discoveredPath}\game.pak`, confidence: 'layout-match', evidence: [] }] };
        case 'games.register':
          if ('rootPath' in params && params.rootPath === '/steam/game.pak') {
            throw { code: 'INVALID_ARGUMENT', messageKey: 'game.installation.invalid_directory', details: { reason: 'not a directory' } };
          }
          expect(params).toEqual({ gameId, variantId: 'other', rootPath: discoveredPath }); expect(key).toEqual(expect.any(String));
          installations.push({ installationId: 'new', rootPath: discoveredPath, state: 'configured', incarnationId: 'second' });
          return { gameId, definitionRevision: 1, installation: installations[1] };
        case 'profiles.list': return { items: profiles };
        case 'mods.list': return { profileId: 'pinned', contentRevision: 1, total: 0, items: [] };
        case 'groups.list': return { profileId: 'pinned', contentRevision: 1, items: [] };
        case 'profiles.contentState': return { profileId: 'pinned', contentRevision: 1, writable: true, recoveryRequired: false, operations: [] };
        case 'install.receipts': return { installationId: 'installationId' in params ? params.installationId : undefined, items: [] };
        default: throw new Error(`Unexpected directory settings request ${method}`);
      }
    });
    const { root, toolbar } = await open();
    expect(labeledButton(root, '一键安装')?.disabled).toBe(false);
    await React.act(async () => { await workbench!.navigate('/mintcat.library/game-directories'); });
    expect(location.hash).toBe('#/mintcat.game.drg/settings');
    expect(root.querySelector('.app-sidebar [aria-current="page"]')?.getAttribute('href')).toBe('#/mintcat.library/game-directories');
    const select = (label: string) => root.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
    const button = (label: string) => [...root.querySelectorAll('button')].find(item => item.textContent === label)!;
    await fillInput(root, '游戏安装目录', '/steam/game.pak');
    await clickButton(root, '验证并关联');
    expect(root.querySelector('.settings-group-card [role="alert"]')?.textContent).toContain('游戏安装目录无效');
    expect(labeledButton(root, '重新选择目录')).toBeDefined();
    expect(select('已关联目录').value).toBe('original');
    expect(select('已关联目录').selectedOptions[0]?.textContent).toBe(steamPath);
    expect(select('已关联目录').title).toBe(steamPath);
    await fillInput(root, '游戏安装目录', '');
    await React.act(async () => { button('查找安装目录').click(); });
    expect(select('查找到的安装目录').options[1]?.textContent).toBe(`${networkPath} · 其他版本`);
    await React.act(async () => { const choices = select('查找到的安装目录'); choices.value = '0'; choices.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(select('游戏版本').value).toBe('other');
    expect(select('查找到的安装目录').value).toBe('0');
    expect(root.querySelector<HTMLInputElement>('input[aria-label="游戏安装目录"]')!.value).toBe(networkPath);
    await React.act(async () => { button('验证并关联').click(); });
    expect(select('已关联目录').value).toBe('new');
    expect(select('已关联目录').selectedOptions[0]?.textContent).toBe(networkPath);
    let releaseInventory!: () => void;
    inventoryGate = new Promise<void>(resolve => { releaseInventory = resolve; });
    await React.act(async () => { await workbench!.navigate('/mintcat.library/library'); });
    expect(labeledButton(root, '一键安装')?.disabled).toBe(true);
    await React.act(async () => { releaseInventory(); });
    expect(labeledButton(root, '一键安装')?.disabled).toBe(false);
    expect(toolbar.textContent).toContain('pinned');
    await React.act(async () => { await workbench!.navigate('/mintcat.library/game-directories'); });
    expect(select('游戏版本').value).toBe('other');
    await React.act(async () => { const dirs = select('已关联目录'); dirs.value = 'original'; dirs.dispatchEvent(new Event('change', { bubbles: true })); });
    await React.act(async () => { await workbench!.navigate('/mintcat.library/library'); });
    expect(toolbar.textContent).toContain('pinned');
  });
  it('guides imported profiles without a linked game folder to settings before installing', async () => {
    const gameId = 'game:drg', profileId = 'imported', installationId = 'legacy-installation';
    let installation: GameSummary['installations'][number] = { installationId, state: 'unresolved', incarnationId: 'legacy' };
    const calls = vi.mocked(requestApplication);
    calls.mockImplementation(async (_dir, method) => {
      switch (method) {
        case 'modules.list': return { generationId: 'games', modules: [{ moduleId: 'mintcat.game.drg', enabled: true,
          game: { gameId, displayName: 'DRG', descriptor: { gameId, displayName: 'DRG', variants: [{ variantId: 'steam', displayName: 'Steam' }], sourceBindings: [] } } }] };
        case 'games.list': return { items: [{ gameId, displayName: 'DRG', gameKey: 'drg', active: true, installations: [installation] }] };
        case 'profiles.list': return { items: [{ profileId, gameId, displayName: 'Imported', name: 'Imported',
          active: true, revision: 1, contentRevision: 1, incarnationId: profileId, description: '' }] };
        case 'mods.list': return { profileId, contentRevision: 1, total: 0, items: [] };
        case 'groups.list': return { profileId, contentRevision: 1, items: [] };
        case 'profiles.contentState': return { profileId, contentRevision: 1, writable: true, recoveryRequired: false, operations: [] };
        case 'install.receipts': return { installationId, items: [] };
        case 'install.detectInputs': return { profileId, items: [] };
        case 'games.register':
          installation = { ...installation, state: 'configured', rootPath: '/steam/DRG' };
          return { gameId, definitionRevision: 1, installation };
        default: throw new Error(`Unexpected request ${method}`);
      }
    });
    const { root } = await open();
    expect(labeledButton(root, '一键安装')?.disabled).toBe(true);
    const warning = root.querySelector('.library-status[role="alert"]')!;
    expect(warning.textContent).toContain('尚未设置游戏安装目录');
    expect(warning.textContent).toContain('验证并关联');
    expect(warning.querySelector('a')?.getAttribute('href')).toBe('#/mintcat.library/game-directories');

    await React.act(async () => { await workbench!.navigate('/mintcat.install/tasks'); });
    expect(root.textContent).toContain('尚未设置游戏安装目录');
    expect(labeledButton(root, '一键安装到游戏')?.disabled).toBe(true);

    await React.act(async () => { await workbench!.navigate('/mintcat.library/game-directories'); });
    await fillInput(root, '游戏安装目录', '/steam/DRG');
    await clickButton(root, '验证并关联');
    await React.act(async () => { await workbench!.navigate('/mintcat.library/library'); });
    expect(root.textContent).not.toContain('尚未设置游戏安装目录');
    expect(labeledButton(root, '一键安装')?.disabled).toBe(false);
  });
  it.each(['committed', 'failed', 'cancelled', 'legacy-takeover-denied', 'legacy-takeover-approved', 'foreign-mod-denied', 'foreign-mod-approved', 'switched', 'other-receipt', 'navigated', 'slow-packaging', 'stale-task', 'cancel-during-commit', 'recovery-required', 'unknown-impact'])('installs in one click unless legacy takeover or unmanaged UE4SS mods need review: %s', async outcome => {
    const gameId = 'game:drg', installationId = 'i', variantId = 'steam', planHash = 'sha256:plan';
    const profiles = ['p', 'q'].map(profileId => ({ profileId, gameId, displayName: profileId, name: profileId,
      active: profileId === 'p', revision: 1, contentRevision: 1, incarnationId: profileId, description: '' }));
    const requiresTakeover = outcome.startsWith('legacy-takeover-');
    const warnsAboutForeign = outcome.startsWith('foreign-mod-') || outcome === 'legacy-takeover-approved';
    const denied = outcome === 'legacy-takeover-denied' || outcome === 'foreign-mod-denied';
    const legacyEntryPoint = 'FSD/Binaries/Win64/ue4ss/mods/旧模组/js/main.js';
    let approved = false, finished = false;
    let cancelRequested = false;
    const delayedPackaging = outcome === 'navigated' || outcome === 'slow-packaging';
    let packedUnits = delayedPackaging ? 2 : 5;
    if (delayedPackaging) vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const protectedResult = outcome === 'recovery-required' || outcome === 'unknown-impact';
    const unsuccessful = outcome === 'failed' || outcome === 'cancelled' || protectedResult;
    const calls = vi.mocked(requestApplication);
    const session = new SessionStore(localStorage, `mintcat.workbench.session.v1/${encodeURIComponent('/isolated-test')}`);
    if (outcome === 'stale-task') session.set('mintcat.library/library', 1, {
      gameId, profileId: 'p', jobs: [{ jobId: 'old-job', profileId: 'p' }],
    });
    if (protectedResult) session.set('mintcat.library/library', 1, {
      gameId, profileId: 'p', jobs: [{ jobId: 'finished-download', profileId: 'p' }],
    });
    calls.mockImplementation(async (_dir, method, params) => {
      const profileId = 'profileId' in params ? params.profileId : 'p';
      switch (method) {
        case 'modules.list': return { generationId: 'games', modules: [{ moduleId: 'mintcat.game.drg', enabled: true,
          game: { gameId, displayName: 'DRG', descriptor: { variants: [{ variantId, displayName: 'Steam', storeAppId: '548430' }], sourceBindings: [] } } }] };
        case 'games.list': return { items: [{ gameId, displayName: 'DRG', gameKey: 'drg', active: true,
          installations: [{ installationId, incarnationId: 'i:1', state: 'configured', rootPath: '/fixture' }] }] };
        case 'profiles.list': return { items: profiles };
        case 'mods.list': case 'groups.list': return { profileId, contentRevision: 1, items: [], total: 0 };
        case 'profiles.contentState': return { profileId, contentRevision: 1, writable: true, operations: [], recoveryRequired: false };
        case 'install.receipts': return finished && !unsuccessful ? { installationId,
          items: [{ receiptId: 'r', installationId, planHash: outcome === 'other-receipt' ? 'sha256:other' : planHash, fileCount: 1, profileRevision: 1, committedAtMs: 1 }],
          deployedProfile: { profileId: 'p', profileIncarnationId: 'p', contentRevision: 1, installationIncarnationId: 'i:1', variantId } } : { installationId, items: [] };
        case 'install.detectInputs': return { profileId, items: [] };
        case 'settings.get': return { values: {}, revision: 1 };
        case 'install.plan': return { jobId: 'plan-job' };
        case 'actions.get': return { actionId: 'human', revision: 1, kind: 'install-approval', state: 'pending', operationId: 'plan', planHash };
        case 'actions.reject': return {};
        case 'actions.approve': approved = true; return {};
        case 'install.apply': expect(approved).toBe(true); expect(params).toEqual({ approvalRef: 'human', planHash, planId: 'plan' }); return { jobId: 'apply-job' };
        case 'jobs.get': return { jobId: 'apply-job', command: 'install.apply', state: 'committing', lastSeq: 1, generationId: 'g', ...jobTimes };
        case 'jobs.cancel': cancelRequested = true; return { jobId: 'apply-job', command: 'install.apply', state: 'committing', lastSeq: 2, generationId: 'g', ...jobTimes };
        case 'jobs.watch': {
          if ('jobId' in params && params.jobId === 'finished-download') {
            return { snapshot: { jobId: params.jobId, command: 'library.download.apply', state: 'succeeded', lastSeq: 1, ...jobTimes },
              events: [], nextAfterSeq: 1 };
          }
          if ('jobId' in params && params.jobId === 'old-job') {
            throw new MintcatRpcError({ code: 'NOT_FOUND', messageKey: 'jobs.not_found', details: {},
              requestId: 'missing-job', retryable: false, recoveryActions: [] });
          }
          const planning = 'jobId' in params && params.jobId === 'plan-job';
          const packing = planning && packedUnits < 5;
          const state = planning ? approved ? 'succeeded' : packing ? 'running' : 'awaiting-approval'
            : !finished ? outcome === 'cancel-during-commit' ? 'committing' : 'running'
              : unsuccessful ? outcome === 'cancelled' ? 'cancelled' : 'failed' : 'succeeded';
          const seq = planning ? approved ? 5 : packedUnits : finished ? 2 : 1;
          const jobId = planning ? 'plan-job' : 'apply-job';
          return { snapshot: { jobId, command: planning ? 'install.plan' : 'install.apply', state, generationId: 'g', lastSeq: seq,
            ...jobTimes,
            error: !planning && finished && protectedResult ? {
              code: outcome === 'recovery-required' ? 'RECOVERY_REQUIRED' : 'INSTALL_FAILED',
              messageKey: 'install.failed', details: { operation: 'install.apply', impact: 'unknown' },
            } : undefined,
            result: planning ? { planId: 'plan', planHash,
              ...(requiresTakeover ? { requiredApprovals: ['legacy-install-takeover'] } : {}),
              ...(warnsAboutForeign ? { preservedUe4ssModEntryPoints: [legacyEntryPoint] } : {}),
            } : finished && !unsuccessful ? { disposition: 'committed', planHash, cancelRequestedDuringCommit: cancelRequested } : undefined },
            events: 'afterSeq' in params && params.afterSeq === seq ? [] : [{ jobId, seq, generationId: 'g', state,
              ...(packing ? packedUnits === 4 ? { messageKey: 'install.pack.verify' } : {
                messageKey: packedUnits === 2 ? 'install.pack.scan' : 'install.pack.merge',
                completedUnits: packedUnits, totalUnits: 5,
                details: { displayName: packedUnits === 2 ? 'Scanning Fixture' : 'Merging Fixture' },
              } : planning ? { details: { actionId: 'human' } } : { completedUnits: 2, totalUnits: 5 }) }],
            nextAfterSeq: seq };
        }
        default: throw new Error(`Unexpected deployment request ${method}`);
      }
    });
    const nativeConfirm = vi.spyOn(window, 'confirm');
    const { root, toolbar } = await open();
    const button = () => root.querySelector<HTMLButtonElement>('.library-install-button')!;
    expect(button().textContent).toContain('一键安装');
    await React.act(async () => { button().click(); button().click(); });
    expect(calls.mock.calls.filter(([, method]) => method === 'install.plan')).toHaveLength(1);
    expect(nativeConfirm).not.toHaveBeenCalled();
    if (outcome === 'navigated') {
      const hud = () => root.querySelector('.library-deploy-hud[data-state="installing"]');
      expect(button().textContent).toContain('扫描模组 40%');
      expect(hud()?.textContent).toContain('Scanning Fixture');
      expect(hud()?.textContent).toContain('已完成 2 / 5 个模组');
      await React.act(async () => { await workbench!.navigate('/mintcat.desktop/settings'); });
      packedUnits = 3;
      await React.act(async () => { await vi.advanceTimersByTimeAsync(250); });
      await React.act(async () => { await workbench!.navigate('/mintcat.library/library'); });
      expect(button().disabled).toBe(true);
      expect(button().textContent).toContain('合并模组 60%');
      expect(hud()?.textContent).toContain('Merging Fixture');
      expect(hud()?.textContent).toContain('已完成 3 / 5 个模组');
      packedUnits = 4;
      await React.act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(hud()?.textContent).toContain('校验打包产物');
      expect(hud()?.textContent).not.toContain('Merging Fixture');
      await React.act(async () => { await workbench!.navigate('/mintcat.desktop/settings'); });
      packedUnits = 5;
      await React.act(async () => { await vi.advanceTimersByTimeAsync(250); });
      await React.act(async () => { await workbench!.navigate('/mintcat.library/library'); });
      expect(button().textContent).toContain('安装中 40%');
      await React.act(async () => { await workbench!.navigate('/mintcat.desktop/settings'); });
      finished = true;
      await React.act(async () => { await workbench!.navigate('/mintcat.library/library'); });
      expect(button().textContent).toContain('启动游戏');
      expect(root.querySelector('.library-deploy-hud[data-state="installing"]')).toBeNull();
      expect(calls.mock.calls.filter(([, method]) => method === 'install.plan' || method === 'install.apply').map(([, method]) => method))
        .toEqual(['install.plan', 'install.apply']);
      return;
    }
    if (outcome === 'slow-packaging') {
      // Flush each batch of timer-driven renders instead of batching a whole minute in one act.
      for (let elapsed = 0; elapsed < 65_000; elapsed += 5_000) {
        await React.act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      }
      expect(button().textContent).toContain('扫描模组 40%');
      packedUnits = 5;
      await React.act(async () => { await vi.advanceTimersByTimeAsync(250); });
    }
    if (requiresTakeover || warnsAboutForeign) {
      const dialog = document.querySelector('[role="dialog"]')!;
      expect(approved).toBe(false);
      if (requiresTakeover) expect(dialog.textContent).toContain('检测到现有模组文件');
      if (warnsAboutForeign) {
        expect(dialog.textContent).toContain('检测到未接管的 UE4SS 模组');
        expect(dialog.textContent).toContain('原样保留');
        expect(dialog.textContent).toContain('手动将该模组目录移到 ue4ss/mods 之外备份');
        expect(dialog.textContent).toContain(legacyEntryPoint);
      }
      await clickButton(dialog, denied ? '取消' : requiresTakeover ? '接管并安装' : '继续安装');
      if (denied) {
        expect(calls.mock.calls.some(([, method]) => method === 'actions.reject')).toBe(true);
        expect(calls.mock.calls.some(([, method]) => method === 'install.apply')).toBe(false);
        return;
      }
    } else {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    }
    expect(button().disabled).toBe(true);
    expect(button().textContent).toContain(outcome === 'cancel-during-commit' ? '写入游戏目录' : '安装中 40%');
    if (outcome === 'cancel-during-commit') {
      await clickButton(root, '取消安装');
      expect(labeledButton(root, '已请求取消')?.disabled).toBe(true);
      expect(root.querySelector('.library-deploy-hud[data-state="installing"]')).not.toBeNull();
    }
    if (outcome === 'switched') {
      for (const name of ['q', 'p']) {
        await React.act(async () => { toolbar.querySelector('.library-profile-select input')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
        await React.act(async () => { [...document.querySelectorAll<HTMLElement>('.ant-select-item-option-content')].find(option => option.textContent === name)!.click(); });
      }
      expect(button().disabled).toBe(true);
    }
    finished = true;
    await React.act(async () => { await vi.advanceTimersByTimeAsync(750); });
    expect(button().textContent).toContain(unsuccessful ? '一键安装' : '启动游戏');
    if (outcome === 'stale-task') {
      session.reload();
      expect(session.get('mintcat.library/library', 1, { jobs: [] as Array<{ jobId: string }> }).jobs.map(job => job.jobId))
        .not.toContain('old-job');
    }
    if (protectedResult) {
      await React.act(async () => { await workbench!.navigate('/mintcat.library/downloads'); });
      const cards = () => [...root.querySelectorAll('.library-task-card')];
      const failed = cards().find(card => card.querySelector('[role="alert"]'))!;
      const details = failed.querySelector<HTMLDetailsElement>('details')!;
      expect(details.open).toBe(false);
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
      expect(details.querySelector('pre')?.textContent).toContain('apply-job');
      expect(labeledButton(failed, '移除记录')).toBeUndefined();
      expect(cards()).toHaveLength(2);
      await clickButton(root, '清除已结束记录');
      expect(cards()).toHaveLength(1);
      expect(cards()[0].querySelector('[role="alert"]')).not.toBeNull();
      expect(labeledButton(root, '清除已结束记录')).toBeUndefined();
      session.reload();
      expect(session.get('mintcat.library/library', 1, { jobs: [] as Array<{ jobId: string }> }).jobs.map(job => job.jobId)).toEqual(['apply-job']);
    }
    if (outcome === 'committed') {
      await React.act(async () => { await workbench!.navigate('/mintcat.library/game-directories'); await workbench!.navigate('/mintcat.library/library'); });
      expect(button().textContent).toContain('启动游戏');
    }
  });
  it.each(['store-windows', 'store-failure', 'store-macos', 'store-browser', 'steam'] as const)('launches the applied game through the correct desktop store: %s', async outcome => {
    const steam = outcome === 'steam';
    const variantId = steam ? 'steam' : 'xbox';
    const gameId = 'game:drg', installationId = 'i', profileId = 'p';
    const displayName = 'Deep Rock Galactic';
    const variant = steam
      ? { variantId, displayName: 'Steam', store: 'steam', storeAppId: '548430' }
      : { variantId, displayName: 'Microsoft Store / Xbox', store: 'microsoft-store', storeAppId: null };
    vi.mocked(requestApplication).mockImplementation(async (_dir, method) => {
      switch (method) {
        case 'modules.list': return { generationId: 'games', modules: [{ moduleId: 'mintcat.game.drg', enabled: true,
          game: { gameId, displayName, descriptor: { variants: [variant], sourceBindings: [] } } }] };
        case 'games.list': return { items: [{ gameId, displayName, gameKey: 'drg', active: true,
          installations: [{ installationId, incarnationId: 'i:1', state: 'configured', rootPath: '/fixture' }] }] };
        case 'profiles.list': return { items: [{ profileId, gameId, name: 'Default', displayName: 'Default',
          active: true, revision: 1, contentRevision: 1, incarnationId: 'p:1', description: '' }] };
        case 'mods.list': case 'groups.list': return { profileId, contentRevision: 1, items: [], total: 0 };
        case 'profiles.contentState': return { profileId, contentRevision: 1, writable: true, operations: [], recoveryRequired: false };
        case 'install.receipts': return { installationId,
          items: [{ receiptId: 'r', installationId, planHash: 'sha256:plan', fileCount: 1, profileRevision: 1, committedAtMs: 1 }],
          deployedProfile: { profileId, profileIncarnationId: 'p:1', installationIncarnationId: 'i:1', contentRevision: 1, variantId } };
        case 'settings.get': return { values: {}, revision: 1 };
        default: throw new Error(`Unexpected launch request ${method}`);
      }
    });
    const nativeLaunch = vi.fn((command: string, _args: unknown) => {
      if (outcome === 'store-failure' && command === 'launch_drg_microsoft_store') throw new Error('No registered game');
      return null;
    });
    const oldPlatform = document.documentElement.dataset.windowPlatform;
    document.documentElement.dataset.windowPlatform = steam || outcome === 'store-macos' ? 'macos' : 'windows';
    vi.stubGlobal('isTauri', outcome !== 'store-browser');
    mockWindows('main');
    mockIPC((command, args) => command.startsWith('launch_') ? nativeLaunch(command, args) : null, { shouldMockEvents: true });
    try {
      const { root } = await open();
      const button = root.querySelector<HTMLButtonElement>('.library-install-button')!;
      if (outcome === 'store-macos' || outcome === 'store-browser') {
        expect(button.disabled).toBe(true);
        expect(button.textContent).toContain('请从 Xbox 应用启动');
        expect(button.getAttribute('aria-label')).toContain('Windows');
        expect(nativeLaunch).not.toHaveBeenCalled();
        return;
      }
      expect(button.disabled).toBe(false);
      await React.act(async () => { button.click(); });
      expect(nativeLaunch.mock.calls).toEqual(steam ? [['launch_steam_game', { appId: '548430' }]] : [['launch_drg_microsoft_store', {}]]);
      const feedback = root.querySelector<HTMLElement>('.library-deploy-hud[data-state="launching"]');
      if (outcome === 'store-failure') {
        expect(feedback).toBeNull();
        expect(root.querySelector('[role="alert"]')?.textContent).toContain('从游戏库手动启动');
        expect(button.disabled).toBe(false);
      } else {
        expect(feedback?.title).toContain(steam ? 'Steam App ID 548430' : '微软商店版');
        expect(button.disabled).toBe(true);
      }
    } finally {
      if (oldPlatform === undefined) delete document.documentElement.dataset.windowPlatform;
      else document.documentElement.dataset.windowPlatform = oldPlatform;
      vi.stubGlobal('isTauri', false);
      clearMocks();
    }
  });

  it('keeps Rogue Core deployable while a DRG deployment is still running', async () => {
    const drg = { gameId: 'game:drg', displayName: 'DRG', installationId: 'drg-install', profileId: 'drg-profile', variantId: 'steam', storeAppId: '548430' };
    const rc = { gameId: 'game:rogue-core', displayName: 'Rogue Core', installationId: 'rc-install', profileId: 'rc-profile', variantId: 'steam-release', storeAppId: '2605790' };
    const session = new SessionStore(localStorage, `mintcat.workbench.session.v1/${encodeURIComponent('/isolated-test')}`);
    session.set('mintcat.library/library', 1, { gameId: drg.gameId, profileId: drg.profileId, query: '',
      jobs: [{ jobId: 'drg-apply', profileId: drg.profileId, deployTarget: drg }] });
    let drgFinished = false, rcFinished = false;
    const planHash = 'sha256:rc-plan';
    vi.mocked(requestApplication).mockImplementation(async (_dir, method, params) => {
      const profileId = 'profileId' in params ? params.profileId : '';
      switch (method) {
        case 'modules.list': return { generationId: 'games', modules: [drg, rc].map(game => ({
          moduleId: game.gameId, enabled: true, game: { ...game, descriptor: { variants: [game], sourceBindings: [] } },
        })) };
        case 'games.list': return { items: [drg, rc].map(game => ({ ...game, active: true, installations: [{
          installationId: game.installationId, incarnationId: game.installationId, state: 'configured', rootPath: `/${game.installationId}`,
        }] })) };
        case 'profiles.list': {
          const game = 'gameId' in params && params.gameId === rc.gameId ? rc : drg;
          return { items: [{ ...game, name: game.profileId, displayName: game.profileId, active: true, revision: 1, contentRevision: 1, incarnationId: game.profileId }] };
        }
        case 'mods.list': case 'groups.list': return { profileId, contentRevision: 1, items: [], total: 0 };
        case 'profiles.contentState': return { profileId, contentRevision: 1, writable: true, operations: [], recoveryRequired: false };
        case 'install.receipts': return 'installationId' in params && params.installationId === rc.installationId && rcFinished
          ? { installationId: rc.installationId, items: [{ installationId: rc.installationId, planHash, receiptId: 'rc-receipt' }],
            deployedProfile: { profileId: rc.profileId, profileIncarnationId: rc.profileId, contentRevision: 1,
              installationIncarnationId: rc.installationId, variantId: rc.variantId } }
          : { ...params, items: [] };
        case 'install.detectInputs': return { profileId, items: [] };
        case 'settings.get': return { values: {}, revision: 1 };
        case 'install.plan': return { jobId: 'rc-plan-job' };
        case 'actions.get': return { actionId: 'rc-approval', revision: 1, kind: 'install-approval', state: 'pending', operationId: 'rc-plan', planHash };
        case 'actions.approve': return {};
        case 'install.apply': return { jobId: 'rc-apply' };
        case 'jobs.watch': {
          const jobId = 'jobId' in params ? params.jobId : '';
          const planning = jobId === 'rc-plan-job';
          const state = planning ? 'awaiting-approval' : jobId === 'drg-apply' ? (drgFinished ? 'failed' : 'running') : (rcFinished ? 'succeeded' : 'running');
          const seq = state === 'running' || planning ? 1 : 2;
          return { snapshot: { jobId, command: planning ? 'install.plan' : 'install.apply', state, generationId: 'g', lastSeq: seq,
            ...jobTimes,
            result: planning ? { planId: 'rc-plan', planHash } : rcFinished && jobId === 'rc-apply' ? { disposition: 'committed', planHash } : undefined },
            events: [{ jobId, seq, generationId: 'g', state, ...(planning ? { details: { actionId: 'rc-approval' } } : {}) }], nextAfterSeq: seq };
        }
        default: throw new Error(`Unexpected deployment request ${method}`);
      }
    });
    const { root } = await open();
    const button = () => root.querySelector<HTMLButtonElement>('.library-install-button')!;
    const selectGame = async (name: string): Promise<void> => {
      await React.act(async () => { root.querySelector('#mc-game-switcher .library-game-select input')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
      await React.act(async () => { [...document.querySelectorAll<HTMLElement>('.ant-select-item-option-content')].find(option => option.textContent === name)!.click(); });
    };
    expect(button().disabled).toBe(true);
    await selectGame(rc.displayName);
    expect(button().textContent).toContain('一键安装');
    expect(button().disabled).toBe(false);
    await React.act(async () => { button().click(); });
    expect(button().textContent).toContain('安装中');
    drgFinished = true;
    await React.act(async () => { await vi.advanceTimersByTimeAsync(750); });
    expect(button().disabled).toBe(true);
    expect(button().textContent).toContain('安装中');
    rcFinished = true;
    await React.act(async () => { await vi.advanceTimersByTimeAsync(750); });
    expect(button().disabled).toBe(false);
    expect(button().textContent).toContain('启动游戏');
  });

  it.each([
    'downloaded', 'legacy-reuse', 'legacy-partial', 'failed', 'cancelled', 'manual-action',
    'concurrent-edit', 'local-and-unsupported', 'still-missing', 'switched',
  ])('checks cached inputs before asking to deploy a configuration: %s', async outcome => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const gameId = 'game:drg', installationId = 'i', variantId = 'steam', planHash = 'sha256:plan-cache';
    const mods: ModSummary[] = [];
    const addMod = (id: string, sourceId: string, enabled = true): void => {
      mods.push({ profileModId: id, incarnationId: id, modId: id, displayName: id, enabled,
        mod: { sourceId, remoteGameKey: 'drg', remoteModId: id }, tags: [], approvalStatus: '',
        entityRevision: 1, sortOrder: mods.length, versionSelection: { kind: 'pinned', versionId: `version:${id}` } });
    };
    addMod('已缓存', 'modio');
    addMod('未启用', 'modio', false);
    if (outcome !== 'legacy-reuse') addMod('在线模组', 'nexusmods');
    if (outcome.startsWith('legacy-')) addMod('旧版模组', 'modio');
    if (outcome === 'local-and-unsupported') {
      addMod('本地模组', 'local');
      addMod('不支持的模组', 'modcat');
    }
    const session = new SessionStore(localStorage, `mintcat.workbench.session.v1/${encodeURIComponent('/isolated-test')}`);
    // The missing online mod is not in the visible list. Detecting inputs must not depend on the search filter.
    session.set('mintcat.library/library', 1, { gameId, profileId: 'p', query: '已缓存', jobs: [] });
    let contentRevision = 3, restored = false, cached = false, approved = false, installed = false;
    let downloadState = 'queued', downloadRevision: number | undefined;
    const detectedRevisions: number[] = [];
    const calls = vi.mocked(requestApplication);
    calls.mockImplementation(async (_dir, method, params) => {
      const profileId = 'profileId' in params ? params.profileId : 'p';
      const liveRevision = profileId === 'p' ? contentRevision : 1;
      switch (method) {
        case 'modules.list': return { generationId: 'games', modules: [{ moduleId: 'mintcat.game.drg', enabled: true,
          game: { gameId, displayName: 'DRG', descriptor: { variants: [{ variantId, displayName: 'Steam', storeAppId: '548430' }], sourceBindings: [] } } }] };
        case 'games.list': return { items: [{ gameId, displayName: 'DRG', gameKey: 'drg', active: true,
          installations: [{ installationId, incarnationId: 'i:1', state: 'configured', rootPath: '/fixture' }] }] };
        case 'profiles.list': return { items: ['p', 'q'].map(id => ({ profileId: id, gameId, name: id, displayName: id,
          active: id === 'p', revision: 1, contentRevision: id === 'p' ? contentRevision : 1, incarnationId: id, description: '' })) };
        case 'mods.list': {
          const items = profileId === 'p' ? mods.filter(mod => !('query' in params) || params.query === mod.displayName) : [];
          // A post-restore renderer refresh may still see the unadvanced list.
          const listRevision = outcome === 'legacy-reuse' && restored && !approved ? liveRevision - 1 : liveRevision;
          return { profileId, contentRevision: listRevision, items, total: items.length };
        }
        case 'mods.get': {
          const id = 'profileModId' in params ? params.profileModId : undefined;
          expect(profileId).toBe('p');
          expect(id).toBe('在线模组');
          return { summary: mods.find(mod => mod.profileModId === id), versions: [] };
        }
        case 'groups.list': return { profileId,
          contentRevision: outcome === 'legacy-reuse' && restored && !approved ? liveRevision - 1 : liveRevision, items: [] };
        case 'profiles.contentState': return { profileId, contentRevision: liveRevision, operations: [], recoveryRequired: false,
          writable: profileId !== 'p' || (downloadState !== 'running' && downloadState !== 'awaiting-approval') || cached };
        case 'install.receipts': return installed ? { installationId,
          items: [{ receiptId: 'r', installationId, planHash, fileCount: 1, profileRevision: 1, committedAtMs: 1 }],
          deployedProfile: { profileId: 'p', profileIncarnationId: 'p', contentRevision, installationIncarnationId: 'i:1', variantId } } : { installationId, items: [] };
        case 'install.detectInputs':
          detectedRevisions.push(liveRevision);
          return { profileId, items: mods.filter(mod => mod.enabled).map(mod => {
            const id = mod.profileModId;
            const verified = id === '已缓存' || id === '不支持的模组' || (id === '旧版模组' ? restored : id === '在线模组' && cached);
            return { profileModId: id, sourceId: mod.mod.sourceId, legacyCacheAvailable: id === '旧版模组' && !restored,
              verified, format: verified && id !== '不支持的模组' ? (id === '在线模组' ? 'zip' : 'pak') : undefined, audioOnlyHint: false };
          }) };
        case 'install.restoreLegacyCache':
          expect(params).toEqual({ profileId: 'p', expectedContentRevision: 3 });
          restored = true; contentRevision++;
          return { restoredCount: 1, contentRevision };
        case 'mods.updateBatch':
          expect(params).toEqual({ profileId: 'p', profileModIds: ['在线模组'], expectedContentRevision: contentRevision,
            mode: 'prepare-and-apply', versionPolicy: 'selected' });
          downloadState = 'running';
          return { jobId: 'download-job' };
        case 'settings.get': return { values: {}, revision: 1 };
        case 'install.plan':
          expect(params).toEqual({ profileId: 'p', revision: 1, contentRevision, gameId, installationId,
            options: { variantId, settingsRevision: 1, settings: {}, inputMetadata: mods.filter(mod => mod.enabled).map(mod => ({
              profileModId: mod.profileModId, format: mod.profileModId === '在线模组' ? 'zip' : 'pak', audioOnlyHint: false,
            })) } });
          return { jobId: 'plan-job' };
        case 'actions.get': return 'actionId' in params && params.actionId === 'provider' ?
          { actionId: 'provider', revision: 1, kind: 'browser-download', state: 'pending', target: { authorizationUrl: 'https://example.test/download' } } :
          { actionId: 'human', revision: 1, kind: 'install-approval', state: 'pending', operationId: 'plan', planHash };
        case 'actions.approve': approved = true; return {};
        case 'install.apply':
          expect(approved).toBe(true); expect(params).toEqual({ approvalRef: 'human', planHash, planId: 'plan' });
          installed = true;
          return { jobId: 'apply-job' };
        case 'jobs.watch': {
          const jobId = 'jobId' in params ? params.jobId : undefined;
          const downloading = jobId === 'download-job', planning = jobId === 'plan-job';
          const command = downloading ? 'library.download.apply' : planning ? 'install.plan' : 'install.apply';
          const state = downloading ? downloadState : planning && !approved ? 'awaiting-approval' : 'succeeded';
          const seq = downloading ? (state === 'running' ? 1 : 2) : planning && approved ? 2 : 1;
          const result = downloading ? (state === 'succeeded' ? { applied: true, contentRevision: downloadRevision } : undefined) :
            planning ? { planId: 'plan', planHash } : { disposition: 'committed', planHash };
          const transfer = downloading && state === 'running';
          const event = transfer ? {
            messageKey: 'download.transferring', completedUnits: 0, totalUnits: 1,
            details: { displayName: '在线模组', profileModId: '在线模组' },
          } : state === 'awaiting-approval' ? { details: { actionId: downloading ? 'provider' : 'human' } } : {};
          return { snapshot: { jobId, command, state, generationId: 'g', lastSeq: seq, result, ...jobTimes,
            error: downloading && state === 'failed' ? { code: 'DOWNLOAD_FAILED', messageKey: 'download.failed',
              details: { operation: 'download', impact: 'profile_unchanged',
                failedMod: { profileModId: '在线模组', modId: '在线模组', displayName: '在线模组' } } } : undefined },
            events: 'afterSeq' in params && params.afterSeq === seq ? [] : [{ jobId, seq, generationId: 'g', state, ...event }],
            nextAfterSeq: seq };
        }
        default: throw new Error(`Unexpected cache preflight request ${method}`);
      }
    });
    const nativeConfirm = vi.spyOn(window, 'confirm');
    const { root, toolbar } = await open();
    const button = () => root.querySelector<HTMLButtonElement>('.library-install-button')!;
    const count = (command: string) => calls.mock.calls.filter(([, method]) => method === command).length;
    await React.act(async () => { button().click(); });
    if (outcome === 'legacy-reuse') {
      expect(detectedRevisions).toEqual([3, 4]);
      expect(count('mods.updateBatch')).toBe(0);
    } else {
      expect(button().textContent).toContain('下载模组文件 0%');
      expect(root.querySelector('.library-deploy-hud')?.textContent).toContain('当前模组：在线模组 · 已完成 0 / 1 个模组');
      expect(button().disabled).toBe(true);
      expect(count('install.plan')).toBe(0);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(nativeConfirm).not.toHaveBeenCalled();
      if (outcome === 'switched') {
        await React.act(async () => { toolbar.querySelector('.library-profile-select input')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
        await React.act(async () => { [...document.querySelectorAll<HTMLElement>('.ant-select-item-option-content')].find(option => option.textContent === 'q')!.click(); });
        expect(toolbar.textContent).toContain('q');
      }
      if (outcome !== 'failed' && outcome !== 'cancelled' && outcome !== 'manual-action') {
        downloadRevision = ++contentRevision;
        if (outcome === 'concurrent-edit') contentRevision++;
        cached = true;
        // The profile poll may see the commit while the job still reports running. Neither is enough alone.
        const oldLists = count('mods.list');
        // Flush React between chunks, as it would render between real progress events.
        const ticks = outcome === 'downloaded' ? 81 : 1;
        for (let tick = 0; tick < ticks; tick++) {
          await React.act(async () => { await vi.advanceTimersByTimeAsync(750); });
        }
        if (outcome !== 'switched') expect(count('mods.list')).toBeGreaterThan(oldLists);
        expect(count('install.plan')).toBe(0);
        if (outcome !== 'switched') expect(button().textContent).toContain('下载模组文件 0%');
        if (outcome === 'still-missing') cached = false;
      }
      downloadState = outcome === 'failed' || outcome === 'cancelled' ? outcome :
        outcome === 'manual-action' ? 'awaiting-approval' : 'succeeded';
      await React.act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(count('mods.updateBatch')).toBe(1);
    }
    expect(count('install.restoreLegacyCache')).toBe(outcome.startsWith('legacy-') ? 1 : 0);
    if (outcome === 'downloaded' || outcome === 'legacy-reuse' || outcome === 'legacy-partial') {
      expect(detectedRevisions).toEqual(outcome === 'legacy-partial' ? [3, 4, 5] : [3, 4]);
      expect(nativeConfirm).not.toHaveBeenCalled();
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(installed).toBe(true);
      expect(button().textContent).toContain('启动游戏');
      return;
    }
    expect(count('install.plan')).toBe(0);
    expect(count('actions.approve')).toBe(0);
    expect(count('install.apply')).toBe(0);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(nativeConfirm).not.toHaveBeenCalled();
    if (outcome === 'local-and-unsupported') {
      expect(root.textContent).toContain('请重新导入本地文件');
      expect(root.textContent).toContain('格式无法识别');
    }
    if (outcome === 'still-missing') expect(root.textContent).toContain('仍缺少可用的下载缓存');
    if (outcome === 'concurrent-edit') expect(root.textContent).toContain('已变化');
    if (outcome === 'cancelled') expect(root.textContent).toContain('下载已取消');
    if (outcome === 'switched') expect(button().disabled).toBe(false);
    if (outcome === 'failed' || outcome === 'manual-action') {
      await React.act(async () => { await workbench!.navigate('/mintcat.library/downloads'); });
      const card = root.querySelector('.library-task-card')!;
      if (outcome === 'manual-action') expect(labeledButton(card, '打开来源下载页面')).toBeDefined();
      else {
        expect(labeledButton(card, '重新下载')).toBeUndefined();
        const selectProfile = async (name: string) => {
          await React.act(async () => { toolbar.querySelector('.library-profile-select input')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
          await React.act(async () => { [...document.querySelectorAll<HTMLElement>('.ant-select-item-option-content')].find(option => option.textContent === name)!.click(); });
        };
        await selectProfile('q');
        expect(labeledButton(root, '定位模组')).toBeUndefined();
        await selectProfile('p');
        await clickButton(root, '定位模组');
        expect(root.querySelector('tr[data-mod-id="在线模组"]')).not.toBeNull();
        expect(count('mods.updateBatch')).toBe(1);
      }
    }
  });
  it('routes both games into the shared renderer with independent drafts and unchanged request revisions', async () => {
    const settings: Record<string, { values: { rootPath: string }; revision: number }> = {
      'game:drg': { values: { rootPath: '/drg' }, revision: 4 }, 'game:rogue-core': { values: { rootPath: '/rogue' }, revision: 9 },
    };
    vi.mocked(requestApplication).mockImplementation(async (_directory, method, params) => {
      if (method === 'modules.list') return { generationId: 'games', modules: ['drg', 'rogue-core'].map(id => ({ moduleId: `mintcat.game.${id}`, enabled: true, game: { gameId: `game:${id}`, displayName: id, descriptor: { gameId: `game:${id}`, displayName: id, settingsSchemaVersion: 1, settingsSchema: { type: 'object', properties: { rootPath: { type: 'string' } } }, variants: [], sourceBindings: [] } } })) };
      if (method === 'games.list') return { items: [] };
      if (method === 'settings.get' || method === 'settings.update') {
        if (!('scope' in params) || !params.scope || typeof params.scope !== 'object' || !('gameId' in params.scope) || typeof params.scope.gameId !== 'string') throw new Error('Missing explicit game scope');
        const gameId = params.scope.gameId;
        if (method === 'settings.update') {
          expect('expectedRevision' in params && params.expectedRevision).toBe(settings[gameId].revision);
          if (!('values' in params) || !params.values || typeof params.values !== 'object' || !('rootPath' in params.values) || typeof params.values.rootPath !== 'string') throw new Error('Missing settings values');
          settings[gameId] = { values: { rootPath: params.values.rootPath }, revision: settings[gameId].revision + 1 };
        }
        return structuredClone(settings[gameId]);
      }
      if (method === 'backup.cloud.list') return [];
      throw new Error(`Unexpected request ${method}`);
    });
    const { root } = await open();
    await React.act(async () => { await workbench!.navigate('/mintcat.game.drg/settings'); });
    expect(root.textContent).toContain('安装目录');
    expect(root.textContent).toContain('运行参数');
    const drg = root.querySelector<HTMLInputElement>('.game-settings input')!; drg.value = '/draft'; drg.dispatchEvent(new Event('input', { bubbles: true }));
    let leaveNav!: Promise<void>;
    await React.act(async () => { leaveNav = workbench!.navigate('/mintcat.game.rogue-core/settings'); });
    await clickButton(document.querySelector('[role="dialog"]')!, '离开页面');
    await React.act(async () => { await leaveNav; });
    expect(root.querySelector<HTMLInputElement>('.game-settings input')!.value).toBe('/rogue');
    await React.act(async () => { await workbench!.navigate('/mintcat.game.drg/settings'); });
    expect(root.querySelector<HTMLInputElement>('.game-settings input')!.value).toBe('/draft');
    await React.act(async () => { setUiTheme('Blue'); }); expect(root.querySelector<HTMLInputElement>('.game-settings input')!.value).toBe('/draft');
    await React.act(async () => { root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(settings['game:drg']).toEqual({ values: { rootPath: '/draft' }, revision: 5 });
    expect(settings['game:rogue-core']).toEqual({ values: { rootPath: '/rogue' }, revision: 9 });
  });
  it('reads and edits registered Library metadata without plugins and preserves game selection', async () => {
    const games: GameSummary[] = ['a', 'b'].map(id => ({ gameId: `game:retained-${id}`, gameKey: `retained-${id}`, displayName: `保留游戏${id.toUpperCase()}`, active: true, installations: [] }));
    const profiles: ProfileSummary[] = games.map((game, index) => ({ profileId: `profile-${index}`, gameId: game.gameId, name: `旧配置${index}`, displayName: `旧配置${index}`, active: true, description: '', revision: 3, contentRevision: 7, incarnationId: `profile-incarnation-${index}` }));
    const mods: ModSummary[] = profiles.map((profile, index) => ({ profileModId: `profile-mod-${index}`, incarnationId: `mod-incarnation-${index}`, modId: `mod-${index}`, mod: { sourceId: 'modio', remoteGameKey: games[index].gameKey, remoteModId: `remote-${index}` }, displayName: `保留模组${index}`, tags: [], approvalStatus: '', entityRevision: 1, enabled: true, sortOrder: 0, versionSelection: { kind: 'auto' } }));
    mods[1].tags = ['v1.39'];
    mods[1].currentDisplayVersion = '2.7.0';
    const session = new SessionStore(localStorage, `mintcat.workbench.session.v1/${encodeURIComponent('/isolated-test')}`);
    session.set('mintcat.library/library', 1, { gameId: games[1].gameId, profileId: profiles[1].profileId, query: '', jobs: [] });
    let pendingSwitch: (() => void) | undefined;
    let pauseNextSelection = false;
    vi.mocked(requestApplication).mockImplementation(async (_directory, method, params) => {
      if (method === 'modules.list') return { generationId: 'builtins', modules: [] };
      if (method === 'games.list') {
        if ('gameId' in params) return { items: games.filter(game => game.gameId === params.gameId) };
        return 'cursor' in params ? { items: [games[1]] } : { items: [games[0]], nextCursor: 'registered-game-next' };
      }
      if (method === 'profiles.list') {
        if (pauseNextSelection && 'gameId' in params && params.gameId === games[0].gameId) {
          await new Promise<void>(resolve => { pendingSwitch = resolve; });
        }
        return { items: profiles.filter(profile => 'gameId' in params && profile.gameId === params.gameId) };
      }
      const profile = profiles.find(item => 'profileId' in params && item.profileId === params.profileId);
      if (!profile) throw new Error('No selected retained profile');
      const mod = mods.find(item => item.mod.remoteGameKey === games.find(game => game.gameId === profile.gameId)!.gameKey)!;
      if (method === 'mods.list') return { profileId: profile.profileId, contentRevision: profile.contentRevision, total: 1, items: [structuredClone(mod)] };
      if (method === 'groups.list') return { profileId: profile.profileId, contentRevision: profile.contentRevision, items: [] };
      if (method === 'profiles.contentState') return { profileId: profile.profileId, contentRevision: profile.contentRevision, writable: true, recoveryRequired: false, operations: [] };
      if (method === 'mods.setEnabled') {
        if (!('expectedContentRevision' in params) || params.expectedContentRevision !== profile.contentRevision || !('enabled' in params) || typeof params.enabled !== 'boolean') throw new Error('Stale retained content edit');
        mod.enabled = params.enabled; profile.contentRevision++;
        return { operationId: 'metadata-edit', profileId: profile.profileId, revision: profile.revision, contentRevision: profile.contentRevision, changed: true };
      }
      if (method === 'profiles.update') {
        if (!('expectedRevision' in params) || params.expectedRevision !== profile.revision || !('name' in params) || typeof params.name !== 'string') throw new Error('Stale retained profile edit');
        profile.name = profile.displayName = params.name; profile.revision++; return structuredClone(profile);
      }
      throw new Error(`Unexpected retained Library request ${method}`);
    });
    const { root, toolbar, rescue } = await open();
    expect(root.querySelector('#mc-game-switcher')?.textContent).toContain('保留游戏B'); expect(toolbar.textContent).toContain('旧配置1');
    expect(root.querySelector('table')!.textContent).toContain('保留模组1');
    expect(root.querySelector('table')!.textContent).not.toContain('保留模组0');
    expect(root.querySelector<HTMLButtonElement>('.library-install-button')!.disabled).toBe(true);
    const sourceMarker = () => root.querySelector<HTMLElement>('tr[data-mod-id="profile-mod-1"] .library-mod-source-dot')!;
    const statusTab = (name: string) => [...root.querySelectorAll<HTMLButtonElement>('.library-filter-pill')].find(button => button.textContent?.startsWith(name))!;
    expect(sourceMarker().dataset.signal).toBeUndefined();
    expect(root.querySelector('.library-version-cell')?.textContent).toContain('2.7.0');
    expect(statusTab('待处理').dataset.empty).toBe('true');
    await React.act(async () => { statusTab('待处理').click(); });
    expect(root.querySelector('tr[data-mod-id]')).toBeNull();
    await React.act(async () => { statusTab('全部').click(); });
    expect(sourceMarker().dataset.signal).toBeUndefined();
    await React.act(async () => { root.querySelector<HTMLButtonElement>('tr[data-mod-id="profile-mod-1"] button[role="switch"]')!.click(); });
    expect(root.querySelector('tr[data-mod-id="profile-mod-1"] button[role="switch"]')!.getAttribute('aria-checked')).toBe('false');
    expect(sourceMarker().dataset.signal).toBe('off');
    await React.act(async () => {
      sourceMarker().closest('tr')!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    });
    expect(sourceMarker().dataset.signal).toBe('on');
    await clickButton(root, '导入 / 添加模组');
    await React.act(async () => {
      [...document.querySelectorAll<HTMLButtonElement>('.library-import-tab')].find(button => button.textContent?.includes('本地文件'))!.click();
    });
    expect([...document.querySelectorAll<HTMLButtonElement>('.ant-modal button')].find(button => button.textContent === '选择文件')!.disabled).toBe(true);
    await React.act(async () => { document.querySelector<HTMLButtonElement>('.ant-modal-close')!.click(); });
    await React.act(async () => { toolbar.querySelector<HTMLButtonElement>('button[aria-label="管理配置"]')!.click(); });
    await React.act(async () => { [...document.querySelectorAll('button')].find(button => button.textContent === '编辑配置')!.click(); });
    await React.act(async () => {
      const input = document.querySelector<HTMLInputElement>('input[aria-label="配置名称"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '新配置B');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await React.act(async () => { document.querySelector<HTMLButtonElement>('.mc-profiles-form button[type="submit"]')!.click(); });
    expect(toolbar.textContent).toContain('新配置B');
    pauseNextSelection = true;
    await React.act(async () => { root.querySelector<HTMLInputElement>('#mc-game-switcher .library-game-select input')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
    await React.act(async () => { [...document.querySelectorAll<HTMLElement>('.ant-select-item-option-content')].find(option => option.textContent === '保留游戏A')!.click(); });
    await React.act(async () => { pendingSwitch!(); });
    expect(root.querySelector('#mc-game-switcher')?.textContent).toContain('保留游戏A');
    expect(root.querySelector('table')!.textContent).toContain('保留模组0');
    expect(root.querySelector('table')!.textContent).not.toContain('保留模组1');
    expect(toolbar.textContent).toContain('旧配置0');
    expect(rescue).not.toHaveBeenCalled();
  });
  it('keeps an accepted backup task alive across navigation and recovers its original request key', async () => {
    let finish!: (job: { jobId: string }) => void;
    let submitted = false;
    const snapshot = { jobId: 'backup-task', command: 'backup.export', state: 'running', generationId: 'builtins', lastSeq: 1, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
    vi.mocked(requestApplication).mockImplementation(async (_directory, method) => {
      if (method === 'modules.list') return { generationId: 'builtins', modules: [] };
      if (method === 'games.list') return { items: [] };
      if (method === 'backup.cloud.list') return [];
      if (method === 'backup.export') {
        if (submitted) return { jobId: snapshot.jobId };
        submitted = true; return new Promise<{ jobId: string }>(resolve => { finish = resolve; });
      }
      if (method === 'jobs.get') return snapshot;
      if (method === 'jobs.watch') return { snapshot, events: [], nextAfterSeq: 1, retentionStartSeq: 1, resetRequired: false };
      throw new Error(`Unexpected request ${method}`);
    });
    const { root } = await open();
    await React.act(async () => { await workbench!.navigate('/mintcat.feature.backup/backups'); });
    await React.act(async () => { root.querySelector<HTMLElement>('.mintcat-backup-advanced-label')!.click(); });
    await React.act(async () => {
      const input = root.querySelector<HTMLInputElement>('input[aria-label="备份导出路径"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '/isolated-test/archive.json');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await clickButton(root, '导出到指定路径');
    expect(submitted).toBe(true);
    await React.act(async () => { await workbench!.navigate('/mintcat.library/downloads'); finish({ jobId: snapshot.jobId }); });
    expect(vi.mocked(requestApplication).mock.calls.some(([, method]) => method === 'jobs.cancel')).toBe(false);
    await React.act(async () => { await workbench!.navigate('/mintcat.feature.backup/backups'); });
    expect(root.textContent).toContain('尚未取得提交结果');
    await React.act(async () => { [...root.querySelectorAll('button')].find(button => button.textContent === '重新获取任务')!.click(); });
    const submissions = vi.mocked(requestApplication).mock.calls.filter(([, method]) => method === 'backup.export');
    expect(submissions).toHaveLength(2); expect(submissions[0][3]).toEqual(expect.any(String)); expect(submissions[1][3]).toBe(submissions[0][3]);
    expect(root.textContent).not.toContain('尚未取得提交结果');
    await React.act(async () => { workbench!.dispose(); });
    expect(vi.mocked(requestApplication).mock.calls.some(([, method]) => method === 'jobs.cancel')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each([
    { name: 'ordinary legacy import with credential consent', replacement: false, cancel: false },
    { name: 'legacy replacement without credential consent', replacement: true, cancel: false },
    { name: 'canceled legacy replacement', replacement: true, cancel: true },
  ])('requires explicit confirmation for $name in Backup Settings', async ({ replacement, cancel }) => {
    let state = 'awaiting-approval';
    const sourcePath = 'C:\\legacy\\mintcat.sqlite';
    const action = { actionId: 'legacy-approval', revision: 7, kind: 'backup-owner-import', state: 'pending',
      target: { method: 'library.import-legacy', ownerId: 'mintcat.library', ...(replacement ? { replaceExisting: true } : {}) } };
    const job = { jobId: 'legacy-job', command: 'library.import-legacy', generationId: 'builtins',
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
    const calls = vi.mocked(requestApplication);
    calls.mockImplementation(async (_directory, method) => {
      const waiting = state === 'awaiting-approval';
      const snapshot = { ...job, state, lastSeq: waiting ? 1 : 2 };
      switch (method) {
        case 'modules.list': return { generationId: 'builtins', modules: [] };
        case 'games.list': return { items: [] };
        case 'backup.cloud.list': return [];
        case 'library.import-legacy': return { jobId: job.jobId };
        case 'jobs.get': return snapshot;
        case 'jobs.watch': return { snapshot, events: waiting ? [{ seq: 1, details: { actionId: action.actionId } }] : [],
          nextAfterSeq: snapshot.lastSeq, retentionStartSeq: 1, resetRequired: false };
        case 'actions.get': return action;
        case 'actions.approve': state = 'succeeded'; return {};
        case 'actions.reject': state = 'cancelled'; return {};
        default: throw new Error(`Unexpected request ${method}`);
      }
    });
    const { root } = await open();
    await React.act(async () => { await workbench!.navigate('/mintcat.feature.backup/backups'); });
    await React.act(async () => { root.querySelector<HTMLElement>('.mintcat-backup-advanced-label')!.click(); });
    const nativeConfirm = vi.spyOn(window, 'confirm');
    await fillInput(root, '旧版数据路径', sourcePath);
    await clickButton(root, replacement ? '替换当前模组库' : '从指定路径导入');
    expect(calls).toHaveBeenCalledWith('/isolated-test', 'library.import-legacy', {
      sourcePath, ...(replacement ? { replaceExisting: true } : {}),
    }, expect.any(String));
    expect(nativeConfirm).not.toHaveBeenCalled();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain(replacement ? '确认替换当前模组库' : '确认导入旧版数据');
    if (replacement) {
      expect(root.textContent).toContain('旧版模组库替换待确认');
      expect(dialog.textContent).toContain('配置、分组、模组记录及模组库设置将被替换');
      expect(dialog.textContent).toContain('建议先导出便携备份');
      expect(labeledButton(dialog, '确认替换')?.classList.contains('ant-btn-dangerous')).toBe(true);
    }
    const credentials = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(credentials.checked).toBe(false);
    if (!replacement) await React.act(async () => { credentials.click(); });
    expect(calls.mock.calls.filter(([, method]) => method === 'actions.approve')).toHaveLength(0);
    if (cancel) {
      await clickButton(dialog, '取消');
      expect(calls).toHaveBeenCalledWith('/isolated-test', 'actions.reject', {
        actionId: action.actionId, expectedRevision: action.revision, reason: '用户取消导入',
      }, expect.any(String));
      expect(calls.mock.calls.filter(([, method]) => method === 'actions.approve')).toHaveLength(0);
      return;
    }
    await clickButton(dialog, replacement ? '确认替换' : '确认导入');
    expect(calls).toHaveBeenCalledWith('/isolated-test', 'actions.approve', {
      actionId: action.actionId, expectedRevision: action.revision,
      response: { approved: true, importCredentials: !replacement, ...(replacement ? { replaceExisting: true } : {}) },
    }, expect.any(String));
    expect(root.textContent).toContain(replacement ? '模组库替换完成' : '旧版数据导入完成');
  });
  it('manages remote source credentials from runtime settings without editing config files', async () => {
    let modioConfigured = false;
    vi.mocked(requestApplication).mockImplementation(async (_directory, method, params, key) => {
      if (method === 'modules.list') return { generationId: 'builtins', modules: [] };
      if (method === 'games.list') return { items: [] };
      if (method === 'sources.list') return { sources: [{ sourceId: 'modio', credentialConfigured: modioConfigured }] };
      if (method === 'sources.credentials.set') {
        expect(key).toEqual(expect.any(String));
        expect(params).toEqual({ sourceId: 'modio', secret: 'modio-oauth-secret-123' });
        modioConfigured = true;
        return { sourceId: 'modio', credentialConfigured: true };
      }
      if (method === 'sources.credentials.clear') {
        expect(key).toEqual(expect.any(String));
        expect(params).toEqual({ sourceId: 'modio' });
        modioConfigured = false;
        return { sourceId: 'modio', credentialConfigured: false };
      }
      throw new Error(`Unexpected request ${method}`);
    });
    const { root, rescue } = await open();
    await React.act(async () => { await workbench!.navigate('/mintcat.desktop/runtime'); });
    expect(root.textContent).toContain('未配置凭据');
    await React.act(async () => {
      [...root.querySelectorAll('button')].find(button => button.textContent === '配置凭据')!.click();
    });
    await React.act(async () => {
      const input = document.querySelector<HTMLInputElement>('input[aria-label="来源凭据输入框"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'modio-oauth-secret-123');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await React.act(async () => {
      [...document.querySelectorAll('.ant-modal')].find(modal => modal.textContent?.includes('配置 mod.io 凭据'))!
        .querySelector<HTMLButtonElement>('.ant-btn-primary')!.click();
    });
    expect(root.textContent).toContain('已配置凭据');
    expect(root.textContent).toContain('更换凭据');
    await React.act(async () => {
      [...root.querySelectorAll('button')].find(button => button.textContent === '清除凭据')!.click();
    });
    expect(root.textContent).toContain('未配置凭据');
    expect(rescue).not.toHaveBeenCalled();
  });
  it.each([true, false])('keeps accepted online adds in Task Center across navigation (child scheduled: %s)', async scheduled => {
    let searchCalls = 0;
    const game = { gameId: 'game:drg', gameKey: 'drg', displayName: 'Deep Rock Galactic', active: true, installations: [] };
    const profile: ProfileSummary = { profileId: 'profile-1', gameId: game.gameId, name: 'new', displayName: 'new', active: true, description: '', revision: 1, contentRevision: 1, incarnationId: 'inc-1' };
    const added: ModSummary = { profileModId: 'membership-100', incarnationId: 'membership-inc', modId: 'mod-100',
      mod: { sourceId: 'modio', remoteGameKey: 'drg', remoteModId: '100' }, displayName: '热门 DRG 模组', tags: [], approvalStatus: '',
      entityRevision: 1, enabled: true, sortOrder: 0, versionSelection: { kind: 'auto' } };
    let accepted = false;
    vi.mocked(requestApplication).mockImplementation(async (_directory, method, params) => {
      if (method === 'modules.list') return { generationId: 'drg-gen', modules: [{ moduleId: 'mintcat.game.drg', enabled: true, game: { gameId: game.gameId, displayName: game.displayName, descriptor: { gameId: game.gameId, displayName: game.displayName, settingsSchemaVersion: 1, settingsSchema: { type: 'object', properties: {} }, variants: [], sourceBindings: [{ sourceId: 'modio', remoteGameKey: 'drg' }] } } }] };
      if (method === 'games.list') return { items: [game] };
      if (method === 'profiles.list') return { items: [profile] };
      if (method === 'mods.list') return { profileId: profile.profileId, contentRevision: 1, total: Number(accepted), items: accepted ? [added] : [] };
      if (method === 'groups.list') return { profileId: profile.profileId, contentRevision: 1, items: [] };
      if (method === 'profiles.contentState') return { profileId: profile.profileId, contentRevision: 1, writable: true, recoveryRequired: false, operations: [] };
      if (method === 'sources.list') return { sources: [{ sourceId: 'modio', credentialConfigured: true }] };
      if (method === 'sources.search') {
        searchCalls++;
        return { items: [{ reference: { sourceId: 'modio', remoteGameKey: 'drg', remoteModId: '100' }, displayName: '热门 DRG 模组' }] };
      }
      if (method === 'mods.add') { accepted = true; return { jobId: 'job-add-1' }; }
      if (method === 'jobs.watch' && 'jobId' in params) {
        const jobId = params.jobId;
        const command = jobId === 'job-add-1' ? 'mods.add' : 'library.download.apply';
        const result = command === 'mods.add'
          ? { profileId: profile.profileId, profileModId: added.profileModId, modId: added.modId,
            ...(scheduled ? { downloadJobId: 'job-download-1' } : { downloadErrorCode: 'DOWNLOAD_QUEUE_FAILED' }) }
          : {};
        return {
          snapshot: { jobId, command, state: 'succeeded', result, lastSeq: 1, ...jobTimes },
          events: [], nextAfterSeq: 1, retentionStartSeq: 1, resetRequired: false,
        };
      }
      throw new Error(`Unexpected request ${method}`);
    });
    const { root, rescue } = await open();
    await React.act(async () => { await workbench!.navigate('/mintcat.ui.search/search'); });
    expect(searchCalls).toBe(1);
    expect(root.textContent).toContain('热门 DRG 模组');
    expect(root.textContent).not.toContain('探索在线模组库');

    // One-click add submits immediately without opening a configuration modal.
    await React.act(async () => {
      [...root.querySelectorAll('button')].find(button => button.textContent === '添加')!.click();
    });
    expect(document.querySelector('.ant-modal')).toBeNull();
    expect(root.textContent).toContain('前往模组管理一键安装');
    expect(root.querySelector('.module-notice')?.textContent).toContain('已提交添加到“new”的任务，将尝试下载模组文件');
    // Navigating away and back clears the stale banner and immediately restores cached catalog items.
    await React.act(async () => { await workbench!.navigate('/mintcat.library/downloads'); });
    expect(root.querySelector('.module-notice')?.textContent).toBe('');
    if (scheduled) {
      const child = [...root.querySelectorAll('.library-task-card')].find(card => card.textContent?.includes('job-download-1'))!;
      await clickButton(child, '移除记录');
    } else {
      const failed = root.querySelector('.library-task-card--error')!;
      expect(failed.textContent).toContain(added.displayName);
      const details = failed.querySelector<HTMLDetailsElement>('details')!;
      expect(details.open).toBe(false);
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
      expect(details.querySelector('pre')?.textContent).toContain('DOWNLOAD_QUEUE_FAILED');
      expect(labeledButton(failed, '重新下载')).toBeUndefined();
      await clickButton(failed, '定位模组');
      expect(root.querySelector(`tr[data-mod-id="${added.profileModId}"]`)).not.toBeNull();
      expect(vi.mocked(requestApplication).mock.calls.filter(([, method]) => method === 'mods.add')).toHaveLength(1);
    }
    await React.act(async () => { await workbench!.navigate('/mintcat.ui.search/search'); });
    expect(root.querySelector('.module-notice')?.textContent).toBe('');
    expect(searchCalls).toBe(1);
    expect(root.textContent).toContain('热门 DRG 模组');
    expect(root.textContent).not.toContain('探索在线模组库');
    await React.act(async () => { await workbench!.navigate('/mintcat.library/downloads'); });
    expect(root.querySelectorAll('.library-task-card')).toHaveLength(1);
    expect(root.querySelector('.library-task-list')?.textContent).not.toContain('job-download-1');
    expect(rescue).not.toHaveBeenCalled();
  });
  it.each([true, false])('follows a search add to Nexus authorization after navigation (native: %s)', async native => {
    const game = { gameId: 'game:drg', gameKey: 'drg', displayName: 'Deep Rock Galactic', installations: [] };
    const profile = { gameId: game.gameId, profileId: 'p', active: true, name: 'Test', displayName: 'Test', contentRevision: 1 };
    const binding = { sourceId: 'nexusmods', remoteGameKey: 'deeprockgalactic' };
    const descriptor = { ...game, variants: [], sourceBindings: [binding] };
    const pageUrl = 'https://www.nexusmods.com/deeprockgalactic/mods/12?tab=files&file_id=34';
    let actionId = 'first', revision = 1;
    const calls = vi.mocked(requestApplication).mockImplementation(async (_dir, method, params) => {
      switch (method) {
        case 'modules.list': return { generationId: 'g', modules: [{ moduleId: 'mintcat.game.drg', enabled: true, game: { ...game, descriptor } }] };
        case 'games.list': return { items: [game] };
        case 'profiles.list': return { items: [profile] };
        case 'mods.list':
        case 'groups.list': return { profileId: 'p', contentRevision: 1, items: [], total: 0 };
        case 'profiles.contentState': return { profileId: 'p', contentRevision: 1, writable: true, recoveryRequired: false, operations: [] };
        case 'sources.list': return { sources: [{ sourceId: binding.sourceId, credentialConfigured: true }] };
        case 'sources.search': return { items: [{ reference: { ...binding, remoteModId: '12' }, displayName: 'Nexus mod' }] };
        case 'mods.add': return { jobId: 'add' };
        case 'jobs.watch': {
          const parent = 'jobId' in params && params.jobId === 'add';
          const lastSeq = parent ? 1 : revision;
          const snapshot = parent
            ? { jobId: 'add', command: 'mods.add', state: 'succeeded', result: { downloadJobId: 'download' } }
            : { jobId: 'download', command: 'library.download.apply', state: 'awaiting-approval' };
          return { snapshot: { ...snapshot, lastSeq, ...jobTimes }, nextAfterSeq: lastSeq, retentionStartSeq: 1, resetRequired: false,
            events: parent || ('afterSeq' in params && params.afterSeq === lastSeq) ? [] : [{ seq: lastSeq, details: { actionId } }] };
        }
        case 'actions.get': return { actionId, revision: 1, kind: 'browser-download', state: 'pending',
          target: { authorizationUrl: actionId === 'other' ? 'https://example.test/file' : pageUrl } };
        default: throw new Error(`Unexpected request ${method}`);
      }
    });
    const launch = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('isTauri', native);
    if (native) {
      mockWindows('main');
      mockIPC((command, args) => command === 'open_nexus_download' || command === 'open_external_url'
        ? launch(command, args) : null, { shouldMockEvents: true });
    }
    try {
      history.replaceState(null, '', '#/mintcat.ui.search/search');
      const { root } = await open();
      await clickButton(root, '添加');
      await React.act(async () => {
        await workbench!.navigate('/mintcat.desktop/settings');
        await vi.advanceTimersByTimeAsync(2250);
      });
      const first = ['open_nexus_download', { dataDir: '/isolated-test', actionId: 'first' }];
      expect(launch.mock.calls).toEqual(native ? [first] : []);
      await React.act(async () => { await workbench!.navigate('/mintcat.library/downloads'); });
      expect(labeledButton(root, '打开来源下载页面')).toBeUndefined();
      if (!native) {
        expect(root.textContent).toContain('桌面版中完成 Nexus Mods 下载授权');
        expect(labeledButton(root, '重新打开下载窗口')).toBeUndefined();
        return;
      }
      expect(root.textContent).toContain('Slow Download');
      expect(launch.mock.calls).toEqual([first]);
      await clickButton(root, '重新打开下载窗口');
      actionId = 'other'; revision++;
      await React.act(async () => { await vi.advanceTimersByTimeAsync(750); });
      expect(labeledButton(root, '打开来源下载页面')).toBeDefined();
      expect(launch.mock.calls).toEqual([first, first]);
      actionId = 'second'; revision++;
      launch.mockRejectedValueOnce(new Error('private callback'));
      await React.act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(root.querySelector('.module-notice')?.textContent).toContain('未能打开 Nexus Mods 下载窗口');
      expect(root.textContent).not.toContain('private callback');
      const second = ['open_nexus_download', { dataDir: '/isolated-test', actionId: 'second' }];
      expect(launch.mock.calls).toEqual([first, first, second]);
      await clickButton(root, '重新打开下载窗口');
      expect(launch.mock.calls).toEqual([first, first, second, second]);
      expect(calls.mock.calls.some(([, method]) => method === 'actions.approve')).toBe(false);
    } finally {
      vi.stubGlobal('isTauri', false);
      if (native) clearMocks();
    }
  });
  it.each([true, false])('routes native file drops through approval and highlights only a committed insert: %s', async inserted => {
    const paths = ['/fixture/baseline.pak'], profileId = 'profile', gameId = 'game:drg';
    const game = { gameId, gameKey: 'drg', displayName: 'DRG', installations: [] };
    const mod = (id: string): ModSummary => ({ profileModId: id, modId: id, incarnationId: id,
      mod: { sourceId: 'local', remoteGameKey: 'drg', remoteModId: id }, displayName: id, tags: [], approvalStatus: '',
      entityRevision: 1, enabled: true, sortOrder: 0, versionSelection: { kind: 'auto' } });
    let approved = false;
    const calls = vi.mocked(requestApplication);
    calls.mockImplementation(async (_directory, method, params) => {
      const revision = approved ? 2 : 1;
      switch (method) {
        case 'modules.list': return { generationId: 'drg', modules: [{ moduleId: 'mintcat.game.drg', enabled: true,
          game: { ...game, descriptor: { variants: [], sourceBindings: [{ sourceId: 'local', remoteGameKey: 'drg' }] } } }] };
        case 'games.list': return { items: [game] };
        case 'profiles.list': return { items: [{ profileId, gameId, displayName: '配置', active: true }] };
        case 'groups.list': return { profileId, contentRevision: revision, items: [] };
        case 'profiles.contentState': return { profileId, contentRevision: revision, writable: true, recoveryRequired: false, operations: [] };
        case 'mods.list': {
          const items = [mod('existing'), ...(approved && inserted ? [mod('inserted')] : [])];
          return { profileId, contentRevision: revision, total: items.length, items };
        }
        case 'mods.importLocal': return { jobId: 'local-job' };
        case 'jobs.watch': return { events: [{ details: { actionId: 'pick' } }], nextAfterSeq: revision, snapshot: {
          command: 'mods.importLocal', jobId: 'local-job', lastSeq: revision, state: approved ? 'succeeded' : 'awaiting-approval',
          ...jobTimes,
          result: approved ? { profileId, profileModId: inserted ? 'inserted' : 'existing', changed: true, profileModCreated: inserted } : undefined,
        } };
        case 'actions.get': return { kind: 'select-file', actionId: 'pick', revision: 1, state: 'pending' };
        case 'actions.approve':
          expect(params).toMatchObject({ actionId: 'pick', response: { selectedPath: paths[0] } });
          approved = true; return {};
        default: throw new Error('Unexpected import command: ' + method);
      }
    });
    mockWindows('main'); vi.stubGlobal('isTauri', true);
    let send!: (payload: DragDropEvent) => void;
    vi.spyOn(Webview.prototype, 'onDragDropEvent').mockImplementation(async handler => {
      send = payload => handler({ event: 'fixture', id: 1, payload });
      return () => {};
    });
    const position = new PhysicalPosition(40, 72);
    try {
      history.replaceState(null, '', '#/mintcat.library/library');
      const { root } = await open();
      const area = root.querySelector('.library-table-area')!;
      Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => area });
      await React.act(async () => { send({ type: 'enter', paths: [], position }); send({ type: 'over', position }); });
      expect(root.querySelector('[data-file-scan]')).toBeNull();
      await React.act(async () => { send({ type: 'enter', paths, position }); });
      expect(root.querySelector('[data-file-scan]')).not.toBeNull();
      expect(calls.mock.calls.some(([, method]) => method === 'mods.importLocal')).toBe(false);
      await React.act(async () => { send({ type: 'drop', paths, position }); });
      expect(approved).toBe(true);
      expect(root.querySelector('[data-file-scan]')).toBeNull();
      expect([...root.querySelectorAll('[data-import-new]')].map(row => row.getAttribute('data-mod-id'))).toEqual(inserted ? ['inserted'] : []);
      expect(calls.mock.calls.some(([, method]) => method === 'install.plan' || method === 'install.apply')).toBe(false);
    } finally {
      Reflect.deleteProperty(document, 'elementFromPoint'); vi.stubGlobal('isTauri', false); clearMocks();
    }
  });
  it('retains interrupted local import records until their outcome can be verified', async () => {
    const game = { gameId: 'game:drg', gameKey: 'drg', displayName: 'Deep Rock Galactic', active: true, installations: [] };
    const profile: ProfileSummary = { profileId: 'profile-drg', gameId: game.gameId, name: '深岩日常方案', displayName: '深岩日常方案', active: true, description: '', revision: 1, contentRevision: 1, incarnationId: 'inc-1' };
    const session = new SessionStore(localStorage, `mintcat.workbench.session.v1/${encodeURIComponent('/isolated-test')}`);
    session.set('mintcat.library/library', 1, {
      gameId: game.gameId,
      profileId: profile.profileId,
      query: '',
      jobs: [{ jobId: 'job-stale-import', profileId: profile.profileId }],
    });
    vi.mocked(requestApplication).mockImplementation(async (_directory, method) => {
      if (method === 'modules.list') return { generationId: 'drg-gen', modules: [{ moduleId: 'mintcat.game.drg', enabled: true, game: { gameId: game.gameId, displayName: game.displayName, descriptor: { gameId: game.gameId, displayName: game.displayName, settingsSchemaVersion: 1, settingsSchema: { type: 'object', properties: {} }, variants: [{ variantId: 'steam', displayName: 'Steam' }], sourceBindings: [{ sourceId: 'local', remoteGameKey: 'drg' }] } } }] };
      if (method === 'games.list') return { items: [game] };
      if (method === 'profiles.list') return { items: [profile] };
      if (method === 'mods.list') return { profileId: profile.profileId, contentRevision: 1, total: 0, items: [] };
      if (method === 'groups.list') return { profileId: profile.profileId, contentRevision: 1, items: [] };
      if (method === 'profiles.contentState') return { profileId: profile.profileId, contentRevision: 1, writable: true, recoveryRequired: false, operations: [] };
      if (method === 'jobs.watch') return {
        snapshot: {
          jobId: 'job-stale-import',
          command: 'mods.importLocal',
          state: 'recovery-required',
          generationId: 'drg-gen',
          lastSeq: 3,
          createdAt: '2026-11-21T06:55:00Z',
          updatedAt: '2026-11-21T06:56:12Z',
          error: {
            code: 'RECOVERY_REQUIRED',
            messageKey: 'source.frozen_configuration_unavailable',
            requestId: 'job-stale-import',
            retryable: false,
            recoveryActions: [],
            details: { reason: 'source snapshot identity mismatch' },
          },
        },
        events: [],
        nextAfterSeq: 3,
        retentionStartSeq: 1,
        resetRequired: false,
      };
      throw new Error(`Unexpected request ${method}`);
    });
    const { root, rescue } = await open();
    expect(root.textContent).not.toContain('页面加载失败');
    await React.act(async () => { await workbench!.navigate('/mintcat.library/downloads'); });
    expect(root.textContent).toContain('深岩日常方案');
    expect(labeledButton(root, '移除记录')).toBeUndefined();
    expect(labeledButton(root, '清除已结束记录')).toBeUndefined();
    await React.act(async () => { await workbench!.navigate('/mintcat.library/library'); });
    session.reload();
    expect(session.get('mintcat.library/library', 1, { jobs: [] as Array<{ jobId: string }> }).jobs)
      .toContainEqual(expect.objectContaining({ jobId: 'job-stale-import' }));
    expect(rescue).not.toHaveBeenCalled();
  });
  it('runs one-click install and one-click uninstall from the Install & Package page without exposing plan/receipt steps', async () => {
    const gameId = 'game:drg', installationId = 'inst-1', variantId = 'steam', planHash = 'sha256:plan-oneclick';
    const profile: ProfileSummary = { profileId: 'prof-1', gameId, name: 'Default', displayName: '默认配置', active: true, description: '', revision: 2, contentRevision: 3, incarnationId: 'p:1' };
    let installed = false, planApproved = false, uninstallApproved = false;
    const calls = vi.mocked(requestApplication);
    calls.mockImplementation(async (_dir, method, params) => {
      switch (method) {
        case 'modules.list': return { generationId: 'g', modules: [{ moduleId: 'mintcat.game.drg', enabled: true,
          game: { gameId, displayName: 'DRG', descriptor: { gameId, displayName: 'DRG', settingsSchemaVersion: 1, settingsSchema: { type: 'object', properties: {} }, variants: [{ variantId, displayName: 'Steam' }], sourceBindings: [] } } }] };
        case 'games.list': return { items: [{ gameId, displayName: 'DRG', gameKey: 'drg', active: true,
          installations: [{ installationId, incarnationId: 'i:1', state: 'configured', rootPath: '/mock/DRG' }] }] };
        case 'profiles.list': return { items: [profile] };
        case 'mods.list': return { profileId: profile.profileId, contentRevision: 3, total: 1, items: [{
          profileModId: 'pm-1', modId: 'm-1', incarnationId: 'inc-1', displayName: '照明增强', enabled: true, sortOrder: 0,
          mod: { sourceId: 'local', remoteGameKey: 'drg', remoteModId: 'm-1' }, tags: [], approvalStatus: '', entityRevision: 1, versionSelection: { kind: 'auto' },
        }] };
        case 'groups.list': return { profileId: profile.profileId, contentRevision: 3, items: [] };
        case 'profiles.contentState': return { profileId: profile.profileId, contentRevision: 3, writable: true, recoveryRequired: false, operations: [] };
        case 'install.detectInputs': return { profileId: profile.profileId, items: [{ profileModId: 'pm-1', sourceId: 'local', verified: true, format: 'pak', audioOnlyHint: false }] };
        case 'install.receipts': return installed
          ? { installationId, items: [{ receiptId: 'rec-1', installationId, planHash, fileCount: 2, profileRevision: 2, committedAtMs: 1_700_000_000_000 }] }
          : { installationId, items: [] };
        case 'settings.get': return { values: {}, revision: 1 };
        case 'install.plan': return { jobId: 'plan-1' };
        case 'install.apply': installed = true; return { jobId: 'apply-1' };
        case 'install.uninstall': return { jobId: 'uninstall-1' };
        case 'actions.get':
          if ('actionId' in params && params.actionId === 'act-uninstall') {
            return { actionId: 'act-uninstall', revision: 1, kind: 'uninstall-approval', state: 'pending', operationId: 'rec-1', planHash };
          }
          return { actionId: 'act-plan', revision: 1, kind: 'install-approval', state: 'pending', operationId: 'plan-id-1', planHash };
        case 'actions.approve':
          if ('actionId' in params && params.actionId === 'act-plan') planApproved = true;
          if ('actionId' in params && params.actionId === 'act-uninstall') { uninstallApproved = true; installed = false; }
          return {};
        case 'jobs.watch': {
          const jobId = 'jobId' in params ? String(params.jobId) : '';
          if (jobId === 'plan-1') {
            return {
              snapshot: { jobId, command: 'install.plan', state: planApproved ? 'succeeded' : 'awaiting-approval', generationId: 'g', lastSeq: planApproved ? 2 : 1, result: { planId: 'plan-id-1', planHash } },
              events: [{ jobId, seq: 1, generationId: 'g', state: 'awaiting-approval', details: { actionId: 'act-plan' } }],
              nextAfterSeq: planApproved ? 2 : 1,
            };
          }
          if (jobId === 'apply-1') {
            return {
              snapshot: { jobId, command: 'install.apply', state: 'succeeded', generationId: 'g', lastSeq: 1, result: { disposition: 'committed', planHash } },
              events: [], nextAfterSeq: 1,
            };
          }
          return {
            snapshot: { jobId, command: 'install.uninstall', state: uninstallApproved ? 'succeeded' : 'awaiting-approval', generationId: 'g', lastSeq: uninstallApproved ? 2 : 1 },
            events: [{ jobId, seq: 1, generationId: 'g', state: 'awaiting-approval', details: { actionId: 'act-uninstall' } }],
            nextAfterSeq: uninstallApproved ? 2 : 1,
          };
        }
        default: throw new Error(`Unexpected install page request ${method}`);
      }
    });
    const { root } = await open();
    await React.act(async () => { await workbench!.navigate('/mintcat.install/tasks'); });
    expect(root.textContent).toContain('一键安装到游戏');
    expect(root.textContent).toContain('照明增强');
    expect(root.textContent).toContain('已就绪 · PAK');
    expect(root.textContent).not.toContain('生成不可变安装计划');
    expect(root.textContent).not.toContain('凭安装收据卸载');
    expect(root.textContent).toContain('当前游戏目录未安装模组');

    // Click one-click install: zero extra modal, straight through plan -> approve -> apply.
    await clickButton(root, '一键安装到游戏');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(installed).toBe(true);
    expect(root.textContent).toContain('已将「默认配置」成功安装到游戏目录');
    expect(root.textContent).toContain('共 2 个文件');

    // Cancel uninstall dialog: does not send install.uninstall RPC.
    await clickButton(root, '一键卸载');
    const cancelDialog = document.querySelector('[role="dialog"]')!;
    expect(cancelDialog.textContent).toContain('卸载已安装模组');
    await clickButton(cancelDialog, '取消');
    expect(calls.mock.calls.some(([, method]) => method === 'install.uninstall')).toBe(false);

    // Confirm uninstall dialog: runs install.uninstall -> actions.approve -> restores clean state.
    await clickButton(root, '一键卸载');
    const confirmDialog = document.querySelector('[role="dialog"]')!;
    await clickButton(confirmDialog, '确认卸载');
    expect(installed).toBe(false);
    expect(root.textContent).toContain('已卸载模组并恢复游戏目录');
    expect(root.textContent).toContain('当前游戏目录未安装模组');
  });
  it('imports multiple dropped local mod files sequentially in one drop', async () => {
    const paths = ['/fixture/a.pak', '/fixture/b.zip'], profileId = 'profile', gameId = 'game:drg';
    const game = { gameId, gameKey: 'drg', displayName: 'DRG', installations: [] };
    let rev = 1, nextJob = 0;
    const approvedPaths: string[] = [];
    const settled = new Set<string>();
    vi.mocked(requestApplication).mockImplementation(async (_dir, method, params) => {
      switch (method) {
        case 'modules.list': return { generationId: 'drg', modules: [{ moduleId: 'mintcat.game.drg', enabled: true,
          game: { ...game, descriptor: { variants: [], sourceBindings: [{ sourceId: 'local', remoteGameKey: 'drg' }] } } }] };
        case 'games.list': return { items: [game] };
        case 'profiles.list': return { items: [{ profileId, gameId, displayName: '默认配置', active: true }] };
        case 'groups.list': return { profileId, contentRevision: rev, items: [] };
        case 'profiles.contentState': return { profileId, contentRevision: rev, writable: true, recoveryRequired: false, operations: [] };
        case 'mods.list': return { profileId, contentRevision: rev, total: approvedPaths.length, items: approvedPaths.map((p, idx) => ({
          profileModId: `pm-${idx}`, modId: `m-${idx}`, incarnationId: `inc-${idx}`, displayName: p, enabled: true, sortOrder: idx,
          mod: { sourceId: 'local', remoteGameKey: 'drg', remoteModId: `m-${idx}` }, tags: [], approvalStatus: '', entityRevision: 1, versionSelection: { kind: 'auto' },
        })) };
        case 'mods.importLocal': return { jobId: `local-${++nextJob}` };
        case 'jobs.watch': {
          const jobId = 'jobId' in params ? String(params.jobId) : '';
          const done = settled.has(jobId);
          return {
            events: [{ details: { actionId: `act-${jobId}` } }],
            nextAfterSeq: done ? 2 : 1,
            snapshot: { command: 'mods.importLocal', jobId, lastSeq: done ? 2 : 1, state: done ? 'succeeded' : 'awaiting-approval', ...jobTimes,
              result: done ? { profileId, profileModId: jobId, changed: true, profileModCreated: true } : undefined },
          };
        }
        case 'actions.get': return { kind: 'select-file', actionId: 'actionId' in params ? String(params.actionId) : 'act', revision: 1, state: 'pending' };
        case 'actions.approve': {
          const actionId = 'actionId' in params ? String(params.actionId) : '';
          const selectedPath = 'response' in params && params.response && typeof params.response === 'object' && 'selectedPath' in params.response
            ? String(params.response.selectedPath) : '';
          approvedPaths.push(selectedPath);
          settled.add(actionId.replace(/^act-/, ''));
          rev++;
          return {};
        }
        default: throw new Error(`Unexpected multi-drop request ${method}`);
      }
    });
    mockWindows('main'); vi.stubGlobal('isTauri', true);
    let send!: (payload: DragDropEvent) => void;
    vi.spyOn(Webview.prototype, 'onDragDropEvent').mockImplementation(async handler => {
      send = payload => handler({ event: 'fixture', id: 1, payload });
      return () => {};
    });
    const position = new PhysicalPosition(40, 72);
    try {
      history.replaceState(null, '', '#/mintcat.library/library');
      const { root } = await open();
      const area = root.querySelector('.library-table-area')!;
      Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => area });
      await React.act(async () => { send({ type: 'drop', paths, position }); });
      expect(approvedPaths).toEqual(paths);
    } finally {
      Reflect.deleteProperty(document, 'elementFromPoint'); vi.stubGlobal('isTauri', false); clearMocks();
    }
  });
});
