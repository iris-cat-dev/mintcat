import type {
  ActionRequired, AgentConnectionTestResult, GameSummary, JobSnapshot, ProfileSummary,
} from '@mintcat/sdk-ts';
import {
  getLastUiSelection,
  getSharedRuntime,
  getUiLanguage,
  mountReactView,
  openConfirmDialog,
  presentUiError,
  subscribeUiSelection,
  tr,
  validateSourceCredentialInput,
} from '@mintcat/sdk-ui';
import type { Disposable, UiContext } from '@mintcat/sdk-ui';

interface Configuration { baseUrl: string; model: string; credentialRef?: string }
interface Target { gameId: string; profileId: string; profileRevision: number; contentRevision: number; installationId: string; installationRevision: number }
interface Session {
  sessionId: string; revision: number; state: 'idle' | 'sending' | 'failed'; configuration: Configuration; target: Target;
  timeline: Array<{ id: string; role: string; content: string; toolName?: string }>;
  bindings: Array<{ jobId?: string; actionId?: string }>; errorCode?: string;
}

export interface AgentIndicatorStatus { open: boolean; waiting: boolean; unread: boolean }
export interface AgentPanel extends Disposable { setOpen(open: boolean): void }

const jobStateLabels: Record<JobSnapshot['state'], string> = {
  queued: tr('排队中', 'Queued'), preparing: tr('准备中', 'Preparing'), 'awaiting-approval': tr('等待确认', 'Awaiting confirmation'),
  running: tr('执行中', 'Running'), committing: tr('提交中', 'Committing'), succeeded: tr('已完成', 'Completed'),
  cancelling: tr('正在取消', 'Canceling'), cancelled: tr('已取消', 'Canceled'), failed: tr('失败', 'Failed'),
  'recovery-required': tr('需要恢复', 'Recovery required'),
};
const approvalStateLabels: Record<ActionRequired['state'], string> = {
  pending: tr('待确认', 'Pending'), approved: tr('已确认', 'Confirmed'), rejected: tr('已拒绝', 'Declined'),
  expired: tr('已过期', 'Expired'), consumed: tr('已使用', 'Used'),
};

const QUICK_PROMPTS: Array<{ label: string; text: string }> = [
  {
    label: tr('总结当前启用的模组', 'Summarize enabled mods'),
    text: tr('帮我总结一下当前配置里已启用的模组，按功能分类说明。', 'Summarize the enabled mods in my current profile grouped by purpose.'),
  },
  {
    label: tr('排查潜在冲突与问题', 'Check conflicts & issues'),
    text: tr('检查我当前配置中的模组是否存在文件冲突、缺失缓存或版本异常，并给出处理建议。', 'Check my current profile for conflicts, missing caches, or version issues and suggest fixes.'),
  },
  {
    label: tr('推荐实用模组', 'Recommend useful mods'),
    text: tr('根据我当前的游戏和已有模组，帮我在线搜索并推荐几款口碑好、实用的辅助模组。', 'Search online and recommend a few well-rated utility mods for my current game and setup.'),
  },
];

class ValidationError extends Error {}

const TOOL_LABELS: Record<string, string> = {
  'system.status': tr('查看系统状态', 'Check system status'),
  'system.doctor': tr('运行系统诊断', 'Run system diagnostics'),
  'games.list': tr('获取游戏列表', 'List games'),
  'profiles.list': tr('获取配置列表', 'List profiles'),
  'profiles.contentState': tr('检查配置状态', 'Check profile state'),
  'profiles.create': tr('创建配置', 'Create profile'),
  'profiles.update': tr('更新配置', 'Update profile'),
  'profiles.activate': tr('切换当前配置', 'Activate profile'),
  'profiles.delete': tr('删除配置', 'Delete profile'),
  'profiles.clone': tr('复制配置', 'Clone profile'),
  'groups.list': tr('获取分组列表', 'List groups'),
  'groups.create': tr('创建分组', 'Create group'),
  'groups.update': tr('更新分组', 'Update group'),
  'groups.move': tr('调整分组顺序', 'Move group'),
  'groups.delete': tr('删除分组', 'Delete group'),
  'mods.list': tr('获取模组列表', 'List mods'),
  'mods.get': tr('查看模组详情', 'Get mod details'),
  'mods.rename': tr('重命名模组', 'Rename mod'),
  'mods.setEnabled': tr('切换模组启用状态', 'Toggle mod'),
  'mods.setEnabledBatch': tr('批量切换模组状态', 'Toggle mods in batch'),
  'mods.move': tr('移动模组', 'Move mod'),
  'mods.remove': tr('移除模组', 'Remove mod'),
  'mods.cleanupMissing': tr('清理失效模组', 'Clean up missing mods'),
  'mods.setVersion': tr('切换模组版本', 'Set mod version'),
  'mods.add': tr('添加模组', 'Add mod'),
  'mods.pack': tr('打包模组', 'Pack mods'),
  'mods.refreshVersions': tr('刷新模组版本', 'Refresh mod versions'),
  'mods.checkUpdates': tr('检查模组更新', 'Check mod updates'),
  'mods.updateBatch': tr('批量更新模组', 'Update mods in batch'),
  'mods.checkConflicts': tr('检查模组冲突', 'Check mod conflicts'),
  'sources.list': tr('获取在线来源列表', 'List online sources'),
  'sources.search': tr('搜索模组', 'Search mods'),
  search_mods: tr('搜索模组', 'Search mods'),
  'sources.resolveUrl': tr('解析模组链接', 'Resolve mod URL'),
  'install.plan': tr('生成安装计划', 'Plan mod installation'),
  'install.receipts': tr('查看安装记录', 'View install receipts'),
  'install.detectInputs': tr('检查模组缓存状态', 'Check mod cache state'),
  'jobs.get': tr('查询后台任务', 'Get background job'),
  'jobs.watch': tr('跟踪后台任务', 'Watch background job'),
  'jobs.cancel': tr('取消后台任务', 'Cancel background job'),
  'actions.get': tr('获取待确认操作', 'Get pending action'),
  'modules.inspect': tr('查看扩展模块', 'Inspect modules'),
  'settings.get': tr('读取设置', 'Read settings'),
  'proxy.status': tr('查看代理状态', 'Check proxy status'),
  'proxy.start': tr('启动代理服务', 'Start proxy service'),
  'proxy.stop': tr('停止代理服务', 'Stop proxy service'),
  'proxy.privilege': tr('代理系统操作', 'Proxy system operation'),
  'agent.sessions.send': tr('处理对话回合', 'Process conversation turn'),
  'unavailable-tool': tr('不可用工具', 'Unavailable tool'),
};

