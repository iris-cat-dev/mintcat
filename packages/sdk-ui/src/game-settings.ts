import type { Disposable, Json, UiContext } from './index';
import { openConfirmDialog } from './confirm-dialog';
import { presentUiError, renderUiError, UserFacingError } from './error-presentation';
import { tr } from './language';

function localizeSettingFieldLabel(key: string, schemaTitle?: string): string {
  switch (key) {
    case 'compression': return tr('压缩方式', 'Compression');
    case 'ue4ssEnabled': return tr('UE4SS 加载器', 'UE4SS loader');
    case 'launchArgs':
    case 'launchArguments': return tr('启动参数', 'Launch arguments');
    default: return schemaTitle?.trim() || key;
  }
}

function localizeSettingPlaceholder(key: string, label: string): string {
  switch (key) {
    case 'compression': return tr('请选择压缩方式', 'Select a compression method');
    case 'ue4ssEnabled': return tr('请选择 UE4SS 加载器状态', 'Select the UE4SS loader setting');
    default: return tr(`请选择${label}`, `Select ${label}`);
  }
}

function localizeSettingOption(field: { type: 'string' | 'number' | 'boolean'; enum?: Json[] }, value: Json): string {
  if (field.type === 'boolean' && !field.enum) {
    return value === true ? tr('启用', 'Enabled') : tr('禁用', 'Disabled');
  }
  if (typeof value === 'string') {
    if (value === 'none') return tr('不压缩', 'No compression');
    if (value === 'zlib') return tr('Zlib 压缩', 'Zlib compression');
  }
  return String(value);
}

export interface GameUiDescriptor {
  gameId: string; displayName: string;
  settingsSchemaVersion: number;
  settingsSchema: { type: 'object'; properties: Record<string, { type: 'string' | 'number' | 'boolean'; title?: string; enum?: Json[] }>; required?: string[] };
  variants: Array<{ variantId: string; displayName: string }>;
  sourceBindings: Array<{ sourceId: string; remoteGameKey: string }>;
}
export interface GameModuleList { generationId: string; modules: Array<{ moduleId: string; digest?: string; enabled: boolean; game?: { gameId: string; displayName: string; descriptor?: GameUiDescriptor } }> }
export interface GameSettingsMountOptions {
  embedded?: boolean;
}
export async function mountGameSettings(
  root: HTMLElement,
  context: UiContext,
  gameId: string,
  options: GameSettingsMountOptions = {},
): Promise<Disposable> {
  let mounted: Disposable | undefined;
  let disposed = false;
  const issue = context.kit.element('div');
  issue.setAttribute('role', 'alert');
  let loading = false;
  const load = async (): Promise<void> => {
    if (disposed || context.signal.aborted || mounted || loading) return;
    loading = true;
    issue.remove();
    try {
      mounted = await loadGameSettings(root, context, gameId, options);
      if (disposed || context.signal.aborted) mounted.dispose();
    } catch (cause) {
      if (disposed || context.signal.aborted) return;
      renderUiError(issue, presentUiError(cause, 'host', { operation: tr('读取游戏设置', 'Load game settings') }));
      issue.append(context.kit.button(tr('重新读取游戏设置', 'Reload game settings'), context.guard(load)));
      root.append(issue);
    } finally {
      loading = false;
    }
  };
  await load();
  return { dispose() { disposed = true; issue.remove(); mounted?.dispose(); } };
}

