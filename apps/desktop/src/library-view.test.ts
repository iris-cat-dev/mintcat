// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import './ui-runtime';
import { getSharedRuntime, mountReactView } from '@mintcat/sdk-ui';
import type { Disposable } from '@mintcat/sdk-ui';
import type { ModSummary } from '@mintcat/sdk-ts';
import type { LibraryActions, LibraryState } from '../../../modules/library/ui/library';
import { LibraryView } from '../../../modules/library/ui/library-view';

const { React } = getSharedRuntime();
let view: Disposable | undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', (media: string) => ({ media, matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
});
afterEach(async () => {
  await React.act(async () => { view?.dispose(); });
  view = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function openLibrary({ roomPakSync = true, tasks = [], withPageActions = false }: { roomPakSync?: boolean; tasks?: LibraryState['tasks']; withPageActions?: boolean } = {}) {
  const items: ModSummary[] = ['modio', 'modio', 'local', 'local'].map((sourceId, i) => ({
    profileModId: `m${i}`, modId: `mod${i}`, incarnationId: `v${i}`, displayName: `Mod ${i}`,
    mod: { sourceId, remoteGameKey: 'drg', remoteModId: String(i) },
    tags: i === 0 ? ['v1.9', 'v1.10', 'A', 'B', 'C'] : [], approvalStatus: '', entityRevision: 1,
    enabled: i % 2 === 0, sortOrder: i, versionSelection: { kind: 'auto' },
  }));
  const state: LibraryState = {
    gameId: 'game:drg', installationId: '', profileId: 'p', variantId: 'steam',
    games: [{ gameId: 'game:drg', displayName: 'DRG', variants: [{ variantId: 'steam', displayName: 'Steam' }],
      sourceIds: ['modio', 'local'], roomPakSync, installations: [] }],
    profiles: [], installations: [], content: { profileId: 'p', contentRevision: 1, operations: [], writable: true, recoveryRequired: false },
    mods: { profileId: 'p', contentRevision: 1, total: items.length, items },
    groups: [], versions: {}, tasks, loading: false, pending: false, message: '', query: '', generation: 0,
    deployments: new Map(), conflicts: [], conflictChecked: false, conflictSkippedIds: [], updateChecks: {},
    checkingUpdates: false, checkingConflicts: false, loadingSubscribed: false, subscribedItems: [],
  };
  const actions: Partial<LibraryActions> = {
    run: vi.fn((action: () => Promise<void>) => { void action(); }), getScrollTop: () => 0, setRoomSync: vi.fn(), setBatchEnabled: vi.fn(),
    loadSubscribed: vi.fn(), addSubscribedMods: vi.fn(),
  };
  const root = document.createElement('section');
  for (const id of ['mc-page-toolbar', 'mc-page-actions', 'mc-profile-status', 'mc-game-switcher']) {
    const host = document.createElement('div');
    host.id = id;
    document.body.append(host);
  }
  document.body.append(root);
  await React.act(async () => {
    view = mountReactView(root, React.createElement(LibraryView, {
      subscribe: () => () => {}, getSnapshot: () => state, actions: actions as LibraryActions, page: tasks.length ? 'downloads' : 'mods',
      toolbar: document.getElementById('mc-page-toolbar')!,
      pageActions: withPageActions ? document.getElementById('mc-page-actions')! : undefined,
    }));
  });
  return { root, actions, items };
}

it('keeps selection in displayed order and drops folded rows before batch actions', async () => {
  const { root, actions } = await openLibrary();
  const all = root.querySelector<HTMLInputElement>('thead input[type=checkbox]')!;
  const checks = root.querySelectorAll<HTMLInputElement>('.library-row-check');
  await React.act(async () => { checks[0].click(); });
  expect(all.indeterminate).toBe(true);
  expect(root.querySelector('[role=toolbar]')).not.toBeNull();
  await React.act(async () => { checks[2].dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })); });
  expect([...checks].map(input => input.checked)).toEqual([true, true, true, false]);
  await React.act(async () => { root.querySelector<HTMLElement>('[data-mod-id="m1"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })); });
  expect(checks[1].checked).toBe(false);
  await React.act(async () => { root.querySelector<HTMLButtonElement>('.library-group-toggle')!.click(); });
  await React.act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { ctrlKey: true, key: 'a' })); });
  expect(all.checked).toBe(true);
  await React.act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); });
  expect(actions.setBatchEnabled).toHaveBeenCalledWith(['m2', 'm3'], true);
  await React.act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
  expect(all.checked).toBe(false);
  expect(root.querySelector('[role=toolbar]')).toBeNull();
  await React.act(async () => { all.click(); });
  expect([...root.querySelectorAll('[aria-selected="true"][data-mod-id]')].map(row => row.getAttribute('data-mod-id'))).toEqual(['m2', 'm3']);
});

