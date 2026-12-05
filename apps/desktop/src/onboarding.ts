import type { GameInstallationCandidate, JobSnapshot } from '@mintcat/sdk-ts';
import { getSharedRuntime, getUiLanguage, getUiTheme, mountReactView, pickLocalPath, presentUiError, saveUiLanguage, setUiTheme, tr } from '@mintcat/sdk-ui';
import type { Disposable, UiContext } from '@mintcat/sdk-ui';
import type { ChangeEvent, FormEvent, ReactNode } from 'react';
import {
  createBackupController, formatBytes, formatDate, ImportPendingBar, ImportResultCard, isCompletedLegacyImport,
  isLegacyImportAction, legacyImportScope, parsePortableRestoreReport, portableRestoreScope,
} from '../../../modules/feature-backup/ui';
import { librarySession, loadAvailableGames, saveTarget, selectedTarget, type AvailableGame } from '../../../modules/library/ui';
import { BrandEmblem } from './chrome';
import { THEME_OPTIONS } from './settings-overview';
import './onboarding.css';

export interface DetectedLegacyDatabase {
  path: string;
  sizeBytes: number;
  modifiedAtMs?: number;
}

export type OnboardingStep = 'welcome' | 'import' | 'games';
export type OnboardingImportMode = 'legacy' | 'archive';
type StudioLocation = { step: OnboardingStep; importMode: OnboardingImportMode };

export interface OnboardingOptions {
  initialStep?: OnboardingStep;
  initialImportMode?: OnboardingImportMode;
  detectLegacyDatabase?: () => Promise<DetectedLegacyDatabase | null>;
  onComplete(): void;
  onDataChanged(): void;
}

const sessionKey = 'onboarding-studio';
const defaults: StudioLocation = { step: 'welcome', importMode: 'legacy' };

function configured(game: AvailableGame): AvailableGame['installations'] {
  return game.installations.filter(item => item.state === 'configured' && !!item.rootPath);
}

function displayError(error: unknown): string {
  const failure = presentUiError(error);
  return tr(`${failure.title}：${failure.description}`, `${failure.title}: ${failure.description}`);
}

function isFinished(snapshot?: JobSnapshot): boolean {
  return snapshot?.state === 'succeeded' || snapshot?.state === 'failed' || snapshot?.state === 'cancelled';
}

