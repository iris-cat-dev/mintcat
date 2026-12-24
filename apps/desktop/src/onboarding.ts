import type { GameInstallationCandidate, JobSnapshot } from '@mintcat/sdk-ts';
import {
  createDiagnosticExportControl, getSharedRuntime, getUiLanguage, getUiTheme, mountReactView, navigateUi, pickLocalPath,
  presentUiError, saveUiLanguage, setUiTheme, tr, UiErrorNotice, UserFacingError,
} from '@mintcat/sdk-ui';
import type { Disposable, UiContext, UiErrorPresentation } from '@mintcat/sdk-ui';
import type { ChangeEvent, FormEvent, ReactNode } from 'react';
import {
  createBackupController, formatBytes, formatDate, ImportPendingBar, ImportResultCard, isCompletedLegacyImport,
  parsePortableRestoreReport,
} from '../../../modules/feature-backup/ui';
import { displayGamePath, librarySession, loadAvailableGames, pickGamePath, saveTarget, selectedTarget, type AvailableGame } from '../../../modules/library/ui';
import { BrandEmblem } from './chrome';
import { THEME_OPTIONS } from './settings-overview';
import './onboarding.css';

export interface LegacyDataDirectory {
  id: string;
  version: string;
  format: 'legacy-sqlite' | 'legacy-json' | 'vnext-dir';
  directoryPath: string;
  importPath?: string;
  sizeBytes?: number;
  modifiedAtMs?: number;
}

export type OnboardingStep = 'welcome' | 'import' | 'games';
export type OnboardingImportMode = 'legacy' | 'archive';
type StudioLocation = { step: OnboardingStep; importMode: OnboardingImportMode };

export interface OnboardingOptions {
  initialStep?: OnboardingStep;
  initialImportMode?: OnboardingImportMode;
  detectLegacyDirectories?: () => Promise<LegacyDataDirectory[]>;
  openLegacyDirectory?: (directoryPath: string) => Promise<void>;
  onComplete(): void;
  onDataChanged(): void;
}

const sessionKey = 'onboarding-studio';
const defaults: StudioLocation = { step: 'welcome', importMode: 'legacy' };

function configured(game: AvailableGame): AvailableGame['installations'] {
  return game.installations.filter(item => item.state === 'configured' && !!item.rootPath);
}

function isFinished(snapshot?: JobSnapshot): boolean {
  return snapshot?.state === 'succeeded' || snapshot?.state === 'failed' || snapshot?.state === 'cancelled';
}