async function loadGameSettings(root: HTMLElement, context: UiContext, gameId: string, options: GameSettingsMountOptions): Promise<Disposable> {
  const embedded = options.embedded === true;
  const list = await context.request<GameModuleList>('modules.list', {});
  const binding = list.modules.find(module => module.enabled && module.game?.gameId === gameId)?.game;
  if (!binding?.descriptor) throw new UserFacingError(tr('找不到游戏设置。请检查对应的游戏支持插件是否已安装并启用。', 'Game settings are unavailable. Check that the game support plugin is installed and enabled.'));
  const descriptor = binding.descriptor;
  const scope = { kind: 'game', gameId: binding.gameId };
  const result = await context.request<{ values: Record<string, Json>; revision: number }>('settings.get', { scope, section: 'game' });
  const stateVersion = descriptor.settingsSchemaVersion;
  if (!Number.isSafeInteger(stateVersion) || stateVersion < 1) throw new UserFacingError(tr('游戏支持插件提供的设置版本无效。请更新插件后重新读取。', 'The game support plugin provided an invalid settings version. Update the plugin and reload.'));
  const saved = context.state<{ values: Record<string, Json>; revision: number; dirty: boolean }>(`settings/${binding.gameId}`, stateVersion, { values: result.values, revision: result.revision, dirty: false });
  const values = saved.dirty ? saved.values : result.values;
  let revision = saved.dirty ? saved.revision : result.revision;
  let dirty = saved.dirty;
  let editGeneration = 0;
  let pending = false;
  const controls = new Map<string, HTMLInputElement | HTMLSelectElement>();
  const dirtyBadge = context.kit.element('span');
  const syncBadges = (): void => {
    dirtyBadge.className = `game-settings-badge ${dirty ? 'game-settings-badge--dirty' : 'game-settings-badge--clean'}`;
    dirtyBadge.textContent = dirty ? tr('未保存修改', 'Unsaved changes') : tr('已保存', 'Saved');
  };
  const saveDraft = (): void => {
    syncBadges();
    context.saveState(`settings/${binding.gameId}`, stateVersion, { values, revision, dirty });
  };
  context.dirty(dirty);
  syncBadges();
  const card = context.kit.element('div');
  card.className = 'game-settings-card';
  const header = context.kit.element('div');
  header.className = 'game-settings-header';
  const heading = context.kit.element('div');
  heading.className = 'game-settings-heading';
  const title = context.kit.element(
    embedded ? 'h3' : 'h2',
    embedded ? tr('运行参数', 'Runtime options') : tr(`${binding.displayName} 游戏设置`, `${binding.displayName} game settings`),
  );
  title.className = 'game-settings-title';
  const subtitle = context.kit.element(
    'p',
    embedded
      ? tr('配置当前游戏的打包压缩、加载器与运行选项。', 'Configure packaging, loader, and runtime options for this game.')
      : tr('配置当前游戏的启动参数与运行选项。', 'Configure launch arguments and runtime options for this game.'),
  );
  subtitle.className = 'game-settings-subtitle';
  heading.append(title, subtitle);
  const badges = context.kit.element('div');
  badges.className = 'game-settings-badges';
  badges.append(dirtyBadge);
  header.append(heading, badges);
  const issue = context.kit.element('div');
  issue.setAttribute('role', 'alert');
  const showFailure = (cause: unknown, operation: string, retryReload = false): void => {
    if (context.signal.aborted) return;
    const error = presentUiError(cause, 'host', { operation });
    const conflict = error.code === 'REVISION_CONFLICT' || error.code === 'CONFLICT';
    if (conflict && !retryReload) {
      error.description = tr('生效设置已在别处更改。你的草稿仍在；复制需要保留的输入，再放弃草稿并重新加载。', 'Saved settings changed elsewhere. Your draft is still here. Copy any input you want to keep before discarding the draft and reloading.');
    }
    renderUiError(issue, error);
    if (conflict || retryReload) {
      issue.append(context.kit.button(tr('放弃草稿并重新加载', 'Discard draft and reload'), () => discard.click()));
    }
    actionsBar.before(issue);
  };

  const form = context.kit.element('form');
  form.className = 'game-settings-form';
  const fieldsContainer = context.kit.element('div');
  fieldsContainer.className = 'game-settings-fields';
  root.classList.add('game-settings');
  if (embedded) root.classList.add('game-settings--embedded');
  const fields = Object.entries(descriptor.settingsSchema.properties);
  for (const [key, field] of fields) {
    const label = context.kit.element('label');
    label.className = 'game-settings-field';
    const meta = context.kit.element('span');
    meta.className = 'game-settings-field-meta';
    const fieldLabel = localizeSettingFieldLabel(key, field.title);
    const fieldTitle = context.kit.element('span', fieldLabel);
    fieldTitle.className = 'game-settings-field-title';
    meta.append(fieldTitle);
    label.append(meta);
    if (field.enum || field.type === 'boolean') {
      const select = context.kit.element('select');
      select.className = 'game-settings-control';
      controls.set(key, select);
      const unset = context.kit.element('option', localizeSettingPlaceholder(key, fieldLabel));
      unset.value = ''; unset.disabled = true; select.append(unset);
      select.required = descriptor.settingsSchema.required?.includes(key) ?? false;
      for (const value of field.enum ?? [true, false]) {
        const display = localizeSettingOption(field, value);
        const option = context.kit.element('option', display);
        option.value = JSON.stringify(value);
        select.append(option);
      }
      select.value = values[key] === undefined ? '' : JSON.stringify(values[key]);
      select.addEventListener('change', () => { values[key] = JSON.parse(select.value) as Json; editGeneration++; dirty = true; context.dirty(true); saveDraft(); });
      label.append(select);
    } else {
      const input = context.kit.element('input');
      input.className = 'game-settings-control';
      controls.set(key, input);
      input.type = field.type === 'number' ? 'number' : 'text';
      input.placeholder = field.type === 'number' ? tr('输入数值…', 'Enter a number…') : tr('输入配置内容…', 'Enter a value…');
      input.required = descriptor.settingsSchema.required?.includes(key) ?? false;
      input.value = String(values[key] ?? '');
      input.addEventListener('input', () => { if (field.type === 'number' && input.value === '') delete values[key]; else values[key] = field.type === 'number' ? Number(input.value) : input.value; editGeneration++; dirty = true; context.dirty(true); saveDraft(); });
      label.append(input);
    }
    fieldsContainer.append(label);
  }
  if (!fields.length) {
    const empty = context.kit.element('p', tr('当前游戏支持插件未声明额外设置项。', 'This game support plugin does not provide any additional settings.'));
    empty.className = 'game-settings-empty';
    fieldsContainer.append(empty);
  }
  const replaceValues = (authoritative: Record<string, Json>): void => {
    for (const key of Object.keys(values)) delete values[key];
    Object.assign(values, authoritative);
    for (const [key, control] of controls) control.value = control instanceof HTMLSelectElement ? values[key] === undefined ? '' : JSON.stringify(values[key]) : String(values[key] ?? '');
  };
  const save = context.kit.button(tr('保存设置', 'Save settings'), () => { form.requestSubmit(); });
  save.className = 'game-settings-save';
  const discard = context.kit.button(tr('放弃草稿并重新加载', 'Discard draft and reload'), context.guard(async () => {
    if (pending) return;
    pending = true;
    save.disabled = discard.disabled = true;
    try {
      if (dirty) {
        const { confirmed } = await openConfirmDialog({
          title: tr('放弃未保存修改', 'Discard unsaved changes'),
          description: tr('放弃未保存的游戏设置修改，并重新读取当前生效值？', 'Discard unsaved game settings and reload the saved values?'),
          confirmText: tr('放弃并重新加载', 'Discard and reload'),
          cancelText: tr('取消', 'Cancel'),
          danger: true,
          signal: context.signal,
        });
        if (!confirmed || context.signal.aborted) return;
      }
      issue.remove();
      const discardedGeneration = editGeneration;
      const current = await context.request<{ values: Record<string, Json>; revision: number }>('settings.get', { scope, section: 'game' });
      if (context.signal.aborted) return;
      if (editGeneration !== discardedGeneration) { context.notify(tr('存在更新的未保存修改，未覆盖当前草稿。', 'The draft was kept because there are newer unsaved changes.')); return; }
      replaceValues(current.values); revision = current.revision; dirty = false; editGeneration++;
      context.dirty(false); saveDraft(); context.notify(tr('已重新加载游戏设置并放弃草稿。', 'Game settings reloaded and draft discarded.'), tr('游戏设置已重新加载', 'Game settings reloaded'));
    } catch (error) { showFailure(error, tr('重新读取游戏设置', 'Reload game settings'), true); }
    finally { pending = false; if (!context.signal.aborted) save.disabled = discard.disabled = false; }
  }));
  discard.className = 'game-settings-discard';
  const actionsBar = context.kit.element('div');
  actionsBar.className = 'game-settings-actions';
  actionsBar.append(save, discard);
  form.append(fieldsContainer, actionsBar);
  card.append(header, form);
  root.append(card);
  form.addEventListener('submit', event => {
    event.preventDefault();
    context.guard(async () => {
      if (pending) return;
      pending = true;
      issue.remove();
      save.disabled = discard.disabled = true;
      const submittedValues = structuredClone(values); const submittedGeneration = editGeneration;
      try {
        const updated = await context.request<{ values: Record<string, Json>; revision: number }>('settings.update', { scope, section: 'game', values: submittedValues, expectedRevision: revision }, crypto.randomUUID());
        revision = updated.revision;
        if (context.signal.aborted) {
          const latest = context.state<{ values: Record<string, Json>; revision: number; dirty: boolean }>(`settings/${binding.gameId}`, stateVersion, { values: submittedValues, revision, dirty: false });
          const retainedDirty = latest.dirty && JSON.stringify(latest.values) !== JSON.stringify(submittedValues);
          if (latest.revision <= revision) context.saveState(`settings/${binding.gameId}`, stateVersion, { values: retainedDirty ? latest.values : updated.values, revision, dirty: retainedDirty });
        } else {
          dirty = editGeneration !== submittedGeneration;
          if (!dirty) replaceValues(updated.values);
          context.dirty(dirty); saveDraft();
          const savedNotice = tr('游戏设置已保存', 'Game settings saved');
          context.notify(dirty ? tr('已提交保存，较新的输入仍保留在草稿中。', 'Settings saved. Newer changes are still in the draft.') : savedNotice, savedNotice);
        }
      } catch (error) { showFailure(error, tr('保存游戏设置', 'Save game settings')); }
      finally { pending = false; if (!context.signal.aborted) save.disabled = discard.disabled = false; }
    })();
  });
  return { dispose: () => { saveDraft(); context.dirty(false); root.replaceChildren(); } };
}