export function mountOnboarding(root: HTMLElement, backup: UiContext, library: UiContext, options: OnboardingOptions): Disposable {
  const { React, Antd, Icons } = getSharedRuntime();
  const h = React.createElement;
  const controller = createBackupController(backup, { skipCloud: true });
  const { model } = controller;
  const saved = backup.state(sessionKey, 1, defaults);
  const initial = { step: options.initialStep ?? saved.step, importMode: options.initialImportMode ?? saved.importMode };
  backup.saveState(sessionKey, 1, initial);

  const steps = [
    { id: 'welcome', name: tr('欢迎与方式', 'Welcome and setup options'), icon: Icons.CompassOutlined },
    { id: 'import', name: tr('导入旧数据', 'Import existing data'), icon: Icons.ImportOutlined },
    { id: 'games', name: tr('游戏目录', 'Game folders'), icon: Icons.FolderOpenOutlined },
  ] as const;
  const platform = document.documentElement.dataset.windowPlatform ?? navigator.platform;
  const legacyPathHint = /win/i.test(platform) ? '%APPDATA%\\com.mint.cat\\mintcat.sqlite'
    : /mac/i.test(platform) ? '~/Library/Application Support/com.mint.cat/mintcat.sqlite' : '~/.config/com.mint.cat/mintcat.sqlite';

  function primary(text: string, onClick: () => void, icon = Icons.ArrowRightOutlined) {
    return h(Antd.Button, { type: 'primary', className: 'glass-primary-action', onClick, icon: h(icon) }, text);
  }

  function heading(title: string, description: string) {
    return h('header', { className: 'mc-onboarding-heading' }, h('h2', { id: 'mc-onboarding-title' }, title), h('p', null, description));
  }

  function status(text: string, pending = false, error = false) {
    return h('div', { className: `mc-onboarding-status${error ? ' mc-onboarding-status--error' : ''}`, role: error ? 'alert' : 'status' },
      pending ? h(Antd.Spin, { size: 'small' }) : null, h('span', null, text));
  }

  function option(value: string, label: string) { return h('option', { value, key: value }, label); }

  function field(label: string, control: ReactNode) {
    return h('label', { className: 'mc-onboarding-field' }, h('span', null, label), control);
  }

  function Personalization() {
    const [theme, setTheme] = React.useState(getUiTheme);
    const language = getUiLanguage();
    React.useEffect(() => {
      const sync = () => setTheme(getUiTheme());
      window.addEventListener('mintcat-ui-theme', sync);
      return () => window.removeEventListener('mintcat-ui-theme', sync);
    }, []);
    return h('div', { className: 'mc-onboarding-personalization' },
      h('div', { className: 'mc-onboarding-pills', role: 'group', 'aria-label': tr('主题配色', 'Color theme') },
        h(Icons.SkinOutlined, { 'aria-hidden': true }),
        ...THEME_OPTIONS.map(item => h('button', {
          key: item.id, type: 'button', 'aria-pressed': theme === item.id, 'aria-label': item.name, title: item.name,
          onClick: () => {
            if (item.id === theme) return;
            if (document.startViewTransition && window.matchMedia('(prefers-reduced-motion: no-preference)').matches) {
              document.startViewTransition(() => setUiTheme(item.id));
            } else setUiTheme(item.id);
          },
        }, h('span', { className: 'mc-onboarding-swatch', style: { backgroundColor: item.accent, borderColor: item.windowBg } })))),
      h('div', { className: 'mc-onboarding-pills', role: 'group', 'aria-label': tr('界面语言', 'Display language') },
        h(Icons.GlobalOutlined, { 'aria-hidden': true }),
        ...([['zh-CN', '简体中文'], ['en-US', 'English']] as const).map(([id, label]) => h('button', {
          key: id, type: 'button', lang: id, 'aria-pressed': language === id,
          onClick: () => {
            if (id === language) return;
            saveUiLanguage(id);
            window.location.reload();
          },
        }, label))));
  }

  function Welcome({ detected, scanning, go }: { detected: DetectedLegacyDatabase | null; scanning: boolean; go(step: OnboardingStep, mode?: OnboardingImportMode): void }) {
    return h(React.Fragment, null,
      h('div', { className: 'mc-onboarding-hero' },
        h(BrandEmblem, { className: 'mc-onboarding-emblem', size: 42 }),
        heading(tr('欢迎使用 MintCat', 'Welcome to MintCat'), tr('迁移现有模组库或从头开始，关联游戏目录后即可管理模组和配置档案。', 'Bring across an existing mod library or start fresh, then link a game folder to manage mods and profiles.'))),
      h(Personalization),
      scanning ? status(tr('正在查找旧版数据库…', 'Looking for the legacy database…'), true) : null,
      detected ? h('section', { className: 'mc-onboarding-card mc-onboarding-detected' },
        h('span', { className: 'mc-onboarding-card-icon', 'aria-hidden': true }, h(Icons.DatabaseOutlined)),
        h('div', { className: 'mc-onboarding-card-copy' },
          h('strong', { className: 'mc-onboarding-recommendation' }, detected.path.split(/[/\\]/).at(-1) || tr('找到旧版 MintCat 数据库', 'Legacy MintCat database found')),
          h('p', { className: 'mc-onboarding-path', title: detected.path }, detected.path),
          h('p', { className: 'mc-onboarding-metadata' }, formatBytes(detected.sizeBytes),
            detected.modifiedAtMs === undefined ? null : ` · ${formatDate(detected.modifiedAtMs)}`),
          h('span', { className: 'mc-onboarding-label' }, h(Icons.LockOutlined), tr('只读快照 · 不改动原文件', 'Read-only snapshot · Original file stays unchanged'))),
        primary(tr('立即导入旧版数据', 'Import legacy data now'), () => {
          model.updateField('legacySource', detected.path);
          go('import', 'legacy');
        }, Icons.ImportOutlined)) : null,
      h('div', { className: 'mc-onboarding-choices' },
        h(Choice, { icon: h(Icons.DatabaseOutlined), title: tr('从旧版 MintCat 迁移', 'Migrate from legacy MintCat'), recommended: !!detected,
          description: tr('导入旧版 SQLite 数据库中的模组库。', 'Import the mod library from a legacy SQLite database.'), action: () => go('import', 'legacy') }),
        h(Choice, { icon: h(Icons.FolderOpenOutlined), title: tr('从便携备份恢复', 'Restore from portable backup'),
          description: tr('选择 .json 归档，恢复到空模组库。', 'Choose a .json archive to restore into an empty mod library.'), action: () => go('import', 'archive') }),
        h(Choice, { icon: h(Icons.RocketOutlined), title: tr('全新开始', 'Start fresh'), recommended: !detected && !scanning,
          description: tr('不导入数据，直接关联游戏目录。', 'Skip import and link a game folder.'), action: () => go('games') })));
  }

  function Choice({ icon, title, description, action, recommended }: { icon: ReactNode; title: string; description: string; action(): void; recommended?: boolean }) {
    return h('button', { type: 'button', className: 'mc-onboarding-card mc-onboarding-choice', onClick: action },
      h('span', { className: 'mc-onboarding-card-icon', 'aria-hidden': true }, icon),
      h('span', { className: 'mc-onboarding-card-copy' },
        h('strong', { className: 'mc-onboarding-recommendation' }, title,
          recommended ? h('span', { className: 'mc-onboarding-badge' }, tr('推荐', 'Recommended')) : null),
        h('span', null, description)),
      h(Icons.ArrowRightOutlined, { 'aria-hidden': true }));
  }

  function ImportStep({ mode, detected, go }: { mode: OnboardingImportMode; detected: DetectedLegacyDatabase | null; go(step: OnboardingStep, mode?: OnboardingImportMode): void }) {
    const legacy = mode === 'legacy';
    const method = legacy ? 'library.import-legacy' : 'backup.restore';
    const key = legacy ? 'legacySource' : 'source';
    const label = legacy ? tr('旧版 SQLite 路径', 'Legacy SQLite path') : tr('待恢复归档路径', 'Archive path to restore');
    const submitText = legacy ? tr('导入旧版数据', 'Import legacy data') : tr('恢复便携归档', 'Restore portable archive');
    const next = () => go('games');
    const jobs = model.tasks.jobs.flatMap(task => {
      const view = model.views.get(task.jobId);
      const snapshot = view?.snapshot;
      if (!snapshot) return [];
      if (snapshot.command !== method) {
        if (snapshot.command !== 'library.config-import') return [];
        const matchesMode = view.action ? isLegacyImportAction(view.action) === legacy
          : legacy ? isCompletedLegacyImport(snapshot) : !!parsePortableRestoreReport(snapshot);
        if (!matchesMode) return [];
      }
      return [{ task, view, snapshot }];
    });
    const unresolved = model.tasks.jobs.some(task => {
      const view = model.views.get(task.jobId);
      return !view?.snapshot && !view?.error;
    });
    const pending = model.tasks.pending.find(request => request.method === method);
    const ongoing = jobs.filter(job => !isFinished(job.snapshot));
    const latest = jobs.at(-1);
    const current = ongoing.length ? ongoing : latest ? [latest] : [];
    const hasResult = !model.statusError && current.some(({ snapshot }) => isCompletedLegacyImport(snapshot) || !!parsePortableRestoreReport(snapshot));
    const phase = hasResult ? 2 : ongoing.some(({ snapshot, view }) => view.action || snapshot.state === 'awaiting-approval' || snapshot.state === 'committing') ? 1 : 0;
    const browse = () => model.perform('browse-source', async () => {
      const path = await pickLocalPath({ kind: 'file', title: label, extensions: legacy ? ['sqlite', 'sqlite3', 'db'] : ['json'] });
      if (path) model.updateField(key, path);
    });
    const submit = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      model.perform('prepare-import', legacy ? model.importLegacy : model.restoreArchive);
    };
    return h(React.Fragment, null,
      heading(tr('导入旧数据', 'Import existing data'), tr('选择旧版数据库或便携归档，点击导入并在弹窗中确认即可完成迁移。', 'Select a legacy database or portable archive, then confirm in the dialog to migrate.')),
      h('ol', { className: 'mc-onboarding-pipeline', 'aria-label': tr('导入进度', 'Import progress') },
        ...[tr('选择文件', 'Choose file'), tr('弹框确认', 'Confirm'), tr('导入完成', 'Done')].map((text, index) => h('li', { key: text, 'aria-current': index === phase ? 'step' : undefined, 'data-done': index < phase || hasResult },
          h('span', { 'aria-hidden': true }, index < phase || hasResult ? h(Icons.CheckOutlined) : index + 1), text))),
      h('div', { className: 'mc-onboarding-mode', role: 'group', 'aria-label': tr('导入方式', 'Import method') },
        h(Antd.Button, { 'aria-pressed': legacy, onClick: () => go('import', 'legacy'), icon: h(Icons.DatabaseOutlined) }, tr('旧版数据库 (.sqlite)', 'Legacy database (.sqlite)')),
        h(Antd.Button, { 'aria-pressed': !legacy, onClick: () => go('import', 'archive'), icon: h(Icons.InboxOutlined) }, tr('便携归档 (.json)', 'Portable archive (.json)'))),
      model.statusLibraryNotEmpty ? h('section', { className: 'mc-onboarding-card mc-onboarding-refusal' },
        h('div', { role: 'alert' }, h('strong', null, tr('现有模组库已保留', 'Your existing library is safe')), h('p', null, model.status)),
        h('div', { className: 'mc-onboarding-actions' },
          h(Antd.Button, { onClick: next }, tr('前往关联游戏目录', 'Link a game folder')),
          h(Antd.Button, { onClick: options.onComplete }, tr('直接进入模组管理', 'Open Mod Library now'))))
        : model.statusError ? status(model.status, false, true) : null,
      unresolved ? status(tr('正在检查后台导入任务…', 'Checking background imports…'), true) : null,
      pending && !ongoing.length ? h('div', { className: 'mc-onboarding-card mc-onboarding-task' },
        h('strong', null, tr('上次提交尚未确认', 'The previous submission is not confirmed')),
        h('span', { className: 'mc-onboarding-path', title: pending.targetPath }, pending.targetPath),
        h(Antd.Button, { disabled: !!model.busy, onClick: () => model.perform('reattach-import', () => model.resolvePending(pending)) }, tr('重新连接导入任务', 'Reconnect import job'))) : null,
      !ongoing.length && !hasResult && !pending ? h('form', { className: 'mc-onboarding-card mc-onboarding-form', onSubmit: submit },
        h('p', null, legacy ? legacyImportScope : portableRestoreScope),
        h('div', { className: 'mc-onboarding-field' }, h('label', { htmlFor: 'mc-onboarding-import-path' }, label),
          h('div', { className: 'mc-onboarding-input-row' },
            h(Antd.Input, { id: 'mc-onboarding-import-path', 'aria-label': label, value: model.fields[key], disabled: !!model.busy,
              'aria-describedby': legacy ? 'mc-onboarding-legacy-hint' : undefined, placeholder: legacy ? '/…/mintcat.sqlite' : '/…/mintcat-backup.json',
              onChange: (event: ChangeEvent<HTMLInputElement>) => { model.clearStatus(); model.updateField(key, event.target.value); } }),
            h(Antd.Button, { icon: h(Icons.FolderOpenOutlined), disabled: !!model.busy, onClick: browse }, tr('浏览文件', 'Browse file')))),
        legacy ? h('p', { id: 'mc-onboarding-legacy-hint', className: 'mc-onboarding-hint' },
          tr('旧版默认路径：', 'Legacy default location: '), h('code', null, legacyPathHint)) : null,
        legacy && detected && model.fields.legacySource === detected.path ? h('span', { className: 'mc-onboarding-label' }, h(Icons.LockOutlined), tr('只读快照 · 不改动原文件', 'Read-only snapshot · Original file stays unchanged')) : null,
        h('div', { className: 'mc-onboarding-actions' },
          h(Antd.Button, { htmlType: 'submit', type: 'primary', className: 'glass-primary-action', disabled: unresolved || !!model.busy || !model.fields[key].trim(), loading: model.busy === 'prepare-import' }, submitText))) : null,
      ...current.map(({ task, view, snapshot }) => {
        if (view.action?.state === 'pending' && view.action.kind === 'backup-owner-import') return h(ImportPendingBar, { key: task.jobId, model, task, action: view.action });
        if (snapshot.state === 'succeeded') return h(ImportResultCard, { key: task.jobId, snapshot,
          footer: primary(tr('下一步：关联游戏目录', 'Next: link a game folder'), next) });
        const stopped = isFinished(snapshot) || snapshot.state === 'recovery-required';
        const text = snapshot.state === 'failed' ? tr('导入失败', 'Import failed') : snapshot.state === 'cancelled' ? tr('导入已取消', 'Import cancelled')
          : snapshot.state === 'recovery-required' ? tr('此任务需要恢复，请在备份与恢复中查看。', 'This job needs recovery. Open Backup & Restore for details.')
            : snapshot.state === 'awaiting-approval' ? tr('正在打开确认弹窗…', 'Opening confirmation dialog…')
              : snapshot.state === 'committing' ? tr('正在写入导入数据…', 'Writing imported data…')
                : tr('正在准备导入文件…', 'Preparing import file…');
        const error = view.error && view.error !== model.status ? view.error : '';
        return h('div', { key: task.jobId, className: 'mc-onboarding-task' },
          status(error || text, !stopped, !!error || stopped),
          isFinished(snapshot) ? h('div', { className: 'mc-onboarding-actions' }, h(Antd.Button, { onClick: () => {
            model.removeJob(task.jobId);
            model.clearStatus();
            root.querySelector<HTMLInputElement>('#mc-onboarding-import-path')?.focus();
          } }, tr('重新选择文件', 'Choose another file'))) : null);
      }),
      h('div', { className: 'mc-onboarding-actions mc-onboarding-step-footer' },
        h(Antd.Button, { onClick: () => go('welcome') }, tr('返回', 'Back')),
        !hasResult ? h(Antd.Button, { onClick: next }, tr('暂不导入，下一步', 'Skip import and continue')) : null));
  }

  function GameForm({ game, scanAttempt, onRegistered }: { game: AvailableGame; scanAttempt: number; onRegistered(): Promise<void> }) {
    const installations = configured(game);
    const target = selectedTarget(library, { ...game, installations });
    const ready = installations.find(item => item.installationId === target.installationId);
    const [candidateList, setCandidateList] = React.useState<GameInstallationCandidate[]>();
    const [discovering, setDiscovering] = React.useState(false);
    const [discoverError, setDiscoverError] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState('');
    const [path, setPath] = React.useState('');
    const [manualOpen, setManualOpen] = React.useState(false);
    const [variantId, setVariantId] = React.useState(target.variantId);
    const [candidateIndex, setCandidateIndex] = React.useState(0);
    const live = React.useRef(false);
    const locked = React.useRef(false);
    const gameId = game.gameId;
    const hasVariants = game.variants.length > 0;
    const active = () => live.current && !library.signal.aborted;
    const shouldScan = hasVariants && (!ready || !!scanAttempt);

    React.useEffect(() => {
      live.current = true;
      return () => { live.current = false; };
    }, []);
    React.useEffect(() => {
      if (!shouldScan) {
        setDiscovering(false);
        return;
      }
      let stale = false;
      const current = () => !stale && !library.signal.aborted;
      setDiscovering(true);
      setDiscoverError('');
      setCandidateList(undefined);
      setCandidateIndex(0);
      void library.call('games.discover', { gameId, includeSteam: true, roots: [] }).then(result => {
        if (current()) setCandidateList(result.items.filter(item => item.gameId === gameId));
      }).catch(cause => { if (current()) setDiscoverError(displayError(cause)); })
        .finally(() => { if (current()) setDiscovering(false); });
      return () => { stale = true; };
    }, [gameId, shouldScan, scanAttempt]);

    const perform = async (action: () => Promise<void>) => {
      if (locked.current || !active()) return;
      locked.current = true;
      setBusy(true); setError('');
      try { await action(); }
      catch (cause) { if (active()) setError(displayError(cause)); }
      finally { locked.current = false; if (active()) setBusy(false); }
    };
    const browse = () => { void perform(async () => {
      const picked = await pickLocalPath({ kind: 'directory', title: tr('选择游戏目录', 'Choose a game folder') });
      if (picked && active()) setPath(picked);
    }); };
    const register = (rootPath: string, selectedVariant: string) => { void perform(async () => {
      const { installation } = await library.call('games.register', { gameId, variantId: selectedVariant, rootPath }, crypto.randomUUID());
      if (library.signal.aborted) return;
      if (!installation || typeof installation !== 'object' || !('installationId' in installation) || typeof installation.installationId !== 'string') {
        throw new Error(tr('注册结果缺少目录标识。', 'Registration did not return an installation ID.'));
      }
      const session = librarySession(library);
      if (!session.gameId) library.saveState('library', 1, { ...session, gameId });
      const stored = library.state(`game-target/${gameId}`, 1, { variantId: '', installationId: '' });
      saveTarget(library, gameId, {
        installationId: installations.some(item => item.installationId === stored.installationId) ? stored.installationId : installation.installationId,
        variantId: game.variants.some(item => item.variantId === stored.variantId) ? stored.variantId : selectedVariant,
      });
      if (active()) setManualOpen(false);
      options.onDataChanged();
      await onRegistered();
    }); };

    const candidates = candidateList?.filter(item => game.variants.some(variant => variant.variantId === item.variantId)
      && !installations.some(installation => installation.rootPath === item.rootPath)) ?? [];
    const candidate = candidates[candidateIndex] ?? candidates[0];
    const chosenVariant = game.variants.some(item => item.variantId === variantId) ? variantId : target.variantId;
    const showManual = hasVariants && (manualOpen || !ready && !candidate && !discovering);
    const folderId = `mc-onboarding-game-folder-${gameId}`;
    return h('article', { className: 'mc-onboarding-card mc-onboarding-game' },
      h('h3', null, game.displayName),
      ready ? h('section', { className: 'mc-onboarding-card mc-onboarding-ready' },
        h('span', { className: 'mc-onboarding-card-icon', 'aria-hidden': true }, h(Icons.CheckCircleOutlined)),
        h('div', { className: 'mc-onboarding-card-copy' }, h('strong', { className: 'mc-onboarding-ready-label' }, tr('已就绪', 'Ready')),
          h('p', { className: 'mc-onboarding-path', title: ready.rootPath }, ready.rootPath)),
        hasVariants ? h(Antd.Button, { 'aria-expanded': showManual, onClick: () => setManualOpen(show => !show), disabled: busy },
          tr('添加或更换目录', 'Add or change folder')) : null) : null,
      error ? status(error, false, true) : null,
      !hasVariants ? status(tr('此游戏没有可用的支持插件，无法注册新目录。', 'This game has no enabled support plugin. A new folder cannot be registered.')) : null,
      discovering ? status(tr('正在查找 Steam 目录…', 'Looking for Steam folders…'), true) : null,
      discoverError ? status(tr(`未能查找 Steam 目录。\n${discoverError}`, `Steam discovery failed.\n${discoverError}`), false, true) : null,
      !discovering && candidateList && !candidate ? status(ready ? tr('未发现其他 Steam 目录。', 'No additional Steam folders found.')
        : tr('未发现 Steam 目录，请手动选择。', 'No Steam folders found. Choose a folder manually.')) : null,
      candidate && !discovering ? h('section', { className: 'mc-onboarding-card mc-onboarding-detected' },
        h('span', { className: 'mc-onboarding-card-icon', 'aria-hidden': true }, h(Icons.FolderOpenOutlined)),
        h('div', { className: 'mc-onboarding-card-copy' }, h('strong', null, tr('已发现 Steam 目录', 'Steam folder found')),
          candidates.length > 1 ? field(tr('发现的安装目录', 'Detected installation'), h('select', { value: String(candidateIndex), disabled: busy,
            onChange: (event: ChangeEvent<HTMLSelectElement>) => setCandidateIndex(Number(event.target.value)) },
          ...candidates.map((item, index) => option(String(index), `${item.rootPath} · ${game.variants.find(variant => variant.variantId === item.variantId)?.displayName ?? item.variantId}`))))
            : h(React.Fragment, null,
              h('p', { className: 'mc-onboarding-path', title: candidate.rootPath }, candidate.rootPath),
              h('span', { className: 'mc-onboarding-label' }, game.variants.find(variant => variant.variantId === candidate.variantId)?.displayName ?? candidate.variantId))),
        h('div', { className: 'mc-onboarding-actions' },
          h(Antd.Button, { type: 'primary', className: 'glass-primary-action', disabled: busy,
            onClick: () => register(candidate.rootPath, candidate.variantId) }, candidates.length === 1
            ? tr('一键确认并注册', 'Confirm and register') : tr('注册所选目录', 'Register selected folder')),
          !ready ? h(Antd.Button, { disabled: busy, 'aria-expanded': showManual, onClick: () => { setManualOpen(true); browse(); } },
            tr('浏览其他目录', 'Browse other folders')) : null)) : null,
      showManual ? h('form', { className: 'mc-onboarding-card mc-onboarding-form', onSubmit: (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault(); if (path.trim() && chosenVariant) register(path.trim(), chosenVariant);
      } },
      h('strong', null, tr('手动指定游戏目录', 'Choose a game folder manually')),
      game.variants.length > 1 ? field(tr('游戏版本', 'Game variant'), h('select', { value: chosenVariant, disabled: busy,
        onChange: (event: ChangeEvent<HTMLSelectElement>) => setVariantId(event.target.value) }, ...game.variants.map(variant => option(variant.variantId, variant.displayName)))) : null,
      h('div', { className: 'mc-onboarding-field' }, h('label', { htmlFor: folderId }, tr('安装目录', 'Installation folder')),
        h('div', { className: 'mc-onboarding-input-row' }, h(Antd.Input, { id: folderId, value: path, disabled: busy,
          placeholder: tr('游戏安装目录的绝对路径', 'Absolute path to the game folder'), onChange: (event: ChangeEvent<HTMLInputElement>) => setPath(event.target.value) }),
        h(Antd.Button, { disabled: busy, onClick: browse, icon: h(Icons.FolderOpenOutlined) }, tr('浏览目录', 'Browse folder')))),
      h('div', { className: 'mc-onboarding-actions' }, h(Antd.Button, { htmlType: 'submit', disabled: busy || !chosenVariant || !path.trim() }, tr('验证并注册', 'Verify and register')))) : null);
  }

  function QuickStartTips() {
    const tips = [
      [Icons.PlusCircleOutlined, tr('添加模组', 'Add mods'), tr('浏览在线模组、导入本地文件，或把 .pak / .zip 文件拖入模组管理。', 'Browse online mods, import a local file, or drag .pak / .zip files into the Mod Library.')],
      [Icons.SafetyCertificateOutlined, tr('安全应用', 'Apply safely'), tr('勾选所需模组，再点击「应用到游戏」写入游戏目录。', 'Select your mods, then choose Apply to Game to write them into the game folder.')],
      [Icons.FilterOutlined, tr('多个配置档案', 'Multiple profiles'), tr('创建配置档案切换模组组合；按 ⌘K / Ctrl+K 快捷筛选。', 'Switch between mod sets with profiles; press ⌘K / Ctrl+K to filter.')],
    ] as const;
    return h('section', { className: 'mc-onboarding-tips', 'aria-label': tr('快速入门提示', 'Quick-start tips') },
      ...tips.map(([Icon, title, description]) => h('div', { className: 'mc-onboarding-card', key: title },
        h(Icon, { 'aria-hidden': true }), h('strong', null, title), h('p', null, description))));
  }

  function GamesStep({ go, games, error, refresh }: {
    go(step: OnboardingStep): void; games?: AvailableGame[]; error: string; refresh(): Promise<void>;
  }) {
    const [scanAttempt, setScanAttempt] = React.useState(0);
    const ready = games?.some(game => configured(game).length);
    return h(React.Fragment, null,
      heading(tr('关联游戏目录', 'Link a game folder'), tr('选择安装位置，MintCat 会先验证目录再注册。之后也可在设置中添加目录。', 'Choose an installation. MintCat verifies it before registration. You can add folders later in Settings.')),
      error ? status(error, false, true) : !games ? status(tr('正在加载游戏…', 'Loading games…'), true) : null,
      games && !games.length ? status(tr('尚未安装游戏支持插件。可以先完成引导，稍后再设置。', 'No game support plugins are installed. You can finish setup and add them later.')) : null,
      games?.some(game => game.variants.length) ? h('div', { className: 'mc-onboarding-actions' },
        h(Antd.Button, { icon: h(Icons.ReloadOutlined), onClick: () => setScanAttempt(attempt => attempt + 1) }, tr('重新扫描 Steam', 'Rescan Steam'))) : null,
      ...games?.map(game => h(GameForm, { key: game.gameId, game, scanAttempt, onRegistered: refresh })) ?? [],
      h(QuickStartTips),
      h('div', { className: 'mc-onboarding-actions mc-onboarding-step-footer' },
        h(Antd.Button, { onClick: () => go('import') }, tr('上一步', 'Back')),
        primary(ready ? tr('完成引导，进入模组管理', 'Finish setup and open Mod Library')
          : tr('稍后配置，进入模组管理', 'Set up later and open Mod Library'), options.onComplete, Icons.CheckOutlined)));
  }

  function Studio() {
    const [location, setLocation] = React.useState(initial);
    const [detected, setDetected] = React.useState<DetectedLegacyDatabase | null>(null);
    const [scanning, setScanning] = React.useState(!!options.detectLegacyDatabase);
    const revision = React.useSyncExternalStore(model.subscribe, model.getRevision, model.getRevision);
    const [welcomeDone, setWelcomeDone] = React.useState(initial.step !== 'welcome');
    const reported = React.useRef(new Set<string>());
    const stage = React.useRef<HTMLElement>(null);
    const focused = React.useRef(false);
    const [games, setGames] = React.useState<AvailableGame[]>();
    const [gamesError, setGamesError] = React.useState('');
    const generation = React.useRef(0);
    const refreshGames = React.useCallback(async () => {
      const current = ++generation.current;
      const active = () => !library.signal.aborted && generation.current === current;
      try {
        const next = await loadAvailableGames(library);
        if (active()) { setGames(next); setGamesError(''); }
      } catch (cause) { if (active()) setGamesError(displayError(cause)); }
    }, []);
    React.useEffect(() => {
      void refreshGames();
      const sub = library.onInventoryChanged(refreshGames);
      return () => { ++generation.current; sub.dispose(); };
    }, [refreshGames]);
    React.useEffect(() => {
      if (!options.detectLegacyDatabase) return;
      let stale = false;
      void options.detectLegacyDatabase().then(result => {
        if (stale || backup.signal.aborted) return;
        if (result && !model.fields.legacySource) model.updateField('legacySource', result.path);
        setDetected(result);
      }).catch(() => { /* Discovery is optional; manual selection remains available. */ })
        .finally(() => { if (!stale && !backup.signal.aborted) setScanning(false); });
      return () => { stale = true; };
    }, []);
    React.useEffect(() => {
      for (const [jobId, { snapshot }] of model.views) {
        if (!reported.current.has(jobId) && (isCompletedLegacyImport(snapshot) || parsePortableRestoreReport(snapshot))) {
          reported.current.add(jobId);
          options.onDataChanged();
          void refreshGames();
        }
      }
    }, [revision, refreshGames]);
    React.useEffect(() => {
      if (focused.current) {
        root.scrollIntoView({ block: 'start' });
        stage.current?.focus({ preventScroll: true });
      }
      focused.current = true;
    }, [location.step]);
    const go = (step: OnboardingStep, importMode = location.importMode) => {
      const next = { step, importMode };
      if (step === location.step && importMode === location.importMode) return;
      if (location.step === 'welcome') setWelcomeDone(true);
      if (importMode !== location.importMode) model.clearStatus();
      backup.saveState(sessionKey, 1, next);
      setLocation(next);
    };
    let importComplete = false;
    for (const { snapshot } of model.views.values()) {
      if (isCompletedLegacyImport(snapshot) || parsePortableRestoreReport(snapshot)) {
        importComplete = true;
        break;
      }
    }
    const gamesReady = games?.filter(game => configured(game).length).length ?? 0;
    return h('div', { className: 'mc-onboarding' },
      h('nav', { className: 'mc-onboarding-rail', 'aria-label': tr('引导步骤', 'Setup steps') },
        h('ol', null, ...steps.map((step, index) => {
          const done = step.id === 'welcome' ? welcomeDone : step.id === 'import' ? importComplete : gamesReady > 0;
          return h('li', { key: step.id }, h('button', {
            type: 'button', className: 'mc-onboarding-step', 'aria-current': location.step === step.id ? 'step' : undefined,
            onClick: () => go(step.id),
          }, h('span', { className: 'mc-onboarding-step-number', 'aria-hidden': true }, index + 1),
          h(step.icon, { 'aria-hidden': true }), h('span', { className: 'mc-onboarding-step-name' }, step.name),
          step.id === 'games' && games?.length ? h('span', { className: 'mc-onboarding-badge' },
            tr(`${gamesReady}/${games.length} 已就绪`, `${gamesReady}/${games.length} ready`)) : null,
          done ? h('span', { className: 'mc-onboarding-step-check', 'aria-hidden': true }, h(Icons.CheckOutlined)) : null));
        }))),
      h('section', { className: 'mc-onboarding-stage', 'data-step': location.step, 'aria-labelledby': 'mc-onboarding-title', ref: stage, tabIndex: -1 },
        location.step === 'welcome' ? h(Welcome, { detected, scanning, go }) : location.step === 'import'
          ? h(ImportStep, { mode: location.importMode, detected, go }) : h(GamesStep, { go, games, error: gamesError, refresh: refreshGames })));
  }

  const mounted = mountReactView(root, h(Studio));
  controller.start();
  return { dispose() { controller.dispose(); mounted.dispose(); } };
}