function localizeGameVariantName(variantId: string, displayName?: string): string {
  const raw = (displayName ?? variantId).trim();
  const normalized = `${variantId} ${raw}`.toLowerCase();
  if (normalized.includes('playtest')) return tr('Steam 测试版', 'Steam playtest');
  if (normalized.includes('steam') && (normalized.includes('release') || variantId.toLowerCase() === 'steam')) {
    return tr('Steam 正式版', 'Steam release');
  }
  return raw || variantId;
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
    { id: 'welcome', name: tr('欢迎', 'Welcome'), icon: Icons.CompassOutlined },
    { id: 'import', name: tr('导入数据', 'Import data'), icon: Icons.ImportOutlined },
    { id: 'games', name: tr('游戏目录', 'Game folders'), icon: Icons.FolderOpenOutlined },
  ] as const;

  function primary(text: string, onClick: () => void, icon = Icons.ArrowRightOutlined) {
    return h(Antd.Button, { type: 'primary', className: 'glass-primary-action', onClick, icon: h(icon) }, text);
  }

  function heading(title: string, description: string) {
    return h('header', { className: 'mc-onboarding-heading' }, h('h2', { id: 'mc-onboarding-title' }, title), h('p', null, description));
  }

  function status(text: string, pending = false) {
    return h('div', { className: 'mc-onboarding-status', role: 'status' },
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
      h('div', { className: 'mc-onboarding-pills', role: 'group', 'aria-label': tr('界面语言', 'Interface language') },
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

  function Welcome({ directories, scanning, go }: { directories: LegacyDataDirectory[]; scanning: boolean; go(step: OnboardingStep, mode?: OnboardingImportMode): void }) {
    const importable = directories.find(item => item.format === 'legacy-sqlite' && item.importPath);
    const hasHistory = directories.length > 0;
    return h(React.Fragment, null,
      h('div', { className: 'mc-onboarding-body mc-onboarding-body--welcome' },
        h('div', { className: 'mc-onboarding-hero mc-onboarding-hero--welcome' },
          h(BrandEmblem, { className: 'mc-onboarding-emblem', size: 38 }),
          heading(tr('欢迎使用 MintCat', 'Welcome to MintCat'), tr('第一次使用？直接关联游戏。有旧版数据或备份？先导入。', 'New here? Link a game. Have an older library or backup? Import it first.'))),
        scanning ? status(tr('正在扫描本机旧版数据目录…', 'Scanning legacy data folders…'), true) : null,
        h('div', { className: 'mc-onboarding-choices' },
          h('button', {
            type: 'button',
            className: `mc-onboarding-card mc-onboarding-choice${hasHistory ? ' mc-onboarding-choice--featured' : ''}`,
            onClick: () => {
              if (importable?.importPath) model.updateField('legacySource', importable.importPath);
              go('import', 'legacy');
            },
          },
          h('div', { className: 'mc-onboarding-choice-top' },
            h('span', { className: 'mc-onboarding-card-icon mc-onboarding-card-icon--lg', 'aria-hidden': true }, h(Icons.ImportOutlined)),
            hasHistory ? h('span', { className: 'mc-onboarding-badge' }, tr('已发现旧版数据', 'Legacy data found')) : null),
          h('div', { className: 'mc-onboarding-card-copy' },
            h('strong', null, tr('导入数据', 'Import data')),
            h('span', null, tr('支持旧版 MintCat 数据库（.sqlite）或便携备份（.json），只读不改动原文件。', 'Supports legacy MintCat databases (.sqlite) and portable backups (.json) in read-only mode.'))),
          h('span', { className: 'mc-onboarding-choice-cta' }, tr('前往导入', 'Continue to import'), h(Icons.ArrowRightOutlined, { 'aria-hidden': true }))),
          h('button', {
            type: 'button',
            className: `mc-onboarding-card mc-onboarding-choice${!hasHistory && !scanning ? ' mc-onboarding-choice--featured' : ''}`,
            onClick: () => go('games'),
          },
          h('div', { className: 'mc-onboarding-choice-top' },
            h('span', { className: 'mc-onboarding-card-icon mc-onboarding-card-icon--lg', 'aria-hidden': true }, h(Icons.RocketOutlined)),
            !hasHistory && !scanning ? h('span', { className: 'mc-onboarding-badge' }, tr('推荐', 'Recommended')) : null),
          h('div', { className: 'mc-onboarding-card-copy' },
            h('strong', null, tr('全新开始', 'Start fresh')),
            h('span', null, tr('不导入旧数据，直接关联游戏安装目录并开始管理模组。', 'Skip import, link your game folders, and start managing mods.'))),
          h('span', { className: 'mc-onboarding-choice-cta' }, tr('直接配置', 'Start fresh'), h(Icons.ArrowRightOutlined, { 'aria-hidden': true }))))),
      h('div', { className: 'mc-onboarding-step-footer mc-onboarding-welcome-footer' },
        h(Personalization)));
  }

  function ImportStep({ directories, scanning, scanError, go }: {
    mode: OnboardingImportMode; directories: LegacyDataDirectory[]; scanning: boolean; scanError?: UiErrorPresentation;
    go(step: OnboardingStep, mode?: OnboardingImportMode): void;
  }) {
    const next = () => go('games');
    const importCommands: Record<string, true> = { 'library.import-legacy': true, 'backup.restore': true, 'library.config-import': true };
    const jobs = model.tasks.jobs.flatMap(task => {
      if (task.gone) return [];
      const view = model.views.get(task.jobId);
      const snapshot = view?.snapshot;
      if (!snapshot || !importCommands[snapshot.command]) return [];
      return [{ task, view, snapshot }];
    });
    const unresolved = model.tasks.jobs.some(task => {
      if (task.gone) return false;
      const view = model.views.get(task.jobId);
      return !view?.snapshot;
    });
    const unavailable = model.tasks.jobs.find(task => !task.gone && model.views.get(task.jobId)?.unavailable);
    const unavailableFailure = unavailable && model.views.get(unavailable.jobId)?.failure;
    const pending = model.tasks.pending.find(request => importCommands[request.method]);
    const ongoing = jobs.filter(job => !isFinished(job.snapshot));
    const latest = jobs.at(-1);
    const current = ongoing.length ? ongoing : latest ? [latest] : [];
    const importBlocked = unresolved || !!model.busy || !!pending || ongoing.length > 0;
    const hasResult = !model.statusFailure && !pending && current.some(({ snapshot }) => isCompletedLegacyImport(snapshot) || !!parsePortableRestoreReport(snapshot));
    const legacyOperation = tr('导入旧版数据', 'Import legacy data');

    const startLegacyImport = (sourcePath: string) => {
      model.clearStatus();
      model.updateField('legacySource', sourcePath);
      model.perform('prepare-import', model.importLegacy, legacyOperation);
    };
    const browseAndImportLegacy = () => model.perform('browse-legacy', async () => {
      const picked = await pickLocalPath({
        kind: 'file',
        title: tr('选择旧版 MintCat 存档（.sqlite / .zip / .json）', 'Select a legacy MintCat archive (.sqlite / .zip / .json)'),
        extensions: ['sqlite', 'sqlite3', 'db', 'zip', 'json'],
      });
      if (!picked) return;
      model.clearStatus();
      model.updateField('legacySource', picked);
      await model.importLegacy();
    }, legacyOperation);
    const browseAndImportLegacyDir = () => model.perform('browse-legacy-dir', async () => {
      const picked = await pickLocalPath({
        kind: 'directory',
        title: tr('选择旧版 MintCat 配置目录（0.2 / 0.3 / 0.4）', 'Select a legacy MintCat configuration folder (0.2 / 0.3 / 0.4)'),
      });
      if (!picked) return;
      model.clearStatus();
      model.updateField('legacySource', picked);
      await model.importLegacy();
    }, legacyOperation);
    const browseAndRestoreArchive = () => model.perform('browse-archive', async () => {
      const picked = await pickLocalPath({ kind: 'file', title: tr('选择便携备份归档（.json）', 'Select portable backup archive (.json)'), extensions: ['json'] });
      if (!picked) return;
      model.clearStatus();
      model.updateField('source', picked);
      await model.restoreArchive();
    }, tr('恢复便携备份', 'Restore portable backup'));

    return h(React.Fragment, null,
      h('div', { className: 'mc-onboarding-body' },
        heading(tr('导入数据', 'Import data'), tr('可直接从本机旧版数据目录一键导入，或选择旧版存档（.sqlite / .zip / 配置目录）与便携备份文件。', 'Import directly from a detected legacy data folder, or choose a legacy archive (.sqlite / .zip / folder) or portable backup file.')),
        scanning ? status(tr('正在扫描旧版数据目录…', 'Scanning legacy data folders…'), true) : null,
        scanError && !hasResult ? h(UiErrorNotice, { error: scanError }) : null,
        model.statusFailure ? h(UiErrorNotice, {
          error: model.statusFailure, hideAction: model.statusLibraryNotEmpty,
          onClose: model.statusLibraryNotEmpty ? undefined : model.clearStatus,
          actions: model.statusLibraryNotEmpty ? h('div', { className: 'mc-onboarding-actions' },
            h(Antd.Button, { onClick: next }, tr('前往关联游戏目录', 'Link a game folder')),
            h(Antd.Button, { onClick: options.onComplete }, tr('直接进入模组管理', 'Open Mod Library now'))) : null,
        }) : null,
        unavailableFailure ? h(UiErrorNotice, {
          error: unavailableFailure,
          actions: h(Antd.Button, { disabled: !!model.busy, onClick: () => model.perform('refresh-import', model.poll, tr('查询导入任务', 'Check import tasks')) },
            tr('刷新状态', 'Refresh status')),
        }) : unresolved ? status(tr('正在检查后台导入任务…', 'Checking background imports…'), true) : null,
        pending && !ongoing.length ? model.submitting === pending
          ? status(tr('正在提交导入任务…', 'Submitting import task…'), true)
          : h(UiErrorNotice, {
            error: model.pendingFailure(pending),
            actions: h(Antd.Button, { disabled: !!model.busy, onClick: () => model.perform('reattach-import', () => model.resolvePending(pending), tr('重新获取导入任务', 'Reconnect to import task')) },
              tr('重新获取导入任务', 'Check import job')),
          }) : null,
        ...current.map(({ task, view, snapshot }) => {
          if (view.unavailable) return null;
          if (view.action?.state === 'pending' && view.action.kind === 'backup-owner-import') return h(ImportPendingBar, { key: task.jobId, model, task, action: view.action });
          if (snapshot.state === 'succeeded') return h(ImportResultCard, { key: task.jobId, snapshot,
            footer: primary(tr('下一步：关联游戏目录', 'Next: link a game folder'), next) });
          const recovery = snapshot.state === 'recovery-required';
          const text = snapshot.state === 'cancelled' ? tr('导入已取消', 'Import canceled')
            : snapshot.state === 'awaiting-approval' ? tr('正在打开确认弹窗…', 'Opening confirmation dialog…')
              : snapshot.state === 'committing' ? tr('正在写入导入数据…', 'Writing imported data…')
                : tr('正在准备导入文件…', 'Preparing import file…');
          return h('div', { key: task.jobId, className: 'mc-onboarding-task' },
            view.failure ? view.failure !== model.statusFailure ? h(UiErrorNotice, {
              error: view.failure,
              actions: recovery && view.failure.action !== 'cloud'
                ? h(Antd.Button, { onClick: () => navigateUi('cloud') }, tr('打开备份恢复', 'Open Backup & restore')) : null,
            }) : null : status(text, !isFinished(snapshot)),
            isFinished(snapshot) ? h('div', { className: 'mc-onboarding-actions' }, h(Antd.Button, { onClick: () => {
              model.removeJob(task.jobId);
              model.clearStatus();
            } }, tr('关闭提示', 'Dismiss'))) : null);
        }),
        !scanning && !hasResult ? h('section', { className: 'mc-onboarding-card mc-onboarding-history', 'aria-label': tr('旧版数据目录', 'Legacy data folders') },
          h('div', { className: 'mc-onboarding-section-row' },
            h('div', { className: 'mc-onboarding-history-title' },
              h('strong', null, tr('旧版数据目录', 'Legacy data folders')),
              h('span', { className: 'mc-onboarding-count' }, directories.length
                ? tr(`已发现 ${directories.length} 处`, `${directories.length} found`)
                : scanError ? tr('未能检查默认目录', 'Default folders not checked') : tr('未发现默认目录', 'None found'))),
            h('div', { className: 'mc-onboarding-actions' },
              h(Antd.Button, { size: 'small', icon: h(Icons.DatabaseOutlined), disabled: importBlocked, loading: model.busy === 'browse-legacy', onClick: browseAndImportLegacy }, tr('选择旧版存档', 'Choose legacy file')),
              h(Antd.Button, { size: 'small', icon: h(Icons.FolderOpenOutlined), disabled: importBlocked, loading: model.busy === 'browse-legacy-dir', onClick: browseAndImportLegacyDir }, tr('选择旧版目录', 'Choose legacy folder')),
              h(Antd.Button, { size: 'small', icon: h(Icons.InboxOutlined), disabled: importBlocked, loading: model.busy === 'browse-archive', onClick: browseAndRestoreArchive }, tr('恢复便携备份（.json）', 'Restore portable backup (.json)')))),
          directories.length ? h('ul', { className: 'mc-onboarding-history-list' },
            ...directories.map(entry => {
              const importTarget = entry.format === 'legacy-sqlite'
                ? entry.importPath
                : entry.format === 'legacy-json'
                  ? (entry.importPath ?? entry.directoryPath)
                  : undefined;
              const importable = Boolean(importTarget);
              const meta = [
                entry.sizeBytes !== undefined ? formatBytes(entry.sizeBytes) : '',
                entry.modifiedAtMs !== undefined ? formatDate(entry.modifiedAtMs) : '',
              ].filter(Boolean).join(' · ');
              const formatNote = entry.format === 'legacy-json'
                ? tr('旧版配置目录（JSON）', 'Legacy configuration folder (JSON)')
                : entry.format === 'vnext-dir'
                  ? tr('其他 MintCat 数据目录（可导出 .json 恢复）', 'Another MintCat data folder (export .json to restore)')
                  : '';
              return h('li', { key: `${entry.id}:${entry.directoryPath}`, className: `mc-onboarding-history-item${importable ? ' is-selected' : ''}` },
                h('div', { className: 'mc-onboarding-history-info' },
                  h('div', { className: 'mc-onboarding-history-head' },
                    h('span', { className: `mc-onboarding-version-tag${importable ? ' is-importable' : ''}` }, entry.version),
                    meta ? h('span', { className: 'mc-onboarding-metadata' }, meta) : null,
                    formatNote ? h('span', { className: 'mc-onboarding-metadata' }, formatNote) : null),
                  h('span', { className: 'mc-onboarding-path', title: entry.importPath ?? entry.directoryPath }, entry.importPath ?? entry.directoryPath)),
                h('div', { className: 'mc-onboarding-history-actions' },
                  importable ? h(Antd.Button, {
                    size: 'small',
                    type: 'primary',
                    className: 'glass-primary-action',
                    disabled: importBlocked,
                    loading: model.busy === 'prepare-import' && model.fields.legacySource === importTarget,
                    onClick: () => startLegacyImport(importTarget!),
                  }, tr('导入', 'Import')) : null,
                  options.openLegacyDirectory ? h(Antd.Button, {
                    size: 'small',
                    icon: h(Icons.FolderOpenOutlined),
                    'aria-label': tr(`打开 ${entry.version} 目录`, `Open ${entry.version} folder`),
                    title: tr('打开目录', 'Open folder'),
                    disabled: !!model.busy,
                    onClick: () => model.perform('open-legacy', () => options.openLegacyDirectory!(entry.directoryPath), tr('打开旧版数据目录', 'Open legacy data folder')),
                  }, tr('打开目录', 'Open')) : null));
            }))
            : h('p', { className: 'mc-onboarding-hint' }, tr('可在右上角手动选择旧版存档、配置目录或便携备份文件。', 'Use the buttons above to choose a legacy archive, folder, or portable backup.'))) : null),
      h('div', { className: 'mc-onboarding-actions mc-onboarding-step-footer' },
        h(Antd.Button, { onClick: () => go('welcome') }, tr('返回', 'Back')),
        !hasResult ? h(Antd.Button, { onClick: next }, tr('暂不导入，下一步', 'Skip import and continue')) : null));
  }

  function GameForm({ game, onRegistered }: { game: AvailableGame; onRegistered(): Promise<void> }) {
    const installations = configured(game);
    const target = selectedTarget(library, { ...game, installations });
    const ready = installations.find(item => item.installationId === target.installationId);
    const readyPath = ready?.rootPath && displayGamePath(ready.rootPath);
    const [candidateList, setCandidateList] = React.useState<GameInstallationCandidate[]>();
    const [discovering, setDiscovering] = React.useState(false);
    const [discoverError, setDiscoverError] = React.useState<UiErrorPresentation>();
    const discovery = tr('查找 Steam 游戏目录', 'Find Steam game folders');
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<UiErrorPresentation>();
    const [path, setPath] = React.useState('');
    const [manualOpen, setManualOpen] = React.useState(false);
    const [variantId, setVariantId] = React.useState(target.variantId);
    const [candidateIndex, setCandidateIndex] = React.useState(0);
    const live = React.useRef(false);
    const locked = React.useRef(false);
    const gameId = game.gameId;
    const hasVariants = game.variants.length > 0;
    const active = () => live.current && !library.signal.aborted;
    const shouldScan = hasVariants && !ready;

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
      setDiscoverError(undefined);
      setCandidateList(undefined);
      setCandidateIndex(0);
      void library.call('games.discover', { gameId, includeSteam: true, roots: [] }).then(result => {
        if (current()) setCandidateList(result.items.filter(item => item.gameId === gameId));
      }).catch(cause => { if (current()) setDiscoverError(presentUiError(cause, 'host', { operation: discovery })); })
        .finally(() => { if (current()) setDiscovering(false); });
      return () => { stale = true; };
    }, [gameId, shouldScan]);

    const perform = async (operation: string, action: () => Promise<void>) => {
      if (locked.current || !active()) return;
      locked.current = true;
      setBusy(true); setError(undefined);
      try { await action(); }
      catch (cause) { if (active()) setError(presentUiError(cause, 'host', { operation })); }
      finally { locked.current = false; if (active()) setBusy(false); }
    };
    const mountExport = React.useCallback((target: HTMLDivElement | null) => {
      if (!target || !error) return;
      const control = createDiagnosticExportControl(() => ({
        diagnostics: error.diagnostics.length ? error.diagnostics : [error.title, error.description],
      }));
      if (control) target.replaceChildren(control);
    }, [error]);
    const browse = (kind: 'directory' | 'file') => { void perform(tr('选择游戏路径', 'Choose game path'), async () => {
      const picked = await pickGamePath(kind);
      if (picked && active()) setPath(picked);
    }); };
    const register = (rootPath: string, selectedVariant: string) => { void perform(tr('关联游戏目录', 'Link game folder'), async () => {
      const { installation } = await library.call('games.register', { gameId, variantId: selectedVariant, rootPath }, crypto.randomUUID());
      if (library.signal.aborted) return;
      if (!installation || typeof installation !== 'object' || !('installationId' in installation) || typeof installation.installationId !== 'string') {
        throw new UserFacingError(tr('后台没有返回完整的关联结果。请刷新游戏列表，确认当前目录是否已关联。', 'The service returned an incomplete result. Refresh the game list to check whether the folder was linked.'));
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
    const candidatePath = candidate && displayGamePath(candidate.rootPath);
    const chosenVariant = game.variants.some(item => item.variantId === variantId) ? variantId : target.variantId;
    const showManual = hasVariants && (manualOpen || !ready && !candidate && !discovering);
    const folderId = `mc-onboarding-game-folder-${gameId}`;
    const selectedVariantLabel = localizeGameVariantName(chosenVariant, game.variants.find(variant => variant.variantId === chosenVariant)?.displayName);
    return h('article', { className: 'mc-onboarding-card mc-onboarding-game' },
      h('div', { className: 'mc-onboarding-section-row' },
        h('div', { className: 'mc-onboarding-game-title' },
          h('h3', null, game.displayName),
          game.variants.length === 1 && selectedVariantLabel ? h('span', { className: 'mc-onboarding-version-tag' }, selectedVariantLabel) : null),
        hasVariants ? h(Antd.Button, {
          size: 'small', icon: h(Icons.ReloadOutlined), disabled: busy || discovering,
          onClick: () => {
            setDiscoverError(undefined);
            setDiscovering(true);
            setCandidateList(undefined);
            void library.call('games.discover', { gameId, includeSteam: true, roots: [] }).then(result => {
              if (active()) setCandidateList(result.items.filter(item => item.gameId === gameId));
            }).catch(cause => { if (active()) setDiscoverError(presentUiError(cause, 'host', { operation: discovery })); })
              .finally(() => { if (active()) setDiscovering(false); });
          },
        }, tr('重新查找 Steam 游戏目录', 'Scan for Steam game folders again')) : null),
      ready ? h('div', { className: 'mc-onboarding-ready-strip mc-onboarding-ready' },
        h('span', { className: 'mc-onboarding-card-icon', 'aria-hidden': true }, h(Icons.CheckCircleOutlined)),
        h('div', { className: 'mc-onboarding-card-copy' }, h('strong', { className: 'mc-onboarding-ready-label' }, tr('已就绪', 'Ready')),
          h('p', { className: 'mc-onboarding-path', title: readyPath }, readyPath)),
        hasVariants ? h(Antd.Button, { 'aria-expanded': showManual, onClick: () => setManualOpen(show => !show), disabled: busy },
          tr('添加或更换目录', 'Add or change folder')) : null) : null,
      error ? h(UiErrorNotice, {
        error, onClose: () => setError(undefined), hideAction: !!error.gameDirectoryHref || error.action === 'settings',
        actions: h(React.Fragment, null,
          hasVariants && (error.gameDirectoryHref || error.action === 'settings')
            ? h(Antd.Button, { disabled: busy, onClick: () => { setManualOpen(true); browse('directory'); } }, tr('重新选择目录', 'Choose another folder'))
            : h(Antd.Button, { disabled: busy, onClick: () => { void perform(tr('刷新游戏列表', 'Refresh games'), onRegistered); } }, tr('刷新游戏列表', 'Refresh games')),
          h('div', { ref: mountExport })),
      }) : null,
      !hasVariants ? status(tr('此游戏尚未启用游戏支持插件，无法关联新目录。', 'This game has no enabled game support plugin. A new folder cannot be linked.')) : null,
      discovering ? status(tr('正在查找 Steam 游戏目录…', 'Looking for Steam game folders…'), true) : null,
      discoverError ? h(UiErrorNotice, { error: discoverError, onClose: () => setDiscoverError(undefined) }) : null,
      !discovering && candidateList && !candidate ? status(ready ? tr('未发现其他 Steam 游戏目录。', 'No additional Steam game folders found.')
        : tr('未自动发现 Steam 游戏目录，可在下方手动选择。', 'No Steam game folder found automatically. Choose a folder manually below.')) : null,
      candidate && !discovering ? h('div', { className: 'mc-onboarding-detected-strip mc-onboarding-detected' },
        h('span', { className: 'mc-onboarding-card-icon', 'aria-hidden': true }, h(Icons.FolderOpenOutlined)),
        h('div', { className: 'mc-onboarding-card-copy' }, h('strong', null, tr('已发现 Steam 游戏目录', 'Steam game folder found')),
          candidates.length > 1 ? field(tr('发现的游戏安装目录', 'Detected game installation folder'), h('select', { value: String(candidateIndex), title: candidatePath, disabled: busy,
            onChange: (event: ChangeEvent<HTMLSelectElement>) => setCandidateIndex(Number(event.target.value)) },
          ...candidates.map((item, index) => option(String(index), `${displayGamePath(item.rootPath)} · ${localizeGameVariantName(item.variantId, game.variants.find(variant => variant.variantId === item.variantId)?.displayName)}`))))
            : h(React.Fragment, null,
              h('p', { className: 'mc-onboarding-path', title: candidatePath }, candidatePath),
              h('span', { className: 'mc-onboarding-label' }, localizeGameVariantName(candidate.variantId, game.variants.find(variant => variant.variantId === candidate.variantId)?.displayName)))),
        h('div', { className: 'mc-onboarding-actions' },
          h(Antd.Button, { type: 'primary', className: 'glass-primary-action', disabled: busy,
            onClick: () => register(candidate.rootPath, candidate.variantId) }, candidates.length === 1
            ? tr('关联此目录', 'Link this folder') : tr('关联所选目录', 'Link selected folder')),
          !ready && !showManual ? h(Antd.Button, { disabled: busy, onClick: () => setManualOpen(true) },
            tr('手动选择路径', 'Choose path manually')) : null)) : null,
      showManual ? h('form', { className: 'mc-onboarding-manual-form', onSubmit: (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault(); if (path.trim() && chosenVariant) register(path.trim(), chosenVariant);
      } },
      game.variants.length > 1 ? field(tr('游戏版本', 'Game variant'), h('select', { value: chosenVariant, disabled: busy,
        onChange: (event: ChangeEvent<HTMLSelectElement>) => setVariantId(event.target.value) }, ...game.variants.map(variant => option(variant.variantId, localizeGameVariantName(variant.variantId, variant.displayName))))) : null,
      h('div', { className: 'mc-onboarding-field' }, h('label', { htmlFor: folderId }, tr('游戏安装目录、Paks 目录或游戏主 .pak 文件', 'Game installation folder, Paks folder, or main .pak file')),
        h('div', { className: 'mc-onboarding-input-row' }, h(Antd.Input, { id: folderId, value: path, disabled: busy,
          placeholder: tr('输入绝对路径', 'Enter an absolute path'), onChange: (event: ChangeEvent<HTMLInputElement>) => setPath(event.target.value) }),
        h(Antd.Button, { disabled: busy, onClick: () => browse('directory'), icon: h(Icons.FolderOpenOutlined) }, tr('浏览目录', 'Browse folder')),
        h(Antd.Button, { disabled: busy, onClick: () => browse('file') }, tr('选择主 PAK', 'Choose main PAK')))),
      h('div', { className: 'mc-onboarding-actions' }, h(Antd.Button, { htmlType: 'submit', type: 'primary', className: 'glass-primary-action', disabled: busy || !chosenVariant || !path.trim() }, tr('验证并关联', 'Verify and link')))) : null);
  }


  function GamesStep({ go, games, error, refresh }: {
    go(step: OnboardingStep): void; games?: AvailableGame[]; error?: UiErrorPresentation; refresh(): Promise<void>;
  }) {
    const [selectedGameId, setSelectedGameId] = React.useState(() => librarySession(library).gameId);
    const ready = games?.some(game => configured(game).length);
    const activeGame = games?.find(game => game.gameId === selectedGameId) ?? games?.[0];
    const selectGame = (gameId: string) => {
      setSelectedGameId(gameId);
      const session = librarySession(library);
      library.saveState('library', 1, { ...session, gameId });
    };
    return h(React.Fragment, null,
      h('div', { className: 'mc-onboarding-body' },
        heading(tr('关联游戏目录', 'Link a game folder'), tr('先选择要配置的游戏，MintCat 会自动查找 Steam 游戏目录，也可以由你手动指定。', 'Choose a game first. MintCat looks for its Steam game folder or lets you choose one manually.')),
        error ? h(UiErrorNotice, {
          error, actions: h(Antd.Button, { onClick: refresh }, tr('刷新游戏列表', 'Refresh games')),
        }) : !games ? status(tr('正在加载游戏…', 'Loading games…'), true) : null,
        games && !games.length ? status(tr('尚未安装游戏支持插件。可以先完成引导，稍后再设置。', 'No game support plugins are installed. You can finish setup and add them later.')) : null,
        games && games.length ? h('div', { className: 'mc-onboarding-game-picker', role: 'group', 'aria-label': tr('选择游戏', 'Select game') },
          ...games.map(game => {
            const isReady = configured(game).length > 0;
            const isSelected = activeGame?.gameId === game.gameId;
            return h('button', {
              key: game.gameId,
              type: 'button',
              className: `mc-onboarding-game-tab${isSelected ? ' is-selected' : ''}`,
              'aria-pressed': isSelected,
              onClick: () => selectGame(game.gameId),
            },
            h('span', { className: 'mc-onboarding-game-tab-name' }, game.displayName),
            h('span', { className: `mc-onboarding-game-tab-state${isReady ? ' is-ready' : ''}` },
              isReady ? h(Icons.CheckCircleOutlined, { 'aria-hidden': true }) : null,
              isReady ? tr('已就绪', 'Ready') : tr('未配置', 'Not set')));
          })) : null,
        activeGame ? h(GameForm, { key: activeGame.gameId, game: activeGame, onRegistered: refresh }) : null),
      h('div', { className: 'mc-onboarding-actions mc-onboarding-step-footer' },
        h(Antd.Button, { onClick: () => go('import') }, tr('上一步', 'Back')),
        primary(ready ? tr('完成引导，进入模组管理', 'Finish setup and open Mod Library')
          : tr('稍后配置，进入模组管理', 'Set up later and open Mod Library'), options.onComplete, Icons.CheckOutlined)));
  }

  function Studio() {
    const [location, setLocation] = React.useState(initial);
    const [directories, setDirectories] = React.useState<LegacyDataDirectory[]>([]);
    const [scanning, setScanning] = React.useState(!!options.detectLegacyDirectories);
    const [scanError, setScanError] = React.useState<UiErrorPresentation>();
    const revision = React.useSyncExternalStore(model.subscribe, model.getRevision, model.getRevision);
    const [welcomeDone, setWelcomeDone] = React.useState(initial.step !== 'welcome');
    const reported = React.useRef(new Set<string>());
    const stage = React.useRef<HTMLElement>(null);
    const focused = React.useRef(false);
    const [games, setGames] = React.useState<AvailableGame[]>();
    const [gamesError, setGamesError] = React.useState<UiErrorPresentation>();
    const generation = React.useRef(0);
    const refreshGames = React.useCallback(async () => {
      const current = ++generation.current;
      const active = () => !library.signal.aborted && generation.current === current;
      try {
        const next = await loadAvailableGames(library);
        if (active()) { setGames(next); setGamesError(undefined); }
      } catch (cause) {
        if (active()) setGamesError(presentUiError(cause, 'host', { operation: tr('读取游戏列表', 'Load games') }));
      }
    }, []);
    React.useEffect(() => {
      void refreshGames();
      const sub = library.onInventoryChanged(refreshGames);
      return () => { ++generation.current; sub.dispose(); };
    }, [refreshGames]);
    React.useEffect(() => {
      if (!options.detectLegacyDirectories) return;
      let stale = false;
      void options.detectLegacyDirectories().then(result => {
        if (stale || backup.signal.aborted) return;
        const list = Array.isArray(result) ? result : [];
        const firstSqlite = list.find(item => item.format === 'legacy-sqlite' && item.importPath);
        if (firstSqlite?.importPath && !model.fields.legacySource) model.updateField('legacySource', firstSqlite.importPath);
        setDirectories(list);
      }).catch(cause => {
        if (!stale && !backup.signal.aborted) setScanError(presentUiError(cause, 'host', { operation: tr('查找旧版数据目录', 'Find legacy data folders') }));
      })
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
          const done = step.id === 'welcome' ? welcomeDone && location.step !== 'welcome' : step.id === 'import' ? importComplete : gamesReady > 0;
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
        location.step === 'welcome' ? h(Welcome, { directories, scanning, go }) : location.step === 'import'
          ? h(ImportStep, { mode: location.importMode, directories, scanning, scanError, go }) : h(GamesStep, { go, games, error: gamesError, refresh: refreshGames })));
  }

  const mounted = mountReactView(root, h(Studio));
  controller.start();
  return { dispose() { controller.dispose(); mounted.dispose(); } };
}