function toolLabel(name?: string): string {
  if (!name) return tr('工具调用', 'Tool call');
  const normalized = name.replace(/__/g, '.');
  return TOOL_LABELS[name] ?? TOOL_LABELS[normalized] ?? tr('工具调用', 'Tool call');
}

type TimelineEntry = Session['timeline'][number];
type TimelineSegment =
  | { kind: 'message'; item: TimelineEntry }
  | { kind: 'tools'; key: string; items: TimelineEntry[] };

function groupTimelineItems(timeline: TimelineEntry[]): TimelineSegment[] {
  const segments: TimelineSegment[] = [];
  for (const item of timeline) {
    if (item.role === 'tool') {
      const previous = segments[segments.length - 1];
      if (previous?.kind === 'tools') {
        previous.items.push(item);
      } else {
        segments.push({ kind: 'tools', key: item.id, items: [item] });
      }
    } else {
      segments.push({ kind: 'message', item });
    }
  }
  return segments;
}

function summarizeToolGroup(items: TimelineEntry[]): string {
  const counts = new Map<string, number>();
  for (const item of items) {
    const label = toolLabel(item.toolName);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const entries = [...counts.entries()];
  const preview = entries
    .slice(0, 2)
    .map(([label, count]) => (count > 1 ? `${label} ×${count}` : label))
    .join(tr('、', ', '));
  const extra = entries.length > 2 ? tr(` 等 ${entries.length} 种`, ` +${entries.length - 2} more`) : '';
  return `${preview}${extra}`;
}

function connectionTestMessage(result: AgentConnectionTestResult): { summary: string; detail?: string } {
  const { message, ok, statusCode, latencyMs } = result;
  const formattedLatency = latencyMs.toLocaleString(getUiLanguage());
  if (ok && message === `连接成功（HTTP ${statusCode}，${latencyMs} ms）`) {
    return { summary: tr(`连接成功（HTTP ${statusCode}，${formattedLatency} ms）。`, `Connected (HTTP ${statusCode}, ${formattedLatency} ms).`) };
  }
  if (message === `鉴权失败（HTTP ${statusCode}），请检查 API Key 是否有效`) {
    return { summary: tr(`身份验证失败（HTTP ${statusCode}），请检查 API 密钥。`, `Authentication failed (HTTP ${statusCode}). Check your API key.`) };
  }
  if (message === '模型或接口地址不存在（HTTP 404），请检查 Base URL 与模型名称') {
    return { summary: tr('模型或服务地址不存在（HTTP 404），请检查服务地址与模型名称。', 'Model or service URL not found (HTTP 404). Check the service URL and model name.') };
  }
  if (message === '请求触发限流（HTTP 429），凭据已通过但配额受限') {
    return { summary: tr('请求触发限流（HTTP 429），凭据已通过但配额受限。', 'Rate limited (HTTP 429). Credentials were accepted, but the request hit a quota limit.') };
  }
  if (message === `服务返回异常状态（HTTP ${statusCode}）`) {
    return { summary: tr(`服务返回异常状态（HTTP ${statusCode}）。`, `The service returned an unexpected status (HTTP ${statusCode}).`) };
  }
  if (message === '连接超时，请检查网络或代理设置') {
    return { summary: tr('连接超时，请检查网络或代理设置。', 'Connection timed out. Check your network or proxy settings.') };
  }
  if (message === '无法从本机钥匙串读取凭据，请重新保存 API Key') {
    return { summary: tr('无法从系统凭据库读取凭据，请重新保存 API 密钥。', 'Could not read credentials from the system credential store. Save the API key again.') };
  }
  if (message === '网络不可达，请检查 Base URL 或网络代理设置') {
    return { summary: tr('网络不可达，请检查服务地址或网络代理设置。', 'Network unreachable. Check the service URL or proxy settings.') };
  }
  if (ok) {
    return { summary: tr('连接测试成功。', 'Connection test succeeded.'), detail: message || undefined };
  }
  return {
    summary: tr('连接测试失败，请查看技术详情。', 'Connection test failed. See technical details for more information.'),
    detail: message || undefined,
  };
}

export function mountAgentPage(root: HTMLElement, context: UiContext): AgentPanel {
  const { React, Antd, Icons } = getSharedRuntime();
  const h = React.createElement;
  let alive = true, busy = false, drawerOpen = true, loadGeneration = 0, bindingsGeneration = 0;
  let waiting = false, unread = false, lastIndicator: AgentIndicatorStatus | undefined;
  const publishIndicator = (): void => {
    if (lastIndicator?.open === drawerOpen && lastIndicator.waiting === waiting && lastIndicator.unread === unread) return;
    lastIndicator = { open: drawerOpen, waiting, unread };
    window.dispatchEvent(new CustomEvent('mintcat-agent-indicator', { detail: lastIndicator }));
  };
  let targetLoading = false, keySaving = false, keyClearing = false, testing = false;
  let viewMode: 'chat' | 'settings' = 'chat';
  let showAdvancedTargets = false;
  const active = (): boolean => alive && !context.signal.aborted;
  const saved = context.state('conversation', 1, { sessionId: '', turnJobId: '', baseUrl: 'https://api.openai.com/v1', model: '' });
  let session: Session | undefined, turnJobId = saved.turnJobId ?? '', turnPending = Boolean(turnJobId);
  let prompt = context.state<string>('prompt', 1, ''), error = '', notice = '';
  let games: GameSummary[] = [], profiles: ProfileSummary[] = [];
  let apiKeyInput = '', apiKeyConfigured = false, testResult: AgentConnectionTestResult | undefined;
  const fields: Record<string, string> = {
    baseUrl: saved.baseUrl || 'https://api.openai.com/v1',
    model: saved.model || '',
    credentialRef: '',
    gameId: '',
    profileId: '',
    profileRevision: '0',
    contentRevision: '0',
    installationId: '',
    installationRevision: '0',
    sessionId: saved.sessionId,
  };
  let jobs: JobSnapshot[] = [], actions: ActionRequired[] = [];
  const responses: Record<string, string> = {};
  let redraw = (): void => {};
  const update = (): void => { if (active()) { publishIndicator(); redraw(); } };
  const setOpen = (open: boolean): void => {
    if (open === drawerOpen) return;
    drawerOpen = open;
    if (open) unread = false;
    update();
  };
  const persistConfig = (): void => {
    if (!active()) return;
    context.saveState('conversation', 1, {
      sessionId: session?.sessionId ?? fields.sessionId,
      turnJobId,
      baseUrl: fields.baseUrl,
      model: fields.model,
    });
  };
  const persistPrompt = (): void => { context.saveState('prompt', 1, prompt); context.dirty(Boolean(prompt)); };
  context.dirty(Boolean(prompt));
  const findActions = (value: unknown, ids: Set<string>): void => {
    if (Array.isArray(value)) { for (const item of value) findActions(item, ids); }
    else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) {
      if (key === 'actionId' && typeof item === 'string') ids.add(item); else findActions(item, ids);
    }
  };
  const syncProfileRevisions = (profileId: string): void => {
    const selectedProfile = profiles.find(item => item.profileId === profileId);
    if (!selectedProfile) return;
    fields.profileId = selectedProfile.profileId;
    fields.profileRevision = String(selectedProfile.revision);
    fields.contentRevision = String(selectedProfile.contentRevision);
  };
  const loadProfilesForGame = async (gameId: string, preferredProfileId?: string): Promise<void> => {
    if (!gameId) {
      profiles = [];
      fields.profileId = '';
      fields.profileRevision = '0';
      fields.contentRevision = '0';
      return;
    }
    const loaded: ProfileSummary[] = [];
    let cursor: string | undefined;
    do {
      const page = await context.call('profiles.list', { gameId, pageSize: 100, ...(cursor ? { cursor } : {}) });
      if (!active()) return;
      loaded.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    profiles = loaded;
    const chosen = profiles.find(item => item.profileId === preferredProfileId)
      ?? profiles.find(item => item.profileId === fields.profileId)
      ?? profiles.find(item => item.active)
      ?? profiles[0];
    if (chosen) {
      syncProfileRevisions(chosen.profileId);
    } else {
      fields.profileId = '';
      fields.profileRevision = '0';
      fields.contentRevision = '0';
    }
  };
  const syncTargetsFromWorkbench = async (preferred?: { gameId?: string; profileId?: string }): Promise<void> => {
    targetLoading = true; update();
    try {
      const [gamesPage, credStatus] = await Promise.all([
        context.call('games.list', { pageSize: 100 }),
        context.call('agent.credentials.status', {}).catch(() => ({ credentialConfigured: false, credentialRef: undefined })),
      ]);
      if (!active()) return;
      apiKeyConfigured = Boolean(credStatus.credentialConfigured);
      if (credStatus.credentialRef && !fields.credentialRef) {
        fields.credentialRef = credStatus.credentialRef;
      }
      games = gamesPage.items;
      const hint = preferred ?? getLastUiSelection();
      const chosenGame = games.find(item => item.gameId === hint?.gameId)
        ?? games.find(item => item.gameId === fields.gameId)
        ?? games[0];
      if (chosenGame) {
        fields.gameId = chosenGame.gameId;
        const chosenInst = chosenGame.installations.find(inst => inst.installationId === fields.installationId)
          ?? chosenGame.installations[0];
        fields.installationId = chosenInst?.installationId ?? '';
        fields.installationRevision = '0';
        await loadProfilesForGame(chosenGame.gameId, hint?.profileId);
      }
    } catch {
      /* Empty/uninitialized workspace still allows manual entry. */
    } finally {
      if (active()) { targetLoading = false; update(); }
    }
  };
  const renderBindings = async (): Promise<void> => {
    if (!session || !active()) return;
    const generation = ++bindingsGeneration, current = session;
    const loadedJobs: JobSnapshot[] = [], ids = new Set(current.bindings.flatMap(binding => binding.actionId ? [binding.actionId] : []));
    for (const jobId of new Set([turnJobId, ...current.bindings.map(binding => binding.jobId ?? '')].filter(Boolean))) {
      const job = await context.call('jobs.get', { jobId });
      if (!active() || generation !== bindingsGeneration || session?.sessionId !== current.sessionId) return;
      if (jobId === turnJobId) {
        turnPending = !['succeeded', 'failed', 'cancelled', 'recovery-required'].includes(job.state);
        if (['failed', 'cancelled', 'recovery-required'].includes(job.state)) { waiting = false; publishIndicator(); }
      }
      loadedJobs.push(job); findActions(job.result, ids);
      if (job.state === 'awaiting-approval' && !job.result) {
        let afterSeq = 0;
        for (;;) {
          const page = await context.call('jobs.watch', { jobId, afterSeq, limit: 100 });
          if (!active() || generation !== bindingsGeneration) return;
          for (const event of page.events) findActions(event.details, ids);
          if (page.nextAfterSeq >= page.snapshot.lastSeq || page.nextAfterSeq <= afterSeq) break;
          afterSeq = page.nextAfterSeq;
        }
      }
    }
    const loadedActions: ActionRequired[] = [];
    for (const actionId of ids) {
      const action = await context.call('actions.get', { actionId });
      if (!active() || generation !== bindingsGeneration) return;
      loadedActions.push(action); responses[actionId] ??= '{}';
    }
    if (active() && generation === bindingsGeneration && session?.sessionId === current.sessionId) { jobs = loadedJobs; actions = loadedActions; update(); }
  };
  const render = async (next: Session): Promise<void> => {
    if (!active()) return;
    const changed = session?.sessionId !== next.sessionId;
    if (changed) {
      // The first snapshot (including a restored conversation) is the read baseline.
      unread = false;
      waiting = next.state === 'sending';
    } else if (session) {
      const newReply = next.timeline.length > session.timeline.length
        && next.timeline.slice(session.timeline.length).some(item => item.role === 'assistant');
      if (newReply) { waiting = false; if (!drawerOpen) unread = true; }
      else if (next.state === 'failed') waiting = false;
      else if (next.state === 'sending' && session.state !== 'sending') waiting = true;
    }
    session = next; fields.sessionId = next.sessionId;
    if (changed) for (const [key, value] of Object.entries({ ...next.configuration, ...next.target })) fields[key] = String(value ?? '');
    persistConfig();
    update();
    await renderBindings();
  };
  const describeError = (cause: unknown): string => {
    if (cause instanceof ValidationError) return cause.message;
    const failure = presentUiError(cause);
    return tr(`${failure.title}：${failure.description}`, `${failure.title}: ${failure.description}`);
  };
  const run = (action: () => Promise<void>): void => {
    if (busy || !active()) return;
    ++loadGeneration; ++bindingsGeneration; busy = true; error = ''; update();
    context.guard(async () => {
      try { await action(); }
      catch (cause) { if (active()) { error = describeError(cause); update(); } throw cause; }
      finally { if (active()) { busy = false; update(); } }
    })();
  };
  const revision = (key: string): number => {
    const raw = fields[key].trim(), value = Number(raw);
    if (!raw || !Number.isSafeInteger(value) || value < 0) throw new ValidationError(tr('请显式填写非负整数修订号，不能猜测目标修订号。', 'Enter the exact target revision as a nonnegative integer.'));
    return value;
  };
  const saveApiKey = async (): Promise<void> => {
    if (keySaving || keyClearing) return;
    const validated = validateSourceCredentialInput(apiKeyInput);
    if (!validated.ok) { error = validated.message; update(); return; }
    keySaving = true; error = ''; update();
    try {
      const result = await context.call('agent.credentials.set', { secret: validated.value }, crypto.randomUUID());
      if (!active()) return;
      apiKeyInput = '';
      apiKeyConfigured = result.credentialConfigured;
      fields.credentialRef = result.credentialRef ?? '';
      notice = tr('API 密钥已安全保存到系统凭据库。', 'API key saved securely in the system credential store.');
      context.notify(notice);
    } catch (cause) {
      if (active()) error = describeError(cause);
    } finally {
      if (active()) { keySaving = false; update(); }
    }
  };
  const clearApiKey = async (): Promise<void> => {
    if (keySaving || keyClearing) return;
    keyClearing = true; error = ''; update();
    try {
      await context.call('agent.credentials.clear', {}, crypto.randomUUID());
      if (!active()) return;
      apiKeyConfigured = false;
      fields.credentialRef = '';
      notice = tr('已清除已保存的 API 密钥。', 'Saved API key removed.');
      context.notify(notice);
    } catch (cause) {
      if (active()) error = describeError(cause);
    } finally {
      if (active()) { keyClearing = false; update(); }
    }
  };
  const testConnection = async (): Promise<void> => {
    if (testing) return;
    if (!fields.baseUrl.trim() || !fields.model.trim()) {
      error = tr('请先填写 OpenAI 兼容服务地址和模型名称。', 'Enter an OpenAI-compatible service URL and model name first.'); update(); return;
    }
    testing = true; error = ''; testResult = undefined; update();
    try {
      const credentialRef = fields.credentialRef.trim();
      const result = await context.call('agent.connection.test', {
        baseUrl: fields.baseUrl.trim(),
        model: fields.model.trim(),
        ...(credentialRef ? { credentialRef } : {}),
      });
      if (!active()) return;
      testResult = result;
    } catch (cause) {
      if (active()) error = describeError(cause);
    } finally {
      if (active()) { testing = false; update(); }
    }
  };
  const create = async (switchToChat = true): Promise<Session | undefined> => {
    if (!fields.baseUrl.trim() || !fields.model.trim()) {
      viewMode = 'settings';
      throw new ValidationError(tr('请先在设置中填写服务地址和模型名称。', 'Configure the service URL and model name in settings first.'));
    }
    persistConfig();
    const credentialRef = fields.credentialRef.trim();
    const next = await context.request<Session>('agent.sessions.create', {
      configuration: { baseUrl: fields.baseUrl.trim(), model: fields.model.trim(), ...(credentialRef ? { credentialRef } : {}) },
      target: {
        gameId: fields.gameId.trim(),
        profileId: fields.profileId.trim(),
        profileRevision: revision('profileRevision'),
        contentRevision: revision('contentRevision'),
        installationId: fields.installationId.trim(),
        installationRevision: revision('installationRevision'),
      },
    }, crypto.randomUUID());
    if (!active()) return undefined;
    turnJobId = ''; turnPending = false;
    if (switchToChat) viewMode = 'chat';
    await render(next);
    return next;
  };
  const load = async (switchToChat = true): Promise<void> => {
    if (!fields.sessionId.trim()) throw new ValidationError(tr('请输入会话 ID。', 'Enter a session ID.'));
    const next = await context.request<Session>('agent.sessions.get', { sessionId: fields.sessionId.trim() });
    if (!active()) return;
    if (next.sessionId !== (session?.sessionId ?? saved.sessionId)) { turnJobId = ''; turnPending = false; }
    if (switchToChat) viewMode = 'chat';
    await render(next);
  };
  const resetSession = async (): Promise<void> => {
    if (session) {
      await context.request('agent.sessions.delete', { sessionId: session.sessionId, expectedRevision: session.revision }, crypto.randomUUID());
      if (!active()) return;
    }
    session = undefined; fields.sessionId = ''; turnJobId = ''; turnPending = false; jobs = []; actions = [];
    waiting = false; unread = false; notice = '';
    persistConfig();
    await syncTargetsFromWorkbench();
    viewMode = 'chat';
    update();
  };
  const send = async (overrideContent?: string): Promise<void> => {
    const submitted = overrideContent ?? prompt;
    const content = submitted.trim();
    if (!content) throw new ValidationError(tr('请输入消息。', 'Enter a message.'));
    let current = session;
    if (!current) {
      current = await create(true);
      if (!current || !active()) return;
    }
    if (current.state === 'sending' || turnPending) throw new ValidationError(tr('上一轮对话仍在回复中，请稍候。', 'The previous turn is still running.'));
    waiting = true; notice = ''; update();
    let accepted = false;
    try {
      const job = await context.request<{ jobId: string }>('agent.sessions.send', { sessionId: current.sessionId, expectedRevision: current.revision, content }, crypto.randomUUID());
      accepted = true;
      const latest = context.state('conversation', 1, { sessionId: current.sessionId, turnJobId: '', baseUrl: fields.baseUrl, model: fields.model });
      if (latest.sessionId === current.sessionId) context.saveState('conversation', 1, { ...latest, sessionId: current.sessionId, turnJobId: job.jobId });
      if (context.state('prompt', 1, '') === submitted) context.saveState('prompt', 1, '');
      if (!active()) return;
      turnJobId = job.jobId; turnPending = true;
      if (prompt === submitted) { prompt = ''; persistPrompt(); }
      await render(await context.request<Session>('agent.sessions.get', { sessionId: current.sessionId }));
    } catch (cause) {
      if (!active()) return;
      if (!accepted) { waiting = false; update(); }
      await render(await context.request<Session>('agent.sessions.get', { sessionId: current.sessionId }));
      throw cause;
    }
  };
  const needsCustomResponse = (action: ActionRequired): boolean => {
    const schema = action.responseSchema;
    const properties = typeof schema === 'object' && schema !== null && 'properties' in schema && typeof schema.properties === 'object' && schema.properties !== null
      ? schema.properties : undefined;
    const keys = Object.keys(properties ?? {});
    return keys.length > 0 && keys.some(key => key !== 'approved');
  };
  const actionLabel = (kind: string): string => ({
    'install-approval': tr('安装模组到游戏目录', 'Install mods to game folder'),
    'uninstall-approval': tr('卸载已安装模组', 'Uninstall installed mods'),
    'backup-owner-import': tr('导入备份或旧版数据', 'Import backup or legacy data'),
    'proxy-system-operation': tr('执行代理系统操作', 'Run proxy system operation'),
    'select-file': tr('选择文件', 'Select file'),
    'select-directory': tr('选择目录', 'Select folder'),
    'browser-authorization': tr('浏览器授权', 'Browser authorization'),
    'browser-download': tr('授权下载', 'Authorize download'),
    'confirm-plan': tr('确认执行方案', 'Confirm execution plan'),
  }[kind] ?? tr('待确认操作', 'Action requiring confirmation'));
  const approve = async (reviewed: ActionRequired): Promise<void> => {
    const custom = needsCustomResponse(reviewed);
    let response: Record<string, unknown> = { approved: true };
    if (custom) {
      try {
        response = JSON.parse(responses[reviewed.actionId] || '{}') as Record<string, unknown>;
      } catch {
        throw new ValidationError(tr('确认参数不是有效的 JSON 格式，请检查后重试。', 'Confirmation response must be valid JSON. Check the input and try again.'));
      }
    }
    const current = await context.call('actions.get', { actionId: reviewed.actionId });
    if (!active()) return;
    if (current.state !== 'pending' || JSON.stringify(current) !== JSON.stringify(reviewed)) throw new ValidationError(tr('确认目标已变化，请刷新后重试。', 'The pending action changed. Refresh and try again.'));
    const { confirmed } = await openConfirmDialog({
      title: tr('确认执行操作', 'Confirm action?'),
      description: tr(`确认执行「${actionLabel(current.kind)}」？`, `Proceed with “${actionLabel(current.kind)}”?`),
      confirmText: tr('确认执行', 'Confirm'),
      cancelText: tr('取消', 'Cancel'),
      signal: context.signal,
    });
    if (!active() || !confirmed) return;
    await context.call('actions.approve', { actionId: current.actionId, expectedRevision: current.revision, response }, crypto.randomUUID());
    if (!active()) return;
    notice = tr(`已确认「${actionLabel(current.kind)}」`, `Confirmed “${actionLabel(current.kind)}”`);
    await renderBindings();
  };
  const rejectAction = async (reviewed: ActionRequired): Promise<void> => {
    const current = await context.call('actions.get', { actionId: reviewed.actionId });
    if (!active()) return;
    if (current.state !== 'pending' || JSON.stringify(current) !== JSON.stringify(reviewed)) throw new ValidationError(tr('确认目标已变化，请刷新后重试。', 'The pending action changed. Refresh and try again.'));
    await context.call('actions.reject', { actionId: current.actionId, expectedRevision: current.revision, reason: tr('用户拒绝操作', 'User declined action') }, crypto.randomUUID());
    if (!active()) return;
    notice = tr('已拒绝该待确认操作。', 'Pending action declined.');
    await renderBindings();
  };
  const advancedLabels: Array<[string, string, boolean?]> = [
    ['credentialRef', tr('凭据引用（自动填充）', 'Credential reference (auto-filled)')],
    ['gameId', tr('游戏 ID', 'Game ID')],
    ['profileId', tr('配置 ID', 'Profile ID')],
    ['profileRevision', tr('配置修订号', 'Profile revision'), true],
    ['contentRevision', tr('内容修订号', 'Content revision'), true],
    ['installationId', tr('安装目录 ID', 'Installation ID')],
    ['installationRevision', tr('安装目录修订号', 'Installation revision'), true],
  ];

  function View() {
    const [, setTick] = React.useState(0); redraw = () => setTick(value => value + 1);
    const end = React.useRef<HTMLDivElement>(null);
    React.useEffect(() => {
      if (drawerOpen && viewMode === 'chat') end.current?.scrollIntoView({ block: 'nearest' });
    }, [drawerOpen, viewMode, session?.timeline.length]);

    const pendingApproval = actions.some(action => action.state === 'pending');
    const modelConfigured = Boolean(fields.baseUrl.trim() && fields.model.trim());
    const isThinking = busy || turnPending || session?.state === 'sending';
    const canCompose = Boolean(session || modelConfigured) && !busy && !turnPending && !pendingApproval;
    const sendDisabled = !canCompose || !prompt.trim();
    const activeGame = games.find(item => item.gameId === fields.gameId);
    const activeProfile = profiles.find(item => item.profileId === fields.profileId);
    const installations = activeGame?.installations ?? [];
    const displayModel = (session?.configuration.model || fields.model || '').trim();
    const contextLabel = activeGame
      ? `${activeGame.displayName}${activeProfile ? ` / ${activeProfile.displayName}` : ''}`
      : tr('未选择游戏', 'No game selected');
    const pendingJobs = jobs.filter(job => !['succeeded', 'failed', 'cancelled'].includes(job.state));
    const probe = testResult ? connectionTestMessage(testResult) : undefined;
    const showEmptyHeroCta = !session?.timeline.length && !modelConfigured;

    const headerTitle = h('div', { className: 'mintcat-agent-drawer-title' },
      h('span', { className: 'mintcat-agent-title-badge' }, h(Icons.RobotOutlined)),
      h('div', { className: 'mintcat-agent-title-meta' },
        h('div', { className: 'mintcat-agent-title-row' },
          h('span', { className: 'mintcat-agent-title-text' }, tr('Agent 助手', 'Agent assistant')),
          displayModel ? h('span', { className: 'mintcat-agent-model-pill', title: displayModel }, displayModel) : null),
        h('span', { className: 'mintcat-agent-subtitle' }, viewMode === 'settings'
          ? tr('配置模型服务与工作目标', 'Configure model service & target')
          : tr('对话与模组管理助手', 'Chat & mod management assistant'))));
    const headerExtra = h('div', { className: 'mintcat-agent-header-actions' },
      session ? h(Antd.Tooltip, { title: tr('开启新对话', 'New conversation') },
        h(Antd.Button, {
          size: 'small',
          type: 'text',
          icon: h(Icons.PlusOutlined),
          'aria-label': tr('开启新对话', 'New conversation'),
          disabled: busy,
          onClick: () => run(resetSession),
        })) : null,
      h(Antd.Tooltip, { title: viewMode === 'settings' ? tr('返回对话', 'Back to chat') : tr('模型与目标设置', 'Model & target settings') },
        h(Antd.Button, {
          size: 'small',
          type: viewMode === 'settings' ? 'primary' : 'text',
          className: `mintcat-agent-settings-toggle${viewMode === 'settings' ? ' glass-primary-action' : !modelConfigured ? ' is-attention' : ''}`,
          icon: h(viewMode === 'settings' ? Icons.MessageOutlined : Icons.SettingOutlined),
          'aria-label': viewMode === 'settings' ? tr('返回对话', 'Back to chat') : tr('模型与目标设置', 'Model & target settings'),
          onClick: () => {
            viewMode = viewMode === 'settings' ? 'chat' : 'settings';
            error = '';
            update();
          },
        })));

    const renderSettingsView = () => h('div', { className: 'mintcat-agent-settings-view' },
      error ? h(Antd.Alert, { type: 'error', showIcon: true, closable: true, onClose: () => { error = ''; update(); }, title: error }) : null,
      notice ? h(Antd.Alert, { type: 'success', showIcon: true, closable: true, onClose: () => { notice = ''; update(); }, title: notice }) : null,
      h('section', { className: 'mintcat-agent-settings-card' },
        h('div', { className: 'mintcat-agent-settings-card-head' },
          h('strong', null, tr('模型服务', 'Model service')),
          apiKeyConfigured
            ? h(Antd.Tag, { color: 'success', style: { marginInlineEnd: 0 } }, tr('API 密钥已保存', 'API key saved'))
            : h(Antd.Tag, { style: { marginInlineEnd: 0 } }, tr('未保存 API 密钥', 'No API key saved'))),
        h(Antd.Form, { layout: 'vertical', className: 'mintcat-agent-form' },
          h(Antd.Form.Item, { label: tr('OpenAI 兼容服务地址', 'OpenAI-compatible service URL') },
            h(Antd.Input, {
              size: 'small',
              value: fields.baseUrl,
              placeholder: 'https://api.openai.com/v1',
              disabled: busy,
              onChange: (event: { target: { value: string } }) => { fields.baseUrl = event.target.value; persistConfig(); update(); },
            })),
          h(Antd.Form.Item, { label: tr('模型名称', 'Model name') },
            h(Antd.Input, {
              size: 'small',
              value: fields.model,
              placeholder: 'gpt-4o-mini / deepseek-chat / claude-sonnet-4-6',
              disabled: busy,
              onChange: (event: { target: { value: string } }) => { fields.model = event.target.value; persistConfig(); update(); },
            })),
          h(Antd.Form.Item, { label: tr('API 密钥（保存在系统凭据库）', 'API key (saved in system credential store)') },
            h(Antd.Space.Compact, { style: { width: '100%' } },
              h(Antd.Input.Password, {
                size: 'small',
                value: apiKeyInput,
                placeholder: apiKeyConfigured ? tr('已保存，输入新密钥可替换', 'Saved. Enter a new key to replace') : tr('粘贴 sk-... API 密钥', 'Paste your sk-... API key'),
                autoComplete: 'off',
                disabled: busy || keySaving || keyClearing,
                onChange: (event: { target: { value: string } }) => { apiKeyInput = event.target.value; update(); },
              }),
              h(Antd.Button, { size: 'small', type: 'primary', className: 'glass-primary-action', loading: keySaving, disabled: busy || keyClearing || !apiKeyInput.trim(), onClick: () => context.guard(saveApiKey)() }, tr('保存', 'Save')),
              apiKeyConfigured ? h(Antd.Button, { size: 'small', danger: true, loading: keyClearing, disabled: busy || keySaving, onClick: () => context.guard(clearApiKey)() }, tr('清除', 'Clear')) : null)),
          testResult && probe ? h(Antd.Alert, {
            type: testResult.ok ? 'success' : 'warning',
            showIcon: true,
            style: { marginBottom: 10 },
            title: probe.summary,
            description: probe.detail ? h('details', null,
              h('summary', null, tr('查看技术详情', 'View technical details')),
              h('pre', null, probe.detail)) : undefined,
          }) : null,
          h('div', { className: 'mintcat-agent-settings-card-foot' },
            h(Antd.Button, {
              size: 'small',
              icon: h(Icons.ApiOutlined),
              loading: testing,
              disabled: busy || testing || !modelConfigured,
              onClick: () => context.guard(testConnection)(),
            }, tr('测试连接', 'Test connection')),
            h('span', { className: 'mintcat-agent-safe-note' }, h(Icons.SafetyOutlined), tr('AI 无法绕过确认直接修改游戏目录', 'AI cannot install or modify game folders without your confirmation'))))),
      h('section', { className: 'mintcat-agent-settings-card' },
        h('div', { className: 'mintcat-agent-settings-card-head' },
          h('strong', null, tr('当前工作目标', 'Active target')),
          h(Antd.Button, {
            size: 'small',
            type: 'link',
            icon: h(Icons.SyncOutlined, { spin: targetLoading }),
            disabled: busy || targetLoading,
            style: { paddingInline: 0 },
            onClick: () => context.guard(() => syncTargetsFromWorkbench())(),
          }, tr('同步当前页面目标', 'Sync target from current page'))),
        h(Antd.Form, { layout: 'vertical', className: 'mintcat-agent-form' },
          h('div', { className: 'mintcat-agent-fields' },
            h(Antd.Form.Item, { label: tr('目标游戏', 'Game') },
              h(Antd.Select<string>, {
                size: 'small',
                value: fields.gameId || undefined,
                placeholder: tr('选择已关联的游戏', 'Select a linked game'),
                disabled: busy || targetLoading || !games.length,
                options: games.map(item => ({ value: item.gameId, label: item.displayName })),
                onChange: (value: string) => {
                  fields.gameId = value;
                  const chosen = games.find(g => g.gameId === value);
                  fields.installationId = chosen?.installations[0]?.installationId ?? '';
                  fields.installationRevision = '0';
                  context.guard(() => loadProfilesForGame(value).then(update))();
                },
              })),
            h(Antd.Form.Item, { label: tr('目标配置', 'Profile') },
              h(Antd.Select<string>, {
                size: 'small',
                value: fields.profileId || undefined,
                placeholder: tr('选择配置', 'Select a profile'),
                disabled: busy || targetLoading || !profiles.length,
                options: profiles.map(item => ({ value: item.profileId, label: item.displayName })),
                onChange: (value: string) => { syncProfileRevisions(value); update(); },
              })),
            h(Antd.Form.Item, { label: tr('游戏安装目录', 'Game installation folder'), className: 'mintcat-agent-field-wide' },
              h(Antd.Select<string>, {
                size: 'small',
                value: fields.installationId || undefined,
                placeholder: tr('选择已关联的安装目录', 'Select a linked installation folder'),
                disabled: busy || targetLoading || !installations.length,
                options: installations.map(inst => ({ value: inst.installationId, label: inst.rootPath || tr('目录信息不可用', 'Folder path unavailable') })),
                onChange: (value: string) => { fields.installationId = value; fields.installationRevision = '0'; update(); },
              }))))),
      h('details', { className: 'mintcat-agent-advanced', open: showAdvancedTargets || undefined },
        h('summary', { onClick: (event: { preventDefault(): void }) => { event.preventDefault(); showAdvancedTargets = !showAdvancedTargets; update(); } }, tr('会话管理与高级参数', 'Session management & advanced options')),
        h('div', { className: 'mintcat-agent-advanced-body' },
          h(Antd.Space.Compact, { style: { width: '100%' } },
            h(Antd.Input, {
              size: 'small',
              value: fields.sessionId,
              placeholder: tr('输入已有会话 ID 恢复对话', 'Enter an existing session ID to load'),
              disabled: busy,
              onChange: (event: { target: { value: string } }) => { fields.sessionId = event.target.value; update(); },
            }),
            h(Antd.Button, { size: 'small', disabled: busy || !fields.sessionId.trim(), onClick: () => run(() => load(true)) }, tr('读取会话', 'Load'))),
          h('div', { className: 'mintcat-agent-fields' },
            ...advancedLabels.map(([key, label, numeric]) => h(Antd.Form.Item, { key, label, style: { marginBottom: 6 } },
              h(Antd.Input, {
                size: 'small',
                value: fields[key],
                type: numeric ? 'number' : 'text',
                min: numeric ? 0 : undefined,
                disabled: busy,
                onChange: (event: { target: { value: string } }) => { fields[key] = event.target.value; update(); },
              })))),
          session ? h(Antd.Button, {
            size: 'small',
            danger: true,
            icon: h(Icons.DeleteOutlined),
            disabled: busy,
            onClick: () => run(resetSession),
          }, tr('删除当前会话', 'Delete current session')) : null)),
      h('div', { className: 'mintcat-agent-settings-footer' },
        h(Antd.Button, {
          type: 'primary',
          className: 'glass-primary-action',
          block: true,
          disabled: busy,
          onClick: () => {
            if (!session && modelConfigured) {
              run(async () => { await create(true); });
            } else {
              viewMode = 'chat';
              error = '';
              update();
            }
          },
        }, !session && modelConfigured ? tr('开始对话', 'Start chatting') : tr('完成并返回对话', 'Done & return to chat'))));

    const renderChatView = () => h(React.Fragment, null,
      h('div', { className: 'mintcat-agent-context-bar' },
        h('span', { className: 'mintcat-agent-context-chip', title: contextLabel },
          h(Icons.AppstoreOutlined),
          h('span', { className: 'mintcat-agent-context-text' }, contextLabel)),
        h('div', { className: 'mintcat-agent-context-actions' },
          h(Antd.Tooltip, { title: tr('同步当前页面目标', 'Sync target from current page') },
            h(Antd.Button, {
              size: 'small',
              type: 'text',
              icon: h(Icons.SyncOutlined, { spin: targetLoading }),
              'aria-label': tr('同步当前页面目标', 'Sync target from current page'),
              disabled: busy || targetLoading,
              onClick: () => context.guard(() => syncTargetsFromWorkbench())(),
            })),
          session ? h(Antd.Tooltip, { title: tr('刷新对话状态', 'Refresh conversation') },
            h(Antd.Button, {
              size: 'small',
              type: 'text',
              icon: h(Icons.ReloadOutlined),
              'aria-label': tr('刷新', 'Refresh'),
              disabled: busy,
              onClick: () => run(async () => { if (session) await render(await context.request<Session>('agent.sessions.get', { sessionId: session.sessionId })); }),
            })) : null)),
      h('div', { className: 'mintcat-agent-message-list' },
        !session?.timeline.length ? h('div', { className: 'mintcat-agent-empty' },
          h('div', { className: 'mintcat-agent-empty-orb' }, h(Icons.RobotOutlined)),
          h('div', { className: 'mintcat-agent-empty-title' }, modelConfigured
            ? tr('有什么可以帮你？', 'How can I help?')
            : tr('先配置模型，开始对话', 'Configure a model to get started')),
          h('div', { className: 'mintcat-agent-empty-desc' }, modelConfigured
            ? tr('直接提问即可自动开始对话；我可以帮你整理模组、排查冲突和搜索在线模组。', 'Ask anything below to start chatting. I can organize mods, check conflicts, and search online catalogs.')
            : tr('填写任意 OpenAI 兼容服务地址和 API 密钥（加密保存在系统凭据库）即可开始使用。', 'Add any OpenAI-compatible service URL and API key (stored securely in the system credential store).')),
          modelConfigured
            ? h('div', { className: 'mintcat-agent-suggestions' }, ...QUICK_PROMPTS.map(item =>
              h('button', {
                key: item.label,
                type: 'button',
                className: 'mintcat-agent-suggestion-chip',
                disabled: busy || turnPending || pendingApproval,
                onClick: () => run(() => send(item.text)),
              }, h(Icons.ThunderboltOutlined), h('span', null, item.label))))
            : h(Antd.Button, {
              type: 'primary',
              className: 'glass-primary-action',
              icon: h(Icons.SettingOutlined),
              onClick: () => { viewMode = 'settings'; error = ''; update(); },
            }, tr('配置模型与 API 密钥', 'Configure model & API key'))) : null,
        ...groupTimelineItems(session?.timeline ?? []).map(segment => {
          if (segment.kind === 'tools') {
            if (segment.items.length === 1) {
              const item = segment.items[0]!;
              return h('details', { key: item.id, className: 'mintcat-agent-tool-item' },
                h('summary', { className: 'mintcat-agent-tool-summary' },
                  h(Icons.ToolOutlined),
                  h('span', { className: 'mintcat-agent-tool-name', title: item.toolName }, toolLabel(item.toolName)),
                  h(Icons.RightOutlined, { className: 'mintcat-agent-tool-chevron', 'aria-hidden': true })),
                h('pre', { className: 'mintcat-agent-tool-output' }, item.content));
            }
            const summaryText = summarizeToolGroup(segment.items);
            return h('details', { key: `tool-group:${segment.key}`, className: 'mintcat-agent-tool-group' },
              h('summary', { className: 'mintcat-agent-tool-summary' },
                h(Icons.ToolOutlined),
                h('span', { className: 'mintcat-agent-tool-name' }, tr(`已调用 ${segment.items.length} 次工具`, `${segment.items.length} tool calls`)),
                h('span', { className: 'mintcat-agent-tool-meta', title: summaryText }, summaryText),
                h(Icons.RightOutlined, { className: 'mintcat-agent-tool-chevron', 'aria-hidden': true })),
              h('div', { className: 'mintcat-agent-tool-group-list' }, ...segment.items.map((item, index) =>
                h('details', { key: item.id, className: 'mintcat-agent-tool-subitem' },
                  h('summary', { className: 'mintcat-agent-tool-summary' },
                    h('span', { className: 'mintcat-agent-tool-index' }, `${index + 1}.`),
                    h('span', { className: 'mintcat-agent-tool-name', title: item.toolName }, toolLabel(item.toolName)),
                    h(Icons.RightOutlined, { className: 'mintcat-agent-tool-chevron', 'aria-hidden': true })),
                  h('pre', { className: 'mintcat-agent-tool-output' }, item.content)))));
          }
          const { item } = segment;
          return h('div', { key: item.id, className: `mintcat-agent-message mintcat-agent-message-${item.role}` },
            item.role !== 'user' ? h('div', { className: 'mintcat-agent-message-icon' }, h(Icons.RobotOutlined)) : null,
            h('div', { className: 'mintcat-agent-message-body' },
              h('div', { className: 'mintcat-agent-message-text' }, item.content)));
        }),
        ...actions.map(action => h(Antd.Card, {
          key: action.actionId,
          size: 'small',
          className: 'mintcat-agent-confirmation',
          title: tr('需要确认的操作', 'Action needs confirmation'),
          extra: h(Antd.Tag, { color: action.state === 'pending' ? 'warning' : undefined }, approvalStateLabels[action.state] ?? action.state),
        },
        h(Antd.Typography.Text, { strong: true }, actionLabel(action.kind)),
        h('details', { style: { marginTop: 6 } },
          h('summary', null, tr('查看详情（JSON）', 'View details (JSON)')),
          h('pre', null, JSON.stringify({ actionId: action.actionId, kind: action.kind, target: action.target }, null, 2))),
        action.state === 'pending' ? h('div', { style: { marginTop: 8 } },
          needsCustomResponse(action) ? h(Antd.Input.TextArea, {
            value: responses[action.actionId],
            'aria-label': tr('确认参数', 'Confirmation payload'),
            disabled: busy,
            onChange: (event: { target: { value: string } }) => { responses[action.actionId] = event.target.value; update(); },
            autoSize: { minRows: 2, maxRows: 6 },
            style: { marginBottom: 8 },
          }) : null,
          h(Antd.Space, { size: 8 },
            h(Antd.Button, { type: 'primary', className: 'glass-primary-action', icon: h(Icons.CheckOutlined), disabled: busy, onClick: () => run(() => approve(action)) }, tr('确认执行', 'Confirm')),
            h(Antd.Button, { disabled: busy, onClick: () => run(() => rejectAction(action)) }, tr('拒绝', 'Decline')))) : null)),
        error ? h(Antd.Alert, { type: 'error', showIcon: true, closable: true, onClose: () => { error = ''; update(); }, title: error, style: { marginTop: 6 } }) : null,
        notice ? h(Antd.Alert, { type: 'info', showIcon: true, closable: true, onClose: () => { notice = ''; update(); }, title: notice, style: { marginTop: 6 } }) : null,
        isThinking ? h('div', { className: 'mintcat-agent-loading' },
          h(Antd.Spin, { size: 'small' }),
          h('span', null, pendingJobs.length
            ? tr(`正在执行：${pendingJobs.map(job => jobStateLabels[job.state] ?? job.state).join(' / ')}…`, `Running: ${pendingJobs.map(job => jobStateLabels[job.state] ?? job.state).join(' / ')}…`)
            : tr('正在思考…', 'Thinking…'))) : null,
        jobs.length ? h('details', { className: 'mintcat-agent-jobs-disclosure' },
          h('summary', null, tr(`查看后台工具任务（${jobs.length}）`, `Background tool jobs (${jobs.length})`)),
          h('div', { className: 'mintcat-agent-jobs-list' }, ...jobs.map(job =>
            h('details', { key: job.jobId, className: 'mintcat-agent-job-row' },
              h('summary', null, `${toolLabel(job.command)} · ${jobStateLabels[job.state] ?? job.state}`),
              h('pre', null, JSON.stringify(job, null, 2)))))) : null,
        h('div', { ref: end })),
      h('div', { className: 'mintcat-agent-composer-wrap' },
        h('div', { className: `mintcat-agent-composer${!canCompose ? ' is-disabled' : ''}` },
          h(Antd.Input.TextArea, {
            value: prompt,
            maxLength: 32768,
            disabled: !canCompose,
            autoSize: { minRows: 2, maxRows: 5 },
            placeholder: !modelConfigured && !session
              ? tr('请先配置模型与 API 密钥…', 'Configure a model and API key first…')
              : pendingApproval
                ? tr('请先处理上方的待确认操作…', 'Respond to the pending confirmation above first…')
                : tr('输入消息，Enter 发送，Shift+Enter 换行…', 'Type a message… Press Enter to send, Shift+Enter for a new line'),
            onChange: (event: { target: { value: string } }) => { prompt = event.target.value; persistPrompt(); update(); },
            onPressEnter: (event: { shiftKey: boolean; preventDefault(): void }) => {
              if (!event.shiftKey) { event.preventDefault(); if (!sendDisabled) run(() => send()); }
            },
          }),
          h('div', { className: 'mintcat-agent-composer-footer' },
            !showEmptyHeroCta ? h('button', {
              type: 'button',
              className: 'mintcat-agent-composer-model-btn',
              onClick: () => { viewMode = 'settings'; error = ''; update(); },
            }, h(Icons.SlidersOutlined), h('span', null, displayModel || tr('配置模型', 'Configure model'))) : null,
            h('span', { className: 'mintcat-agent-composer-hint' }, '↵ ' + tr('发送', 'Send')),
            h(Antd.Button, {
              type: 'primary',
              size: 'small',
              className: 'glass-primary-action mintcat-agent-send-btn',
              icon: h(Icons.SendOutlined),
              disabled: sendDisabled,
              onClick: () => run(() => send()),
            }, tr('发送', 'Send'))))));

    return h('div', { className: 'mintcat-agent-surface' },
      h(Antd.Drawer, {
        id: 'mintcat-agent-drawer',
        open: drawerOpen,
        placement: 'right',
        size: 460,
        getContainer: false,
        mask: false,
        onClose: () => setOpen(false),
        title: headerTitle,
        styles: { body: { padding: 0, overflow: 'hidden' } },
        extra: headerExtra,
      },
      h('div', { className: 'mintcat-agent-page' },
        viewMode === 'settings' ? renderSettingsView() : renderChatView())));
  }

  const view = mountReactView(root, h(View));
  publishIndicator();
  const selectionSub = subscribeUiSelection(selection => {
    if (!session) context.guard(() => syncTargetsFromWorkbench({ gameId: selection.gameId, profileId: selection.profileId }))();
  });
  context.guard(() => syncTargetsFromWorkbench())();
  if (saved.sessionId) run(() => load(true));
  const poll = context.interval(async () => {
    if (busy || !session || !active()) return;
    const current = session.sessionId, generation = ++loadGeneration;
    try {
      const next = await context.request<Session>('agent.sessions.get', { sessionId: current });
      if (active() && generation === loadGeneration && session?.sessionId === current) await render(next);
    } catch (cause) { if (active() && generation === loadGeneration) { error = describeError(cause); update(); } }
  }, 2000);
  return {
    setOpen,
    dispose() {
      persistPrompt(); persistConfig(); alive = false; ++loadGeneration; ++bindingsGeneration;
      drawerOpen = false; waiting = false; unread = false; publishIndicator();
      selectionSub(); poll.dispose(); context.dirty(false); view.dispose();
    },
  };
}
