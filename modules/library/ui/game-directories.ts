import type { GameInstallationCandidate } from '@mintcat/sdk-ts';
import type { Disposable, UiContext, UiErrorPresentation } from '@mintcat/sdk-ui';
import { getSharedRuntime, mountReactView, pickLocalPath, presentUiError, tr } from '@mintcat/sdk-ui';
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

export async function mountGameDirectories(
  root: HTMLElement,
  context: UiContext,
  options: GameDirectoriesOptions = {},
): Promise<Disposable> {
  const { gameId: fixedGameId, embedded = false } = options;
  const initialGames = await loadAvailableGames(context);
  const { React, Antd, Icons } = getSharedRuntime();
  const h = React.createElement;
  const row = (title: string, control: ReactNode) => h('label', { className: 'game-settings-field' },
    h('span', { className: 'game-settings-field-title' }, title), control);
  const option = (value: string, label: string) => h('option', { value, key: value }, label);

  function DirectoryForm({ game, refresh }: { game: AvailableGame; refresh(): Promise<void> }) {
    const [draft, setDraft] = React.useState({ path: '', text: '' });
    const rootPath = draft.path;
    const [candidates, setCandidates] = React.useState<GameInstallationCandidate[]>();
    const [directoryError, setDirectoryError] = React.useState<UiErrorPresentation>();
    const [busy, setBusy] = React.useState(false);
    const [, redraw] = React.useReducer(value => value + 1, 0);
    const { installations } = game;
    const target = selectedTarget(context, game);
    const setDraftPath = (path: string, text = path): void => {
      setDirectoryError(undefined);
      setDraft({ path, text });
    };
    const choose = (patch: Partial<typeof target>): void => {
      saveTarget(context, game.gameId, { ...target, ...patch }); redraw();
    };
    const run = (action: () => Promise<void>) => context.guard(async () => {
      setBusy(true);
      try { await action(); } finally { setBusy(false); }
    });
    const discover = run(async () => {
      const path = rootPath.trim();
      const result = await context.call('games.discover', { gameId: game.gameId, includeSteam: true,
        roots: path ? [{ rootPath: path, variantId: target.variantId }] : [] });
      setCandidates(result.items);
    });
    const register = run(async () => {
      setDirectoryError(undefined);
      const result = await context.call('games.register', {
        gameId: game.gameId, variantId: target.variantId, rootPath: rootPath.trim(),
      }, crypto.randomUUID()).catch((cause: unknown) => {
        const error = presentUiError(cause);
        if (error.kind !== 'game-directory') throw cause;
        if (!context.signal.aborted) setDirectoryError(error);
        return undefined;
      });
      if (!result) return;
      const { installation } = result;
      if (context.signal.aborted) return;
      if (!installation || typeof installation !== 'object' || !('installationId' in installation) || typeof installation.installationId !== 'string') {
        throw new Error(tr('目录关联结果不完整，请重新打开游戏设置后重试。', 'Folder linking did not return an installation ID. Reopen Game settings and try again.'));
      }
      saveTarget(context, game.gameId, { ...target, installationId: installation.installationId });
      await refresh(); setDraftPath(''); setCandidates(undefined); context.notify(tr('游戏安装目录已关联并选中。', 'The game installation folder was linked and selected.'), tr('游戏安装目录已关联', 'Game installation folder linked'));
    });
    const selectedInstall = installations.find(item => item.installationId === target.installationId);
    return h('section', { className: 'settings-group-card' },
      h('div', { className: 'settings-group-head' }, h('div', null,
        h('h3', { className: 'settings-group-title' }, tr('游戏安装目录', 'Game installation folder')),
        h('p', { className: 'settings-group-subtitle' }, game.variants.length
          ? tr('选择模组管理使用的游戏版本和安装目录，可自动查找或手动指定本地目录。', 'Choose the game variant and installation folder for mod management, or find and link a local folder.')
          : tr('请先安装或启用此游戏的支持插件，再查找或关联游戏安装目录。', 'Install or enable the game support plugin before finding or linking folders.')))),
      row(tr('游戏版本', 'Game variant'), h('select', { className: 'game-settings-control', value: target.variantId, disabled: busy || !game.variants.length, 'aria-label': tr('游戏版本', 'Game variant'),
        onChange: (e: ChangeEvent<HTMLSelectElement>) => { choose({ variantId: e.target.value }); setCandidates(undefined); setDirectoryError(undefined); } },
      game.variants.length ? game.variants.map(v => option(v.variantId, v.displayName)) : option('', tr('无可用版本', 'No variants available')))),
      row(tr('已关联目录', 'Linked folders'), h('select', {
        className: 'game-settings-control',
        value: target.installationId,
        title: selectedInstall && displayGamePath(selectedInstall.rootPath ?? selectedInstall.installationId),
        disabled: busy || !installations.length,
        'aria-label': tr('已关联目录', 'Linked folders'),
        onChange: (e: ChangeEvent<HTMLSelectElement>) => choose({ installationId: e.target.value }),
      },
      installations.length ? installations.map(i => option(i.installationId, displayGamePath(i.rootPath ?? i.installationId))) : option('', tr('尚未关联游戏安装目录', 'No linked folders')))),
      game.variants.length ? h('div', { className: 'settings-card-divider' },
        h(Antd.Space, { orientation: 'vertical', style: { width: '100%' } },
          h(Antd.Space.Compact, { style: { width: '100%' } },
            h(Antd.Input, { value: draft.text, disabled: busy, 'aria-label': tr('游戏安装目录', 'Game installation folder'), placeholder: tr('输入游戏安装目录的绝对路径', 'Absolute path to the game installation folder'),
              onChange: (e: ChangeEvent<HTMLInputElement>) => setDraftPath(e.target.value) }),
            h(Antd.Button, { icon: h(Icons.FolderOpenOutlined), disabled: busy, onClick: run(async () => {
              const picked = await pickLocalPath({ kind: 'directory', title: tr('选择游戏安装目录', 'Select a game installation folder') });
              if (picked) setDraftPath(picked, displayGamePath(picked));
            }) }, directoryError ? tr('重新选择目录', 'Choose another folder') : tr('浏览目录', 'Browse'))),
          directoryError ? h(Antd.Alert, { type: 'error', showIcon: true, title: directoryError.title, description: directoryError.description }) : null,
          candidates?.length ? row(tr('查找到的安装目录', 'Detected installations'), h('select', { className: 'game-settings-control', 'aria-label': tr('查找到的安装目录', 'Detected installations'), disabled: busy,
            value: candidates.findIndex(c => c.rootPath === rootPath && c.variantId === target.variantId),
            onChange: (e: ChangeEvent<HTMLSelectElement>) => { const candidate = candidates[Number(e.target.value)]; choose({ variantId: candidate.variantId }); setDraftPath(candidate.rootPath, displayGamePath(candidate.rootPath)); } },
          h('option', { value: -1, disabled: true }, tr('选择查找到的安装目录', 'Select a detected installation')),
          ...candidates.map((c, i) => option(String(i), `${displayGamePath(c.rootPath)} · ${game.variants.find(v => v.variantId === c.variantId)?.displayName ?? c.variantId}`))))
            : candidates ? h('p', { className: 'settings-group-subtitle', role: 'status' }, tr('未查找到安装目录，请浏览或手动填写游戏安装目录。', 'No installations found. Browse for the game folder or enter its path.')) : null,
          h(Antd.Space, { wrap: true }, h(Antd.Button, { disabled: busy, onClick: discover }, tr('查找安装目录', 'Find installations')),
            h(Antd.Button, { type: 'primary', className: 'glass-primary-action', disabled: busy || !rootPath.trim(), onClick: register }, tr('验证并关联', 'Verify and link'))))) : null);
  }

  function DirectorySettings() {
    const [games, setGames] = React.useState(initialGames);
    const [gameId, setGameId] = React.useState(() => fixedGameId ?? librarySession(context).gameId);
    const activeGameId = fixedGameId ?? gameId;
    const game = games.find(item => item.gameId === activeGameId) ?? (fixedGameId ? undefined : games[0]);
    const generation = React.useRef(0);
    const refresh = React.useCallback(async () => {
      const current = ++generation.current;
      const next = await loadAvailableGames(context);
      if (current === generation.current) setGames(next);
    }, []);
    React.useEffect(() => {
      const sub = context.onInventoryChanged(refresh);
      return () => sub.dispose();
    }, [refresh]);
    const content = game ? h(React.Fragment, null,
      !fixedGameId ? h('section', { className: 'settings-group-card settings-row-list' }, row(tr('游戏', 'Game'), h('select', {
        className: 'game-settings-control', 'aria-label': tr('游戏', 'Game'), value: game.gameId, onChange: (e: ChangeEvent<HTMLSelectElement>) => {
          const nextGameId = e.target.value;
          context.saveState('library', 1, { ...librarySession(context), gameId: nextGameId }); setGameId(nextGameId);
        },
      }, ...games.map(item => option(item.gameId, item.displayName))))) : null,
      h(DirectoryForm, { key: game.gameId, game, refresh }))
      : h('section', { className: 'settings-group-card' }, h('h3', { className: 'settings-group-title' }, tr('尚未安装游戏支持插件', 'No game support plugins installed')),
        h('p', { className: 'settings-section-desc' }, tr('安装并启用游戏支持插件后，即可查找或关联游戏安装目录。', 'Install and enable a game support plugin to find or link game installation folders.')));
    if (embedded) return content;
    return h('div', { className: 'settings-page-shell' },
      h('div', { className: 'settings-section-header' }, h('h2', { className: 'settings-section-title' }, tr('游戏设置', 'Game settings'))),
      content);
  }
  return mountReactView(root, h(DirectorySettings));
}
