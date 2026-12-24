import type { GameInstallationCandidate } from '@mintcat/sdk-ts';
import type { Disposable, UiContext, UiErrorPresentation } from '@mintcat/sdk-ui';
import { getSharedRuntime, mountReactView, pickLocalPath, presentUiError, tr, UiErrorNotice, UserFacingError } from '@mintcat/sdk-ui';
import type { ChangeEvent, ReactNode } from 'react';
import { librarySession, loadAvailableGames, saveTarget, selectedTarget } from './game-inventory';
import type { AvailableGame } from './game-inventory';

export interface GameDirectoriesOptions {
  gameId?: string;
  embedded?: boolean;
}

export function displayGamePath(path: string): string {
  // Simplify drive and UNC paths for display only; keep the canonical path for registration.
  return path.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\(?=[a-z]:\\)/i, '');
}

export function pickGamePath(kind: 'directory' | 'file') {
  return pickLocalPath(kind === 'file'
    ? { kind, title: tr('选择游戏主 PAK 文件', 'Choose the game’s main PAK file'), extensions: ['pak'] }
    : { kind, title: tr('选择游戏安装目录或 Paks 目录', 'Choose the game installation or Paks folder') });
}

export async function mountGameDirectories(
  root: HTMLElement,
  context: UiContext,
  options: GameDirectoriesOptions = {},
): Promise<Disposable> {
  const { gameId: fixedGameId, embedded = false } = options;
  let initialGames: AvailableGame[] = [], initialError: UiErrorPresentation | undefined;
  const readOperation = tr('读取已关联的游戏目录', 'Read linked game folders');
  try { initialGames = await loadAvailableGames(context); }
  catch (cause) { initialError = presentUiError(cause, 'host', { operation: readOperation }); }
  const { React, Antd, Icons } = getSharedRuntime();
  const h = React.createElement;
  const row = (title: string, control: ReactNode) => h('label', { className: 'game-settings-field' },
    h('span', { className: 'game-settings-field-title' }, title), control);
  const option = (value: string, label: string) => h('option', { value, key: value }, label);

  function DirectoryForm({ game, refresh, unconfirmed, setLinking }: {
    game: AvailableGame; refresh(impact?: string): Promise<AvailableGame[] | undefined>;
    unconfirmed: Set<string>; setLinking(value: boolean): void;
  }) {
    const [draft, setDraft] = React.useState({ path: '', text: '' });
    const rootPath = draft.path;
    const [candidates, setCandidates] = React.useState<GameInstallationCandidate[]>();
    const [directoryError, setDirectoryError] = React.useState<UiErrorPresentation>();
    const [busy, setBusy] = React.useState(false);
    const running = React.useRef(false);
    const [, redraw] = React.useReducer(value => value + 1, 0);
    const installations = game.installations.filter(item => item.state === 'configured' && item.rootPath);
    const target = selectedTarget(context, game);
    const registrationKey = JSON.stringify([game.gameId, target.variantId, rootPath.trim()]);
    const setDraftPath = (path: string, text = path): void => {
      setDirectoryError(undefined);
      setDraft({ path, text });
    };
    const choose = (patch: Partial<typeof target>): void => {
      saveTarget(context, game.gameId, { ...target, ...patch }); redraw();
    };
    const run = (operation: string, action: () => Promise<void>) => context.guard(async () => {
      if (running.current || context.signal.aborted) return;
      running.current = true;
      setBusy(true);
      try { await action(); }
      catch (cause) {
        if (!context.signal.aborted) setDirectoryError(presentUiError(cause, 'host', { operation }));
      } finally { running.current = false; setBusy(false); }
    });
    const browse = (kind: 'directory' | 'file') => run(tr('选择游戏路径', 'Choose game path'), async () => {
      const picked = await pickGamePath(kind);
      if (picked) setDraftPath(picked, displayGamePath(picked));
    });
    const discover = run(tr('查找安装目录', 'Find installations'), async () => {
      setDirectoryError(undefined);
      const path = rootPath.trim();
      const result = await context.call('games.discover', { gameId: game.gameId, includeSteam: true,
        roots: path ? [{ rootPath: path, variantId: target.variantId }] : [] });
      setCandidates(result.items);
    });
    const register = run(tr('验证并关联游戏目录', 'Verify and link game folder'), async () => {
      if (unconfirmed.has(registrationKey)) return;
      setDirectoryError(undefined);
      setLinking(true);
      unconfirmed.add(registrationKey);
      try {
        const { installation } = await context.call('games.register', {
          gameId: game.gameId, variantId: target.variantId, rootPath: rootPath.trim(),
        }, crypto.randomUUID());
        if (context.signal.aborted) return;
        if (!installation || typeof installation !== 'object' || !('installationId' in installation)
          || typeof installation.installationId !== 'string' || !installation.installationId) {
          throw new UserFacingError(tr('后台没有返回目录关联结果。请刷新已关联目录，核对结果前不要再次提交。', 'No folder link result was returned. Refresh linked folders before submitting again.'), undefined, 'diagnostics');
        }
        unconfirmed.delete(registrationKey);
        saveTarget(context, game.gameId, { ...target, installationId: installation.installationId });
        setDraftPath(''); setCandidates(undefined);
        if (!await refresh(tr('后台已确认目录关联。', 'The background service confirmed the folder link.'))) return;
        context.notify(tr('游戏安装目录已关联并选中。', 'The game installation folder was linked and selected.'), tr('游戏安装目录已关联', 'Game installation folder linked'));
      } catch (cause) {
        if (context.signal.aborted) return;
        const error = presentUiError(cause, 'host', { operation: tr('验证并关联游戏目录', 'Verify and link game folder') });
        if (error.kind === 'game-directory') unconfirmed.delete(registrationKey);
        setDirectoryError(error);
      } finally { setLinking(false); }
    });
    const selectedInstall = installations.find(item => item.installationId === target.installationId);
    return h('section', { className: 'settings-group-card' },
      h('div', { className: 'settings-group-head' }, h('div', null,
        h('h3', { className: 'settings-group-title' }, tr('游戏安装目录', 'Game installation folder')),
        h('p', { className: 'settings-group-subtitle' }, game.variants.length
          ? tr('选择游戏版本后，可自动查找安装目录，也可手动选择安装目录、Paks 目录或游戏主 .pak 文件。', 'Select a game variant, then find installations or choose the installation folder, Paks folder, or main .pak file.')
          : tr('请先安装或启用此游戏的支持插件，再查找或关联游戏安装目录。', 'Install or enable the game support plugin before finding or linking folders.')))),
      row(tr('游戏版本', 'Game variant'), h('select', { className: 'game-settings-control', value: target.variantId, disabled: busy || !game.variants.length, 'aria-label': tr('游戏版本', 'Game variant'),
        onChange: (e: ChangeEvent<HTMLSelectElement>) => { choose({ variantId: e.target.value }); setCandidates(undefined); setDirectoryError(undefined); } },
      game.variants.length ? game.variants.map(v => option(v.variantId, v.displayName)) : option('', tr('无可用版本', 'No variants available')))),
      row(tr('已关联目录', 'Linked folders'), h('select', {
        className: 'game-settings-control',
        value: selectedInstall?.installationId ?? '',
        title: selectedInstall?.rootPath && displayGamePath(selectedInstall.rootPath),
        disabled: busy || !installations.length,
        'aria-label': tr('已关联目录', 'Linked folders'),
        onChange: (e: ChangeEvent<HTMLSelectElement>) => choose({ installationId: e.target.value }),
      },
      !selectedInstall ? option('', installations.length ? tr('请选择已关联目录', 'Choose a linked folder') : tr('尚未关联游戏安装目录', 'No linked folders')) : null,
      installations.map(i => option(i.installationId, displayGamePath(i.rootPath!))))),
      game.variants.length ? h('div', { className: 'settings-card-divider' },
        h(Antd.Space, { orientation: 'vertical', style: { width: '100%' } },
          h(Antd.Space.Compact, { style: { width: '100%' } },
            h(Antd.Input, { value: draft.text, disabled: busy, 'aria-label': tr('游戏安装目录', 'Game installation folder'), placeholder: tr('安装目录或游戏主 .pak 文件的绝对路径', 'Absolute path to the game folder or main .pak file'),
              onChange: (e: ChangeEvent<HTMLInputElement>) => setDraftPath(e.target.value) }),
            h(Antd.Button, { icon: h(Icons.FolderOpenOutlined), disabled: busy, onClick: browse('directory') },
              directoryError ? tr('重新选择目录', 'Choose another folder') : tr('浏览目录', 'Browse folder')),
            h(Antd.Button, { disabled: busy, onClick: browse('file') }, tr('选择主 PAK', 'Choose main PAK'))),
          directoryError ? h(UiErrorNotice, {
            error: directoryError, hideAction: directoryError.kind === 'game-directory', onClose: () => setDirectoryError(undefined),
          }) : null,
          unconfirmed.has(registrationKey) ? h(Antd.Button, { size: 'small', disabled: busy,
            // The inventory does not attest the registration's variant. Refresh for manual review, not automatic selection.
            onClick: run(readOperation, async () => { await refresh(); }),
          }, tr('刷新已关联目录', 'Refresh linked folders')) : null,
          candidates?.length ? row(tr('查找到的安装目录', 'Detected installations'), h('select', { className: 'game-settings-control', 'aria-label': tr('查找到的安装目录', 'Detected installations'), disabled: busy,
            value: candidates.findIndex(c => c.rootPath === rootPath && c.variantId === target.variantId),
            onChange: (e: ChangeEvent<HTMLSelectElement>) => { const candidate = candidates[Number(e.target.value)]; choose({ variantId: candidate.variantId }); setDraftPath(candidate.rootPath, displayGamePath(candidate.rootPath)); } },
          h('option', { value: -1, disabled: true }, tr('选择查找到的安装目录', 'Select a detected installation')),
          ...candidates.map((c, i) => option(String(i), `${displayGamePath(c.rootPath)} · ${game.variants.find(v => v.variantId === c.variantId)?.displayName ?? c.variantId}`))))
            : candidates ? h('p', { className: 'settings-group-subtitle', role: 'status' }, tr('未查找到安装目录，请浏览或手动填写游戏安装目录。', 'No installations found. Browse for the game folder or enter its path.')) : null,
          h(Antd.Space, { wrap: true }, h(Antd.Button, { disabled: busy, onClick: discover }, tr('查找安装目录', 'Find installations')),
            h(Antd.Button, { type: 'primary', className: 'glass-primary-action', disabled: busy || !rootPath.trim() || unconfirmed.has(registrationKey), onClick: register }, tr('验证并关联', 'Verify and link'))))) : null);
  }

  function DirectorySettings() {
    const [games, setGames] = React.useState(initialGames);
    const [inventoryError, setInventoryError] = React.useState(initialError);
    const [linking, setLinking] = React.useState(false);
    const unconfirmed = React.useRef(new Set<string>()).current;
    const [gameId, setGameId] = React.useState(() => fixedGameId ?? librarySession(context).gameId);
    const activeGameId = fixedGameId ?? gameId;
    const game = games.find(item => item.gameId === activeGameId) ?? (fixedGameId ? undefined : games[0]);
    const generation = React.useRef(0);
    const refresh = React.useCallback(async (impact?: string) => {
      const current = ++generation.current;
      try {
        const next = await loadAvailableGames(context);
        if (current === generation.current && !context.signal.aborted) { setGames(next); setInventoryError(undefined); }
        return next;
      } catch (cause) {
        if (current === generation.current && !context.signal.aborted) setInventoryError(presentUiError(cause, 'host', { operation: readOperation, impact }));
        return undefined;
      }
    }, []);
    React.useEffect(() => {
      const sub = context.onInventoryChanged(async () => { await refresh(); });
      return () => sub.dispose();
    }, [refresh]);
    const content = game ? h(React.Fragment, null,
      !fixedGameId ? h('section', { className: 'settings-group-card settings-row-list' }, row(tr('游戏', 'Game'), h('select', {
        className: 'game-settings-control', 'aria-label': tr('游戏', 'Game'), value: game.gameId, disabled: linking, onChange: (e: ChangeEvent<HTMLSelectElement>) => {
          const nextGameId = e.target.value;
          context.saveState('library', 1, { ...librarySession(context), gameId: nextGameId }); setGameId(nextGameId);
        },
      }, ...games.map(item => option(item.gameId, item.displayName))))) : null,
      h(DirectoryForm, { key: game.gameId, game, refresh, unconfirmed, setLinking }))
      : h('section', { className: 'settings-group-card' }, h('h3', { className: 'settings-group-title' }, tr('尚未安装游戏支持插件', 'No game support plugins installed')),
        h('p', { className: 'settings-section-desc' }, tr('安装并启用游戏支持插件后，即可查找或关联游戏安装目录。', 'Install and enable a game support plugin to find or link game installation folders.')));
    const notice = inventoryError ? h(UiErrorNotice, { error: inventoryError,
      actions: h(Antd.Button, { size: 'small', onClick: context.guard(async () => { await refresh(); }) }, tr('刷新已关联目录', 'Refresh linked folders')),
    }) : null;
    if (embedded) return h(React.Fragment, null, notice, !inventoryError || game ? content : null);
    return h('div', { className: 'settings-page-shell' },
      notice, !inventoryError || game ? content : null);
  }
  return mountReactView(root, h(DirectorySettings));
}
