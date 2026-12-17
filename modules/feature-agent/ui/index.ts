import type {
  ActionRequired, AgentConnectionTestResult, AgentMode, GameSummary, JobSnapshot, ProfileSummary,
} from '@mintcat/sdk-ts';
import {
  getLastUiSelection,
  getSharedRuntime,
  getUiLanguage,
  mountReactView,
  navigateUi,
  openExternalUrl,
  openConfirmDialog,
  presentUiError,
  subscribeUiSelection,
  tr,
  safeDiagnosticText,
  UiErrorAction,
  UiErrorNotice,
  validateSourceCredentialInput,
} from '@mintcat/sdk-ui';
import type { Disposable, UiContext, UiErrorPresentation } from '@mintcat/sdk-ui';

interface Configuration { baseUrl: string; model: string; credentialRef?: string }
interface Target { gameId: string; profileId: string; profileRevision: number; contentRevision: number; installationId: string; installationRevision: number }
interface Session {
  mode?: AgentMode;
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

const MODDING_PROMPTS = [
  {
    label: tr('检查制作素材', 'Inspect project files'),
    text: tr('列出制作工作区中的素材，检查有哪些 PAK 和配对资产可以使用。先不要写文件。', 'List the mod workspace and identify usable PAKs and paired assets. Do not write anything yet.'),
  },
  {
    label: tr('分析游戏蓝图', 'Analyze a Blueprint'),
    text: tr('帮我从当前 DRG 主包定位蓝图，分析它的属性和函数。先问我想改什么。', 'Help me find a Blueprint in the linked DRG PAK and analyze its properties and functions. Ask what I want to change first.'),
  },
  {
    label: tr('打包并校验', 'Pack and verify'),
    text: tr('检查工作区中的 FSD/Content 覆盖目录，确认打包范围后生成新 PAK，核对路径和哈希。', 'Inspect FSD/Content override directories, confirm what to include, then create a new PAK and verify paths and hashes.'),
  },
];

class ValidationError extends Error {}

const TOOL_LABELS: Record<string, string> = {
  'drg.workspace': tr('浏览制作工作区', 'Browse mod workspace'),
  'drg.pak.info': tr('检查 PAK 信息', 'Inspect PAK'),
  'drg.pak.list': tr('查找 PAK 文件', 'List PAK entries'),
  'drg.pak.unpack': tr('提取 PAK 文件', 'Extract PAK entries'),
  'drg.pak.pack': tr('生成并校验 PAK', 'Build and verify PAK'),
  'drg.asset.inspect': tr('读取资产属性', 'Inspect asset'),
  'drg.asset.blueprint': tr('分析蓝图指令', 'Analyze Blueprint'),
  'drg.asset.edit': tr('另存修改后的资产', 'Save edited asset'),
  'drg.asset.validate': tr('校验资产', 'Validate asset'),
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

function connectionTestMessage({ ok, statusCode, latencyMs, message }: AgentConnectionTestResult): string {
  const latency = latencyMs.toLocaleString(getUiLanguage());
  if (ok) return statusCode
    ? tr(`连接成功（HTTP ${statusCode}，${latency} ms）。`, `Connected (HTTP ${statusCode}, ${latency} ms).`)
    : tr(`连接成功（${latency} ms）。`, `Connected (${latency} ms).`);
  switch (statusCode) {
    case 401: case 403:
      return tr('身份验证失败。请确认账户有权使用该模型，保存有效的 API 密钥后再测试。', 'Authentication failed. Check your model access, save a valid API key, then test the connection.');
    case 404:
      return tr('未找到模型或服务接口。请核对模型名称和服务地址，地址末尾不需要 /chat/completions。', 'Model or endpoint not found. Check the model name and remove /chat/completions from the base URL.');
    case 429:
      return tr('服务限制了请求。请检查供应商的用量和限额，或改用有可用额度的模型。', 'Rate limited. Check provider usage and limits, or choose a model with available quota.');
  }
  if (statusCode) return tr('模型服务拒绝了连接测试。请检查服务状态及模型是否支持对话。', 'The service rejected the connection test. Check the service status and chat support.');
  if (message === '无法从本机钥匙串读取凭据，请重新保存 API Key') {
    return tr('无法读取 API 密钥。请解锁系统凭据库，重新保存密钥后测试连接。', 'Unlock the system credential store, save the API key again, then test the connection.');
  }
  return tr('无法连接模型服务。请核对服务地址，检查网络和代理，确认可访问该服务。', 'Cannot reach the model service. Check the service URL, network and proxy settings.');
}

function validServiceUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
      && !url.username && !url.password && !/[?#]/.test(value);
  } catch { return false; }
}

function turnFailure(code?: string): string {
  switch (code) {
    case 'AGENT_PROVIDER': case 'AGENT_RESPONSE':
      return tr('模型服务未返回有效回复。打开模型设置测试连接，核对密钥、模型名称和服务地址。', 'The model service did not return a valid reply. Test the connection in model settings and check the key, model name and service URL.');
    case 'AGENT_TURN_LIMIT':
      return tr('本轮内容或工具调用超出限制。先核对已执行的任务，再将问题拆成更小的步骤。', 'This turn exceeded its size or tool limit. Check completed tasks, then split the request into smaller steps.');
    case 'TARGET_MISMATCH': case 'STALE_REVISION':
      return tr('工作目标已变化。同步当前页面目标，确认游戏与配置后用新目标开启对话。', 'The target changed. Sync from the current page, verify the game and profile, then start a conversation with the new target.');
    case 'TURN_INTERRUPTED':
      return tr('本轮对话已中断。请先查看下方后台工具任务，确认上次操作的结果再继续。', 'This turn was interrupted. Check the background jobs below before continuing.');
    case 'AGENT_STORAGE':
      return tr('无法读写会话。请检查数据目录的写入权限和可用空间。', 'Could not access the conversation. Check data folder permissions and available space.');
    default:
      return tr('本轮对话未完成。请核对工作目标、待确认操作和后台任务，避免重复提交。', 'This turn did not finish. Review the target, approvals and background jobs before sending another request.');
  }
}

function safeDetails(value: unknown, approval = false): string {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return tr('工具未返回结构化数据。', 'The tool did not return structured data.'); }
  }
  return JSON.stringify(value, (key, item: unknown) => {
    if (approval && key === 'authorizationUrl' && typeof item === 'string') {
      const url = approvalWebUrl(item);
      return url ? (url.search || url.hash ? url.origin : url.href) : '•••';
    }
    if (/secret|credential|token|password|passwd|api[_-]?key|private[_-]?key|authorization|cookie|account|email|headers/i.test(key)) return '•••';
    if (!approval && key === 'error') return item ? presentUiError(item, 'host', { sensitive: true }).diagnostics : undefined;
    if (!approval && typeof item === 'string') return safeDiagnosticText(item) ?? '•••';
    if (typeof item === 'string' && /(?:bearer\s|credential:|(?:api[ _-]?key|token|password|secret|cookie|authorization)\s*[:=]|https?:\/\/[^\s]+(?:@|\?))/i.test(item)) return '•••';
    return item;
  }, 2);
}

function approvalWebUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url;
  } catch { /* Malformed approval target: do not offer to open it. */ }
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
  let newMode: AgentMode = 'general';
  let showAdvancedTargets = false;
  const active = (): boolean => alive && !context.signal.aborted;
  const saved = context.state('conversation', 1, { sessionId: '', turnJobId: '', baseUrl: 'https://api.openai.com/v1', model: '' });
  let session: Session | undefined, turnJobId = saved.turnJobId ?? '', turnPending = Boolean(turnJobId);
  let prompt = context.state<string>('prompt', 1, ''), notice = '';
  let error: '' | UiErrorPresentation = '', keyStatusError: UiErrorPresentation | undefined;
  let pollError: UiErrorPresentation | undefined, targetError: UiErrorPresentation | undefined;
  let games: GameSummary[] = [], profiles: ProfileSummary[] = [];
  let apiKeyInput = '', apiKeyConfigured: boolean | undefined, testResult: AgentConnectionTestResult | undefined;
  let keyGeneration = 0, decisionErrorActionId = '';
  const fields: Record<string, string> = {
    baseUrl: validServiceUrl(saved.baseUrl) ? saved.baseUrl : '',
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
    else apiKeyInput = '';
    update();
  };
  const persistConfig = (): void => {
    if (!active()) return;
    context.saveState('conversation', 1, {
      sessionId: session?.sessionId ?? fields.sessionId,
      turnJobId,
      baseUrl: validServiceUrl(fields.baseUrl) ? fields.baseUrl : '',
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
      if (!active() || gameId !== fields.gameId) return;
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
    targetLoading = true; targetError = keyStatusError = undefined; update();
    const generation = keyGeneration;
    try {
      const [gamesResult, keyResult] = await Promise.allSettled([
        context.call('games.list', { pageSize: 100 }),
        context.call('agent.credentials.status', {}),
      ]);
      if (!active()) return;
      if (generation === keyGeneration) {
        if (keyResult.status === 'fulfilled') {
          apiKeyConfigured = keyResult.value.credentialConfigured;
          if (keyResult.value.credentialRef && !fields.credentialRef) fields.credentialRef = keyResult.value.credentialRef;
        } else {
          apiKeyConfigured = undefined;
          keyStatusError = presentUiError(keyResult.reason, 'host', { operation: tr('读取助手密钥状态', 'Read assistant key status'), sensitive: true });
        }
      }
      if (gamesResult.status === 'rejected') throw gamesResult.reason;
      const gamesPage = gamesResult.value;
      games = gamesPage.items;
      const hint = preferred ?? getLastUiSelection();
      const chosenGame = games.find(item => item.gameId === hint?.gameId)
        ?? games.find(item => item.gameId === fields.gameId)
        ?? games[0];
      if (chosenGame) {
        fields.gameId = chosenGame.gameId;
        if (fields.gameId !== 'game:drg') newMode = 'general';
        const chosenInst = chosenGame.installations.find(inst => inst.installationId === fields.installationId)
          ?? chosenGame.installations[0];
        fields.installationId = chosenInst?.installationId ?? '';
        fields.installationRevision = '0';
        await loadProfilesForGame(chosenGame.gameId, hint?.profileId);
      }
    } catch (cause) {
      if (active()) targetError = presentUiError(cause, 'host', { operation: tr('同步助手工作目标', 'Sync assistant target') });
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
  const refreshBindings = async (): Promise<void> => {
    const generation = loadGeneration;
    try {
      await renderBindings();
      if (active() && generation === loadGeneration && pollError) { pollError = undefined; update(); }
    } catch (cause) {
      if (active() && generation === loadGeneration) {
        pollError = describeError(cause, tr('刷新助手任务与待确认操作', 'Refresh assistant jobs and pending approvals'));
        update();
      }
    }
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
    await refreshBindings();
  };
  const describeError = (cause: unknown, operation: string): UiErrorPresentation => {
    const failure = presentUiError(cause, 'host', { operation, sensitive: true });
    if (cause instanceof ValidationError) failure.description = cause.message;
    else if (failure.code === 'SESSION_BUSY') failure.description = tr('上一轮还在运行，请刷新对话状态并检查待确认的操作。', 'The previous turn is active. Refresh the conversation and review pending approvals.');
    else if (failure.code === 'STALE_REVISION' || failure.code === 'TARGET_MISMATCH' || failure.code === 'TURN_INTERRUPTED' || failure.code?.startsWith('AGENT_')) failure.description = turnFailure(failure.code);
    else if (failure.code === 'NOT_FOUND') failure.description = tr('找不到这条会话或关联的任务。请核对会话 ID 并刷新状态，不要重复提交未确认结果的操作。', 'Conversation or linked task not found. Check the session ID and refresh. Do not repeat an operation with an unknown outcome.');
    return failure;
  };
  const sendLabel = tr('发送消息', 'Send message');
  const refreshLabel = tr('刷新对话状态', 'Refresh conversation');
  const loadLabel = tr('读取会话', 'Load conversation');
  const deleteLabel = tr('删除当前会话', 'Delete current conversation');
  const run = (operation: string, action: () => Promise<void>, approvalId = ''): void => {
    if (busy || !active()) return;
    ++loadGeneration; ++bindingsGeneration; busy = true; error = ''; notice = ''; pollError = undefined;
    decisionErrorActionId = approvalId; update();
    context.guard(async () => {
      try { await action(); }
      catch (cause) { if (active()) error = describeError(cause, operation); }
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
    if (!validated.ok) {
      error = {
        kind: 'source-credential-invalid', title: tr('保存助手密钥：格式无效', 'Save assistant key: Invalid format'),
        description: validated.message, retryable: false, diagnostics: [],
      };
      update();
      return;
    }
    keySaving = true; error = ''; notice = ''; testResult = undefined; update();
    try {
      const result = await context.call('agent.credentials.set', { secret: validated.value }, crypto.randomUUID());
      if (!active()) return;
      ++keyGeneration;
      apiKeyInput = '';
      apiKeyConfigured = result.credentialConfigured;
      keyStatusError = undefined;
      fields.credentialRef = result.credentialRef ?? '';
      notice = tr('API 密钥已安全保存到系统凭据库。', 'API key saved securely in the system credential store.');
    } catch (cause) {
      if (active()) {
        error = presentUiError(cause, 'host', { operation: tr('保存助手密钥', 'Save assistant key'), sensitive: true });
        if (error.kind === 'generic' || error.code === 'AGENT_STORAGE') error.description = tr('请检查后台连接，解锁系统凭据库并允许 MintCat 写入，再保存。', 'Check the background connection, unlock the system credential store and allow MintCat to write to it.');
      }
    } finally {
      if (active()) { keySaving = false; update(); }
    }
  };
  const clearApiKey = async (): Promise<void> => {
    if (keySaving || keyClearing) return;
    keyClearing = true; error = ''; notice = ''; testResult = undefined; update();
    try {
      await context.call('agent.credentials.clear', {}, crypto.randomUUID());
      if (!active()) return;
      ++keyGeneration;
      apiKeyConfigured = false;
      keyStatusError = undefined;
      apiKeyInput = '';
      fields.credentialRef = '';
      notice = tr('已清除已保存的 API 密钥。', 'Saved API key removed.');
    } catch (cause) {
      if (active()) {
        error = presentUiError(cause, 'host', { operation: tr('清除助手密钥', 'Remove assistant key'), sensitive: true });
        if (error.kind === 'generic' || error.code === 'AGENT_STORAGE') error.description = tr('请解锁系统凭据库并同步当前页面目标，核对密钥状态。', 'Unlock the system credential store and sync the current target to check key status.');
      }
    } finally {
      if (active()) { keyClearing = false; update(); }
    }
  };
  const configurationIssue = (): string => {
    if (!validServiceUrl(fields.baseUrl)) return tr('请使用 HTTPS 服务地址，不要包含账号、密码或查询参数。本机服务可用 HTTP。', 'Use an HTTPS URL without credentials or query parameters. HTTP is allowed for local services.');
    if (!fields.model.trim()) return tr('请输入服务商提供的模型名称。', 'Enter the model name provided by the service.');
    if (apiKeyInput.trim()) return tr('请先保存新密钥，或清空输入框继续使用已保存的设置。', 'Save the new key or clear the input to use the saved configuration.');
    return '';
  };
  const testConnection = async (): Promise<void> => {
    if (testing) return;
    const invalid = configurationIssue();
    error = ''; notice = ''; testResult = undefined;
    if (invalid) {
      error = {
        kind: 'invalid-input', title: tr('测试模型连接：设置不完整或无效', 'Test model connection: Invalid or incomplete settings'),
        description: invalid, retryable: false, diagnostics: [],
      };
      update();
      return;
    }
    testing = true; update();
    try {
      const credentialRef = fields.credentialRef.trim();
      const result = await context.call('agent.connection.test', {
        baseUrl: fields.baseUrl.trim(),
        model: fields.model.trim(),
        ...(credentialRef ? { credentialRef } : {}),
      });
      if (!active()) return;
      if (result.ok) testResult = result;
      else {
        const proxy = !result.statusCode && result.message !== '无法从本机钥匙串读取凭据，请重新保存 API Key';
        error = {
          kind: 'generic', title: tr('测试模型连接失败', 'Model connection test failed'), description: connectionTestMessage(result),
          diagnostics: result.statusCode ? [`HTTP ${result.statusCode}`] : [], retryable: true,
          ...(proxy ? { action: 'proxy', actionLabel: tr('检查代理', 'Check proxy') } : {}),
        };
      }
    } catch (cause) {
      if (active()) error = describeError(cause, tr('测试模型连接', 'Test model connection'));
    } finally {
      if (active()) { testing = false; update(); }
    }
  };
  const create = async (switchToChat = true): Promise<Session | undefined> => {
    const issue = configurationIssue();
    if (issue || !fields.gameId || !fields.profileId || !fields.installationId) {
      viewMode = 'settings';
      throw new ValidationError(issue || tr('请先在游戏设置中关联目录，在模组管理中选择配置，然后同步当前页面目标。', 'Link a game folder in Game Settings, choose a profile in Mod Library and sync the current target.'));
    }
    persistConfig();
    const credentialRef = fields.credentialRef.trim();
    const next = await context.request<Session>('agent.sessions.create', {
      ...(fields.gameId === 'game:drg' && newMode === 'drg-modding' ? { mode: newMode } : {}),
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
      const { confirmed } = await openConfirmDialog({
        title: tr('删除当前会话？', 'Delete this conversation?'),
        description: tr('当前会话记录会被删除。模型设置将保留，下一条消息会开启新对话。', 'The conversation history will be deleted. Model settings will be kept and your next message will start a new conversation.'),
        confirmText: tr('删除会话', 'Delete conversation'), cancelText: tr('取消', 'Cancel'), signal: context.signal,
      });
      if (!active() || !confirmed) return;
      await context.request('agent.sessions.delete', { sessionId: session.sessionId, expectedRevision: session.revision }, crypto.randomUUID());
      if (!active()) return;
    }
    session = undefined; fields.sessionId = ''; turnJobId = ''; turnPending = false; jobs = []; actions = [];
    newMode = 'general';
    waiting = false; unread = false; notice = '';
    persistConfig();
    await syncTargetsFromWorkbench({ gameId: fields.gameId, profileId: fields.profileId });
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
    if (current.state === 'sending' || turnPending) throw new ValidationError(tr('上一轮对话仍在运行，请刷新对话状态并检查待确认的操作。', 'The previous turn is active. Refresh the conversation and check pending approvals.'));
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
      if (accepted) {
        pollError = describeError(cause, refreshLabel);
        pollError.impact = tr('消息已提交，请刷新对话，不要重复发送。', 'The message was submitted. Refresh the conversation instead of sending it again.');
        return;
      }
      waiting = false; update();
      try { await render(await context.request<Session>('agent.sessions.get', { sessionId: current.sessionId })); }
      catch (refreshCause) { if (active()) pollError = describeError(refreshCause, refreshLabel); }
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
      content: h('details', null,
        h('summary', null, tr('核对操作目标', 'Review operation target')),
        h('pre', { style: { maxHeight: '30vh', overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } },
          safeDetails(current.target, true))),
      confirmText: tr('确认执行', 'Confirm'),
      cancelText: tr('取消', 'Cancel'),
      signal: context.signal,
    });
    if (!active() || !confirmed) return;
    await context.call('actions.approve', { actionId: current.actionId, expectedRevision: current.revision, response }, crypto.randomUUID());
    if (!active()) return;
    notice = tr(`已确认「${actionLabel(current.kind)}」`, `Confirmed “${actionLabel(current.kind)}”`);
    await refreshBindings();
  };
  const rejectAction = async (reviewed: ActionRequired): Promise<void> => {
    const current = await context.call('actions.get', { actionId: reviewed.actionId });
    if (!active()) return;
    if (current.state !== 'pending' || JSON.stringify(current) !== JSON.stringify(reviewed)) throw new ValidationError(tr('确认目标已变化，请刷新后重试。', 'The pending action changed. Refresh and try again.'));
    await context.call('actions.reject', { actionId: current.actionId, expectedRevision: current.revision, reason: tr('用户拒绝操作', 'User declined action') }, crypto.randomUUID());
    if (!active()) return;
    notice = tr('已拒绝该待确认操作。', 'Pending action declined.');
    await refreshBindings();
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
    const isThinking = !error && !pollError && !pendingApproval && (busy || turnPending || session?.state === 'sending');
    const canCompose = Boolean(session || modelConfigured) && !busy && !turnPending && !pendingApproval && !pollError && session?.state !== 'sending';
    const sendDisabled = !canCompose || !prompt.trim();
    const activeGame = games.find(item => item.gameId === fields.gameId);
    const activeProfile = profiles.find(item => item.profileId === fields.profileId);
    const installations = activeGame?.installations ?? [];
    const displayModel = (session?.configuration.model || fields.model || '').trim();
    const modding = session ? session.mode === 'drg-modding' : fields.gameId === 'game:drg' && newMode === 'drg-modding';
    const modeSelector = !session && fields.gameId === 'game:drg' ? h(Antd.Segmented<AgentMode>, {
      disabled: busy || targetLoading,
      value: newMode,
      options: [
        { value: 'general', label: tr('管理模组', 'Manage mods') },
        { value: 'drg-modding', label: tr('制作 DRG Mod', 'Create DRG mods') },
      ],
      onChange: (value: AgentMode) => { newMode = value; notice = ''; update(); },
    }) : null;
    const chatGame = session ? games.find(item => item.gameId === session?.target.gameId) : activeGame;
    const chatProfile = session ? profiles.find(item => item.profileId === session?.target.profileId) : activeProfile;
    const contextLabel = chatGame
      ? `${chatGame.displayName}${chatProfile ? ` / ${chatProfile.displayName}` : ''}`
      : tr('未选择游戏', 'No game selected');
    const pendingJobs = jobs.filter(job => !['succeeded', 'failed', 'cancelled'].includes(job.state));
    const probe = testResult ? connectionTestMessage(testResult) : undefined;
    const showEmptyHeroCta = !session?.timeline.length && !modelConfigured;
    const openSettings = (): void => { viewMode = 'settings'; error = ''; update(); };
    const refreshConversation = () => run(refreshLabel, async () => {
      if (session) await render(await context.request<Session>('agent.sessions.get', { sessionId: session.sessionId }));
    });
    const refreshAction = session ? h(Antd.Button, { size: 'small', disabled: busy, onClick: refreshConversation }, refreshLabel) : null;
    const issueAlert = (issue: UiErrorPresentation, onClose?: () => void, remedy?: typeof refreshAction) => {
      const navigate = issue.action || issue.gameDirectoryHref
        ? h(UiErrorAction, { error: issue, onNavigate: () => setOpen(false) }) : null;
      return h(UiErrorNotice, { error: issue, onClose, hideAction: Boolean(navigate),
        actions: navigate || remedy ? h(React.Fragment, null, navigate, remedy) : null });
    };
    const closeError = (): void => { error = ''; update(); };
    const alert = error ? issueAlert(error, closeError, decisionErrorActionId ? refreshAction : null) : null;
    const sessionFailure = session?.state === 'failed' && !error && !pollError && !pendingApproval
      ? issueAlert({
        ...describeError({ code: session.errorCode }, tr('获取助手回复', 'Get assistant reply')),
        description: turnFailure(session.errorCode),
      }, undefined, h(Antd.Button, { size: 'small', onClick: openSettings }, tr('检查设置', 'Review settings'))) : null;

    const headerTitle = h('div', { className: 'mintcat-agent-drawer-title' },
      h('span', { className: 'mintcat-agent-title-badge' }, h(Icons.RobotOutlined)),
      h('div', { className: 'mintcat-agent-title-meta' },
        h('div', { className: 'mintcat-agent-title-row' },
          h('span', { className: 'mintcat-agent-title-text' }, tr('Agent 助手', 'Agent assistant')),
          displayModel ? h('span', { className: 'mintcat-agent-model-pill', title: displayModel }, displayModel) : null),
        h('span', { className: 'mintcat-agent-subtitle' }, viewMode === 'settings'
          ? tr('配置模型服务与工作目标', 'Configure model service & target')
          : modding ? tr('DRG 模组制作助手 · UE 4.27', 'DRG mod author · UE 4.27')
            : tr('对话与模组管理助手', 'Chat & mod management assistant'))));
    const headerExtra = h('div', { className: 'mintcat-agent-header-actions' },
      session ? h(Antd.Tooltip, { title: tr('开启新对话', 'New conversation') },
        h(Antd.Button, {
          size: 'small',
          type: 'text',
          icon: h(Icons.PlusOutlined),
          'aria-label': tr('开启新对话', 'New conversation'),
          disabled: busy || targetLoading || pendingApproval || turnPending || !!pollError,
          onClick: () => run(deleteLabel, resetSession),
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
            if (viewMode === 'chat') apiKeyInput = '';
            error = '';
            update();
          },
        })));

    const renderSettingsView = () => h('div', { className: 'mintcat-agent-settings-view' },
      alert,
      notice ? h(Antd.Alert, { type: 'success', showIcon: true, closable: true, onClose: () => { notice = ''; update(); }, title: notice }) : null,
      h('section', { className: 'mintcat-agent-settings-card' },
        h('div', { className: 'mintcat-agent-settings-card-head' },
          h('strong', null, tr('模型服务', 'Model service')),
          keyStatusError || targetLoading && apiKeyConfigured === undefined ? null : apiKeyConfigured
            ? h(Antd.Tag, { color: 'success', style: { marginInlineEnd: 0 } }, tr('API 密钥已保存', 'API key saved'))
            : h(Antd.Tag, { style: { marginInlineEnd: 0 } }, apiKeyConfigured === undefined
              ? tr('无法读取密钥状态，请同步目标', 'Key status unavailable. Sync target.')
              : tr('未保存 API 密钥', 'No API key saved'))),
        keyStatusError ? issueAlert(keyStatusError, undefined, h(Antd.Button, {
          size: 'small', disabled: targetLoading || busy || keySaving || keyClearing,
          onClick: () => context.guard(() => syncTargetsFromWorkbench())(),
        }, tr('重新读取密钥状态', 'Reload key status'))) : null,
        h(Antd.Form, { layout: 'vertical', className: 'mintcat-agent-form' },
          h(Antd.Form.Item, { label: tr('OpenAI 兼容服务地址', 'OpenAI-compatible service URL') },
            h(Antd.Input, {
              size: 'small',
              value: fields.baseUrl,
              placeholder: 'https://api.openai.com/v1',
              disabled: busy || testing,
              onChange: (event: { target: { value: string } }) => { fields.baseUrl = event.target.value; error = ''; testResult = undefined; persistConfig(); update(); },
            })),
          h(Antd.Form.Item, { label: tr('模型名称', 'Model name') },
            h(Antd.Input, {
              size: 'small',
              value: fields.model,
              placeholder: 'gpt-4o-mini / deepseek-chat / claude-sonnet-4-6',
              disabled: busy || testing,
              onChange: (event: { target: { value: string } }) => { fields.model = event.target.value; error = ''; testResult = undefined; persistConfig(); update(); },
            })),
          h(Antd.Form.Item, { label: tr('API 密钥（保存在系统凭据库）', 'API key (saved in system credential store)') },
            h(Antd.Space.Compact, { style: { width: '100%' } },
              h(Antd.Input.Password, {
                size: 'small',
                value: apiKeyInput,
                placeholder: apiKeyConfigured ? tr('已保存，输入新密钥可替换', 'Saved. Enter a new key to replace') : tr('粘贴 sk-... API 密钥', 'Paste your sk-... API key'),
                autoComplete: 'off',
                disabled: busy || testing || keySaving || keyClearing,
                visibilityToggle: false,
                onChange: (event: { target: { value: string } }) => { apiKeyInput = event.target.value; error = ''; testResult = undefined; notice = ''; update(); },
              }),
              h(Antd.Button, { size: 'small', type: 'primary', className: 'glass-primary-action', loading: keySaving, disabled: busy || keyClearing || !apiKeyInput.trim(), onClick: () => context.guard(saveApiKey)() }, tr('保存', 'Save')),
              apiKeyConfigured ? h(Antd.Button, { size: 'small', danger: true, loading: keyClearing, disabled: busy || testing || keySaving, onClick: () => context.guard(clearApiKey)() }, tr('清除', 'Clear')) : null)),
          probe && !error ? h(Antd.Alert, { type: 'success', showIcon: true, style: { marginBottom: 10 }, title: probe }) : null,
          h('div', { className: 'mintcat-agent-settings-card-foot' },
            h(Antd.Button, {
              size: 'small',
              icon: h(Icons.ApiOutlined),
              loading: testing,
              disabled: busy || testing || keySaving || keyClearing || !modelConfigured,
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
        targetError && !error ? issueAlert(targetError) : !targetLoading && (!fields.gameId || !fields.installationId || !fields.profileId)
          ? h(Antd.Button, {
            type: 'link', onClick: () => { setOpen(false); navigateUi(fields.installationId ? 'home' : 'settings'); },
          }, fields.installationId ? tr('选择目标配置', 'Choose a profile') : tr('关联游戏目录', 'Link game folder')) : null,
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
                  if (value !== 'game:drg') newMode = 'general';
                  const chosen = games.find(g => g.gameId === value);
                  fields.installationId = chosen?.installations[0]?.installationId ?? '';
                  fields.installationRevision = '0';
                  fields.profileId = ''; profiles = []; targetError = undefined;
                  run(tr('读取游戏配置', 'Load game profiles'), () => loadProfilesForGame(value));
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
            h(Antd.Button, { size: 'small', disabled: busy || !fields.sessionId.trim(), onClick: () => run(loadLabel, () => load(true)) }, tr('读取会话', 'Load'))),
          h('div', { className: 'mintcat-agent-fields' },
            ...advancedLabels.map(([key, label, numeric]) => h(Antd.Form.Item, { key, label, style: { marginBottom: 6 } },
              h(Antd.Input, {
                size: 'small',
                value: fields[key],
                type: numeric ? 'number' : key === 'credentialRef' ? 'password' : 'text',
                autoComplete: 'off',
                min: numeric ? 0 : undefined,
                disabled: busy,
                onChange: (event: { target: { value: string } }) => { fields[key] = event.target.value; update(); },
              })))),
          session ? h(Antd.Button, {
            size: 'small',
            danger: true,
            icon: h(Icons.DeleteOutlined),
            disabled: busy || turnPending || pendingApproval || !!pollError,
            onClick: () => run(deleteLabel, resetSession),
          }, tr('删除当前会话', 'Delete current session')) : null)),
      h('div', { className: 'mintcat-agent-settings-footer' },
        modeSelector,
        session ? h('p', null, tr('模型和目标的更改只应用于新对话。要使用新的设置，请点顶部的「开启新对话」。', 'Model and target changes apply only to a new conversation. Select New conversation at the top to use them.')) : null,
        h(Antd.Button, {
          type: 'primary',
          className: 'glass-primary-action',
          block: true,
          disabled: busy || keySaving || keyClearing || targetLoading || testing,
          onClick: () => {
            if (!session && modelConfigured) {
              run(tr('创建助手会话', 'Create conversation'), async () => { await create(true); });
            } else {
              apiKeyInput = '';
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
          modding ? h(Antd.Button, {
            size: 'small', type: 'text', icon: h(Icons.FolderOpenOutlined), disabled: busy || turnPending,
            onClick: () => run(tr('定位制作工作区', 'Locate workspace'), async () => {
              const { root } = await context.call('drg.workspace', { limit: 1 });
              notice = tr(`制作工作区（首次写入时创建）：${root}`, `Workspace (created on first write): ${root}`);
            }),
          }, tr('工作区', 'Workspace')) : null,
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
              onClick: refreshConversation,
            })) : null)),
      h('div', { className: 'mintcat-agent-message-list' },
        !session?.timeline.length ? h('div', { className: 'mintcat-agent-empty' },
          h('div', { className: 'mintcat-agent-empty-orb' }, h(Icons.RobotOutlined)),
          modeSelector,
          h('div', { className: 'mintcat-agent-empty-title' }, modelConfigured
            ? modding ? tr('想改动哪个资产？', 'What would you like to change?') : tr('有什么可以帮你？', 'How can I help?')
            : tr('先配置模型，开始对话', 'Configure a model to get started')),
          h('div', { className: 'mintcat-agent-empty-desc' }, modelConfigured
            ? modding
              ? tr('从游戏主包或工作区查找资产，分析蓝图、另存修改并生成 PAK。文件名和检查结果会发送给所选模型。不会安装到游戏。', 'Find assets in the game PAK or workspace, inspect Blueprints, save edits and build a PAK. Filenames and inspection results go to the selected model. Nothing is installed.')
              : tr('直接提问即可自动开始对话；我可以帮你整理模组、排查冲突和搜索在线模组。', 'Ask anything below to start chatting. I can organize mods, check conflicts, and search online catalogs.')
            : tr('填写任意 OpenAI 兼容服务地址和 API 密钥（加密保存在系统凭据库）即可开始使用。', 'Add any OpenAI-compatible service URL and API key (stored securely in the system credential store).')),
          modelConfigured
            ? h('div', { className: 'mintcat-agent-suggestions' }, ...(modding ? MODDING_PROMPTS : QUICK_PROMPTS).map(item =>
              h('button', {
                key: item.label,
                type: 'button',
                className: 'mintcat-agent-suggestion-chip',
                disabled: !canCompose,
                onClick: () => run(sendLabel, () => send(item.text)),
              }, h(Icons.ThunderboltOutlined), h('span', null, item.label))))
            : h(Antd.Button, {
              type: 'primary',
              className: 'glass-primary-action',
              icon: h(Icons.SettingOutlined),
              onClick: openSettings,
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
                h('pre', { className: 'mintcat-agent-tool-output' }, safeDetails(item.content)));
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
                  h('pre', { className: 'mintcat-agent-tool-output' }, safeDetails(item.content))))));
          }
          const { item } = segment;
          if (item.role === 'error') {
            if (session?.state === 'failed' && item === session.timeline[session.timeline.length - 1]) return null;
            return h('div', { key: item.id, className: 'mintcat-agent-message-error' }, tr('此轮对话未完成。', 'This turn did not finish.'));
          }
          return h('div', { key: item.id, className: `mintcat-agent-message mintcat-agent-message-${item.role}` },
            item.role !== 'user' ? h('div', { className: 'mintcat-agent-message-icon' }, h(Icons.RobotOutlined)) : null,
            h('div', { className: 'mintcat-agent-message-body' },
              h('div', { className: 'mintcat-agent-message-text' }, item.content)));
        }),
        ...actions.map(action => {
          const url = action.kind === 'browser-authorization' || action.kind === 'browser-download'
            ? approvalWebUrl(action.target?.authorizationUrl) : undefined;
          return h(Antd.Card, {
            key: action.actionId,
            size: 'small',
            className: 'mintcat-agent-confirmation',
            title: tr('需要确认的操作', 'Action needs confirmation'),
            extra: h(Antd.Tag, { color: action.state === 'pending' ? 'warning' : undefined }, approvalStateLabels[action.state] ?? action.state),
          },
          h(Antd.Typography.Text, { strong: true }, actionLabel(action.kind)),
          h('details', { style: { marginTop: 6 } },
            h('summary', null, tr('查看详情（JSON）', 'View details (JSON)')),
            h('pre', null, safeDetails({ actionId: action.actionId, kind: action.kind, target: action.target }, true))),
          decisionErrorActionId === action.actionId ? alert : null,
          action.state === 'pending' ? h('div', { style: { marginTop: 8 } },
            url ? h(Antd.Button, {
              type: 'link', disabled: busy, style: { height: 'auto', whiteSpace: 'normal', overflowWrap: 'anywhere' },
              onClick: () => run(tr('打开授权页面', 'Open authorization page'), async () => {
                const current = await context.call('actions.get', { actionId: action.actionId });
                if (!active()) return;
                if (current.state !== 'pending' || JSON.stringify(current) !== JSON.stringify(action)) {
                  throw new ValidationError(tr('授权目标已变化。请刷新对话，核对最新授权操作。', 'The authorization target changed. Refresh the conversation and check the latest request.'));
                }
                try { await openExternalUrl(url.href); }
                catch { throw new ValidationError(tr('无法打开浏览器。请检查系统默认浏览器，再打开授权页面。', 'Could not open the browser. Check the default browser and try opening the authorization page again.')); }
              }, action.actionId),
            }, tr(`打开授权页面（${url.hostname}）`, `Open authorization page (${url.hostname})`)) : null,
            needsCustomResponse(action) ? h(Antd.Input.TextArea, {
              value: responses[action.actionId],
              'aria-label': tr('确认参数', 'Confirmation payload'),
              disabled: busy,
              onChange: (event: { target: { value: string } }) => { responses[action.actionId] = event.target.value; update(); },
              autoSize: { minRows: 2, maxRows: 6 },
              style: { marginBottom: 8 },
            }) : null,
            h(Antd.Space, { size: 8, wrap: true },
              h(Antd.Button, { type: 'primary', className: 'glass-primary-action', icon: h(Icons.CheckOutlined), disabled: busy, onClick: () => run(tr(`确认：${actionLabel(action.kind)}`, `Confirm: ${actionLabel(action.kind)}`), () => approve(action), action.actionId) }, tr('确认执行', 'Confirm')),
              h(Antd.Button, { disabled: busy, onClick: () => run(tr(`拒绝：${actionLabel(action.kind)}`, `Decline: ${actionLabel(action.kind)}`), () => rejectAction(action), action.actionId) }, tr('拒绝', 'Decline')))) : null);
        }),
        (actions.some(action => action.actionId === decisionErrorActionId) ? null : alert)
          ?? (pollError ? issueAlert(pollError, undefined, refreshAction) : sessionFailure ?? (targetError ? issueAlert(targetError) : null)),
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
              job.error && !(job.jobId === turnJobId && session?.state === 'failed') ? issueAlert(describeError(job.error, toolLabel(job.command))) : null,
              h('pre', null, safeDetails({ jobId: job.jobId, state: job.state, command: job.command, result: job.result })))))) : null,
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
            onPressEnter: (event: { key: string; shiftKey: boolean; nativeEvent: KeyboardEvent; preventDefault(): void }) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); if (!sendDisabled) run(sendLabel, () => send()); }
            },
          }),
          h('div', { className: 'mintcat-agent-composer-footer' },
            !showEmptyHeroCta ? h('button', {
              type: 'button',
              className: 'mintcat-agent-composer-model-btn',
              onClick: openSettings,
            }, h(Icons.SlidersOutlined), h('span', null, displayModel || tr('配置模型', 'Configure model'))) : null,
            h('span', { className: 'mintcat-agent-composer-hint' }, '↵ ' + tr('发送', 'Send')),
            h(Antd.Button, {
              type: 'primary',
              size: 'small',
              className: 'glass-primary-action mintcat-agent-send-btn',
              icon: h(Icons.SendOutlined),
              disabled: sendDisabled,
              onClick: () => run(sendLabel, () => send()),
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
  if (saved.sessionId) run(loadLabel, () => load(true));
  const poll = context.interval(async () => {
    if (busy || !session || !active()) return;
    const current = session.sessionId, generation = ++loadGeneration;
    try {
      const next = await context.request<Session>('agent.sessions.get', { sessionId: current });
      if (active() && generation === loadGeneration && session?.sessionId === current) {
        await render(next);
      }
    } catch (cause) { if (active() && generation === loadGeneration) { pollError = describeError(cause, refreshLabel); update(); } }
  }, 2000);
  return {
    setOpen,
    dispose() {
      persistPrompt(); persistConfig(); alive = false; ++loadGeneration; ++bindingsGeneration;
      apiKeyInput = '';
      drawerOpen = false; waiting = false; unread = false; publishIndicator();
      selectionSub(); poll.dispose(); context.dirty(false); view.dispose();
    },
  };
}