it('separates version metadata and exposes room sync and subscription review without automatic import', async () => {
  const { root, actions, items } = await openLibrary();
  expect(document.querySelectorAll('.library-game-select')).toHaveLength(1);
  expect(document.querySelectorAll('.library-profile-select')).toHaveLength(1);
  expect(document.querySelector('#mc-game-switcher .library-game-select')).not.toBeNull();
  expect(document.querySelector('#mc-page-toolbar .library-profile-select')).not.toBeNull();
  expect(document.querySelector('#mc-profile-status')?.textContent).toContain('2 / 4');
  const row = root.querySelector('[data-mod-id="m0"]')!;
  expect(row.querySelector('.library-game-versions')?.textContent).toBe('v1.10+1');
  expect([...row.querySelectorAll('.library-tag')].map(tag => tag.textContent)).toEqual(['A', 'B']);
  expect(row.querySelector('.library-tags')?.getAttribute('aria-label')).toContain('A, B, C');
  await React.act(async () => { row.querySelector<HTMLInputElement>('.library-switch-cell input')!.click(); });
  expect(actions.setRoomSync).toHaveBeenCalledWith(items[0], true);
  expect(root.querySelector('.library-batch-bar')).toBeNull();
  await React.act(async () => { root.querySelector<HTMLButtonElement>('.library-toolbar-actions button')!.click(); });
  expect(actions.loadSubscribed).toHaveBeenCalledWith(false);
  expect(actions.addSubscribedMods).not.toHaveBeenCalled();
});

it('keeps room sync requirements discoverable when the Steam package omits PakSync', async () => {
  const { root } = await openLibrary({ roomPakSync: false });
  expect(root.querySelector<HTMLInputElement>('.library-switch-cell input')?.disabled).toBe(true);
  await React.act(async () => { root.querySelector<HTMLButtonElement>('.library-sync-help')!.click(); });
  const hint = document.querySelector('.library-metadata-panel');
  expect(hint?.textContent).toContain('PakSync');
  expect(hint?.querySelector('a')?.hash).toBe('#/mintcat.library/game-directories');
});

it('links a failed download to the affected volume without issuing a new job', async () => {
  const { root, actions } = await openLibrary({ tasks: [{ profileId: 'p', job: {
    jobId: 'download', command: 'library.download.apply', state: 'failed', generationId: 'g', lastSeq: 2, createdAt: '', updatedAt: '',
    error: { code: 'INSUFFICIENT_SPACE', messageKey: 'storage.insufficient_space', requestId: 'failed', retryable: false, recoveryActions: [],
      details: { stage: 'download', reason: 'insufficient_space', volume: 'E:' } },
  } }] });
  const navigated = vi.fn();
  window.addEventListener('mintcat-ui-navigate', navigated, { once: true });
  const openVolume = [...root.querySelectorAll<HTMLButtonElement>('.library-task-list button')].find(button => /\bE(?:\s*盘|:)/.test(button.textContent ?? ''));
  expect(openVolume).toBeDefined();
  await React.act(async () => { openVolume!.click(); });
  expect(navigated.mock.calls[0][0].detail).toEqual({ icon: 'storage', volume: 'E:' });
  expect(actions.run).not.toHaveBeenCalled();
});

it('switches between compact and detailed mod list modes and portals page actions without a page title', async () => {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  });
  const { root } = await openLibrary({ withPageActions: true });
  expect(root.querySelector('h1')).toBeNull();
  expect(document.querySelector('#mc-page-actions .library-toolbar-actions')).not.toBeNull();
  const scroll = root.querySelector<HTMLElement>('.library-mod-scroll')!;
  expect(scroll.dataset.density).toBe('compact');
  expect(root.querySelector('.library-mod-subline')).toBeNull();

  const detailedBtn = [...root.querySelectorAll<HTMLButtonElement>('.library-density-btn')]
    .find(button => button.textContent?.includes('详细'))!;
  await React.act(async () => { detailedBtn.click(); });
  expect(scroll.dataset.density).toBe('detailed');
  expect(store.get('mintcat.library.density')).toBe('detailed');
  const row = root.querySelector('[data-mod-id="m0"]')!;
  expect(row.querySelector('.library-mod-subline')?.textContent).toContain('mod.io');
  expect([...row.querySelectorAll('.library-tag')].map(tag => tag.textContent)).toEqual(['A', 'B', 'C']);
});
