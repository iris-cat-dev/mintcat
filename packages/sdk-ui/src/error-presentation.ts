import { COMMAND_SPECS } from '@mintcat/sdk-ts';
import { createDiagnosticExportControl, safeDiagnosticText } from './diagnostic-export';
import { navigateUi } from './react-view';
import { tr } from './language';
import { copyTextToClipboard } from './source-auth';
import { downloadProblem, installProblem } from './task-errors';

export type UiErrorContext = 'search' | 'bindings' | 'add' | 'host';
export type UiErrorKind =
  | 'source-unauthorized'
  | 'source-credential-invalid'
  | 'source-configuration'
  | 'source-rate-limited'
  | 'source-not-found'
  | 'source-interaction-required'
  | 'source-invalid-response'
  | 'source-network'
  | 'source-unavailable'
  | 'cloud-prerequisite'
  | 'game-not-enrolled'
  | 'game-running'
  | 'game-directory'
  | 'profile-not-found'
  | 'resource-busy'
  | 'permission-denied'
  | 'insufficient-space'
  | 'cache-directory'
  | 'file-busy'
  | 'invalid-input'
  | 'job-not-found'
  | 'approval-required'
  | 'recovery-required'
  | 'daemon-unavailable'
  | 'download-integrity'
  | 'download-failed'
  | 'install-mod'
  | 'install-failed'
  | 'generic';
export interface UiErrorOptions {
  /** Localized action label, never a raw API method or exception. */
  operation?: string;
  modName?: string;
  impact?: string;
  sensitive?: boolean;
}
export interface UiErrorPresentation {
  kind: UiErrorKind;
  title: string;
  description: string;
  impact?: string;
  failedMod?: FailedModDetail;
  retryable: boolean;
  code?: string;
  action?: 'storage' | 'downloads' | 'proxy' | 'settings' | 'cloud' | 'diagnostics' | 'home' | 'local' | 'search';
  actionLabel?: string;
  volume?: string;
  gameDirectoryHref?: string;
  diagnostics: readonly string[];
}
interface ErrorPayload { code: string; messageKey: string; requestId?: string; details?: Record<string, unknown>; retryable?: boolean }
function record(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null; }
function payload(value: unknown, depth = 0): ErrorPayload | undefined {
  if (depth > 3) return undefined;
  if (typeof value === 'string') {
    try { return payload(JSON.parse(value) as unknown, depth + 1); } catch { return undefined; }
  }
  if (!record(value)) return undefined;
  if (typeof value.code === 'string') {
    return { code: value.code, messageKey: typeof value.messageKey === 'string' ? value.messageKey : '', requestId: typeof value.requestId === 'string' ? value.requestId : undefined,
      details: record(value.details) ? value.details : undefined, retryable: typeof value.retryable === 'boolean' ? value.retryable : undefined };
  }
  return payload(value.appError, depth + 1) ?? payload(value.error, depth + 1) ?? payload(value.message, depth + 1);
}
interface FailedModDetail {
  displayName: string;
  profileModId?: string;
  modId?: string;
}
function cleanLabel(value: string): string {
  const name = value.replace(/[\r\n\t]+/g, ' ').trim();
  // Bracketed mod tags are ordinary names, not serialized diagnostic arrays.
  const tag = /^\[[\w \-\u3400-\u9fff]{1,32}\]\s*(?=\S)/u.exec(name)?.[0];
  return safeDiagnosticText(tag ? name.slice(tag.length) : name) && (!tag || safeDiagnosticText(tag.slice(1)))
    ? name.slice(0, 160) : '';
}
function failedModFromDetails(details?: Record<string, unknown>): FailedModDetail | undefined {
  const raw = details?.failedMod;
  if (!record(raw) || typeof raw.displayName !== 'string') return undefined;
  const displayName = cleanLabel(raw.displayName);
  if (!displayName) return undefined;
  return {
    displayName,
    profileModId: safeId(raw.profileModId),
    modId: safeId(raw.modId),
  };
}
function safeId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\p{L}\p{N}_.:-]{1,160}$/u.test(value) ? safeDiagnosticText(value) : undefined;
}
function identifier(value: string): string { return safeId(value) ?? tr('[标识已隐藏]', '[identifier hidden]'); }

function knownErrorCode(code: string): boolean {
  return code === 'TARGET_MISMATCH' || COMMAND_SPECS.some(spec => (spec.errorCodes as readonly string[]).includes(code));
}

const stageLabels: Readonly<Record<string, string>> = {
  download: tr('下载', 'Download'),
  pack: tr('打包', 'Packaging'),
  install: tr('安装', 'Installation'),
  uninstall: tr('卸载', 'Uninstall'),
  backup: tr('备份', 'Backup'),
  restore: tr('恢复', 'Restore'),
  migration: tr('搬迁缓存', 'Cache migration'),
  cleanup: tr('清理缓存', 'Clean up cache'),
  database: tr('写入数据库', 'Database write'),
};
function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) { bytes /= 1024; index++; }
  return `${bytes.toFixed(index && bytes < 100 ? 1 : 0)} ${units[index]}`;
}

function storageFailure(key: string, reason: string, text: string, details?: Record<string, unknown>): UiErrorPresentation | undefined {
  const stage = typeof details?.stage === 'string' && Object.prototype.hasOwnProperty.call(stageLabels, details.stage) ? details.stage
    : key === 'download.failed' ? 'download' : undefined;
  const stageName = stage && stageLabels[stage];
  const rawVolume = typeof details?.volume === 'string' ? details.volume : '';
  const volume = /^[a-z]:[\\/]?$/i.test(rawVolume) ? rawVolume.slice(0, 2).toUpperCase()
    : /^(?:\/|dev:\d+)$/.test(rawVolume) ? rawVolume : undefined;
  const drive = volume?.endsWith(':') ? tr(`${volume[0]} 盘`, `drive ${volume}`) : volume;
  const location = drive ?? tr('目标磁盘', 'the destination drive');
  const prefix = stageName ? tr(`${stageName}：`, `${stageName}: `) : '';
  const diagnostics: string[] = [];
  if (stage) diagnostics.push(`stage: ${stage}`);
  if (volume) diagnostics.push(`volume: ${volume}`);
  if (Number.isInteger(details?.osError)) diagnostics.push(`osError: ${details?.osError}`);
  const base = { diagnostics, volume, retryable: false };
  if (/cache_directory_changed|cache directory changed; restart MintCat before building/i.test(text)) {
    return { ...base, kind: 'cache-directory',
      title: tr('缓存目录已更改', 'Cache folder changed'),
      description: tr('请完全退出 MintCat（包括托盘）并重新打开，再继续打包，避免写入旧位置。', 'Quit MintCat completely, including the system tray, then reopen it before packaging to avoid writing to the old folder.') };
  }
  const selectFolder = /no writable (?:non-system )?cache directory|cache_location_required/i.test(text);
  if (selectFolder) {
    return { ...base, kind: 'cache-directory', action: 'storage',
      title: tr('需要选择缓存目录', 'Choose a cache folder'),
      description: tr('找不到可写的缓存目录。请在存储空间选择有写入权限且空间充足的文件夹，保存后再继续。', 'No writable cache folder was found. In Storage, choose a writable folder with enough space, save it and continue.') };
  }

  // Structured reasons win. Only fall back to OS codes and old transaction
  // messages when the writer did not identify a more specific cause.
  const structured = /^(?:file_busy|permission_denied|path_not_found|read_only|quota_exceeded|insufficient_space|io_error)$/.test(reason);
  if (structured) text = reason;
  const os = structured ? '' : String(details?.osError ?? /(?:os error|errno|winerror)\s*[:=]?\s*(\d+)\b/i.exec(text)?.[1] ?? '');
  const unix = volume?.startsWith('dev:') || /\berrno\b/i.test(text);
  const windows = volume?.endsWith(':') || /\bwinerror\b/i.test(text);
  const legacy = /insufficient free space: need (\d+) bytes, have (\d+)/i.exec(text);
  const quota = /quota_exceeded|\bEDQUOT\b|disk quota exceeded|磁盘配额不足/i.test(text) || os === '1295' || (!windows && os === '122');
  const database = stage === 'database' || /SQLITE_FULL|database or disk is full/i.test(text);
  const full = quota || /insufficient_space|disk_full|SQLITE_FULL|database or disk is full/i.test(text)
    || /ENOSPC|EDQUOT|no space left on device|disk (?:is )?full|insufficient (?:disk |free )?space|not enough space on the disk|磁盘空间不足|设备上没有空间/i.test(text)
    || os === '112' || (!unix && os === '39') || (!windows && os === '28');
  if (full) {
    const byteCount = (value: unknown): number | undefined =>
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    const required = byteCount(details?.requiredBytes ?? Number(legacy?.[1]));
    const available = byteCount(details?.availableBytes ?? Number(legacy?.[2]));
    const missing = required !== undefined && available !== undefined && required > available ? required - available : undefined;
    const amounts: string[] = [];
    if (required !== undefined) {
      amounts.push(tr(`需要 ${formatBytes(required)}`, `${formatBytes(required)} needed`));
      diagnostics.push(`requiredBytes: ${required}`);
    }
    if (available !== undefined) {
      amounts.push(tr(`当前可用 ${formatBytes(available)}`, `${formatBytes(available)} available`));
      diagnostics.push(`availableBytes: ${available}`);
    }
    const summary = amounts.length ? amounts.join(tr('，', ', ')) + tr('。', '. ') : '';
    const title = database && !volume ? tr('数据库或所在磁盘已满', 'Database or disk full')
      : quota ? tr(`${location}配额已用尽`, `Quota exceeded on ${location}`)
      : tr(`${location}空间不足`, `Not enough space on ${location}`);
    const fix = quota
      ? tr('检查当前账户的磁盘配额，释放该账户占用的空间或选择其他可写位置。', 'Check the disk quota for this account. Free space used by this account or choose another writable location.')
      : database && !volume
      ? tr('检查数据目录所在磁盘的可用空间和数据库大小限制，不要删除数据库。', 'Check free space on the data drive and the database size limit. Do not delete the database.')
      : tr(`请清理${drive ? ` ${drive}` : location}，刷新可用空间后再继续。`, `Free space on ${location}, refresh the free space reading, then continue.`);
    return { ...base, kind: 'insufficient-space', action: 'storage',
      actionLabel: drive ? tr(`查看 ${drive}可清理文件`, `Review files on ${drive}`) : undefined,
      title: prefix + title + (missing ? tr(`，还差 ${formatBytes(missing)}`, ` — ${formatBytes(missing)} more needed`) : ''),
      description: summary + fix };
  }
  if (/file_busy|sharing_violation|EBUSY|ETXTBSY|sharing violation|being used by another process|file is locked|device or resource busy|另一个程序正在使用|文件被占用/i.test(text)
    || (!windows && ['16', '26'].includes(os)) || (!unix && ['32', '33'].includes(os))) {
    return { ...base, kind: 'file-busy', title: prefix + tr('文件正被占用', 'File in use'),
      description: tr('请退出目标游戏，关闭正在打开该文件的程序。确认没有其他安装或备份任务正在写入后再继续。', 'Exit the target game and close any app using the file. Check for active installs or backups before continuing.') };
  }
  const cache = key === 'settings.cache_directory';
  const cacheWrite = cache || stage === 'download' || stage === 'pack' || stage === 'migration';
  const readOnly = /read_only|EROFS|read-only file system|只读文件系统/i.test(text) || (!unix && os === '19') || (!windows && os === '30');
  if (readOnly || reason === 'permission_denied' || key === 'storage.permission_denied' || /EACCES|EPERM|permission denied|access (?:is )?denied|拒绝访问|权限不够/i.test(text)
    || (!unix && os === '5') || (!windows && os === '13')) {
    return { ...base, kind: 'permission-denied', action: cacheWrite ? 'storage' : undefined,
      title: prefix + (readOnly ? tr('目标位置为只读', 'Destination is read-only') : tr('没有文件读写权限', 'File access denied')),
      description: cacheWrite
        ? tr('检查缓存目录的读写权限，或在存储空间选择可写的文件夹。', 'Check the cache folder permissions, or choose a writable folder in Storage.')
        : tr(`请检查${drive ?? ''}目标文件夹的读写权限，或改选当前账户可写的文件夹。`, `Check your account’s read and write access to the destination folder${drive ? ` on ${drive}` : ''}, or choose a writable folder.`) };
  }
  if (cache || key === 'interaction.selection' || key === 'mods.export.path' || /path_not_found|invalid_path|ENOENT|ENOTDIR|ENAMETOOLONG|no such file or directory|cannot find the (?:file|path)|invalid path|path (?:is )?(?:empty|required|invalid)|找不到指定的(?:文件|路径)|路径(?:无效|不合法|不能为空)/i.test(text)
    || os === '2' || (!unix && ['3', '123', '206'].includes(os))) {
    return { ...base, kind: cache ? 'cache-directory' : 'invalid-input', action: cache ? 'storage' : undefined,
      title: prefix + tr('路径无效或文件已移动', 'Invalid path or missing file'),
      description: cache
        ? tr('在存储空间重新选择可写的本地文件夹，确认磁盘已连接。', 'In Storage, choose a writable local folder and check that the drive is connected.')
        : tr('确认磁盘已连接，用“浏览”重新选择现有文件或目录。本地模组已移动时，请重新导入或暂时禁用。', 'Check that the drive is connected and browse to an existing file or folder. Reimport or disable local mods that have moved.') };
  }
  if (/\bio_error\b|\bEIO\b|input\/output error|I\/O device error/i.test(text)) {
    return { ...base, kind: 'generic', action: cacheWrite ? 'storage' : 'diagnostics',
      title: prefix + tr('文件读写失败', 'File read or write failed'),
      description: tr(`请检查${location}是否仍连接、能否正常读写。先核对任务状态，保留未完成的文件以便恢复。`, `Check that ${location} is connected and readable and writable. Check task status and keep unfinished files for recovery.`) };
  }
  return undefined;
}
const safeReasons: Readonly<Record<string, string>> = {
  credential_missing_or_invalid: tr('缺少有效来源凭据或凭据失效', 'Source credential missing or invalid'),
  credential_empty: tr('凭据内容为空', 'Credential is empty'),
  credential_invalid_format: tr('凭据包含空白或无效字符', 'Credential contains whitespace or invalid characters'),
  credential_vault_unavailable: tr('系统凭据库不可用', 'System credential store unavailable'),
  'source snapshot identity mismatch': tr('应用或游戏支持插件版本已更新，旧任务的快照版本不再匹配', 'The app or game support plugin was updated and the old task snapshot no longer matches'),
};
const actionLabels = {
  storage: tr('查看存储空间', 'Open Storage'),
  downloads: tr('打开任务中心', 'Open Task Center'),
  proxy: tr('网络来源', 'Network & sources'),
  settings: tr('打开设置', 'Open Settings'),
  cloud: tr('查看备份恢复', 'Open Backup & Restore'),
  diagnostics: tr('诊断与恢复', 'Diagnostics & recovery'),
  home: tr('打开模组管理', 'Open Mod Library'),
  search: tr('查找在线模组', 'Find online mods'),
  local: tr('导入本地模组', 'Import local mods'),
};

function operationLabel(details: ErrorPayload['details'], code: string, key: string, requested?: string): string | undefined {
  const operation = details?.operation;
  if (typeof operation === 'string' && Object.prototype.hasOwnProperty.call(stageLabels, operation)) return stageLabels[operation];
  if (key === 'download.failed' || code === 'TRANSFER_FAILED' || code === 'CHECKSUM_MISMATCH' || code === 'SIZE_MISMATCH') return stageLabels.download;
  if (requested) return requested;
  if (typeof details?.stage === 'string' && Object.prototype.hasOwnProperty.call(stageLabels, details.stage)) return stageLabels[details.stage];
  if (code === 'INSTALL_FAILED') return stageLabels.install;
  if (code === 'PACK_FAILED') return stageLabels.pack;
  if (code === 'UNINSTALL_FAILED') return stageLabels.uninstall;
  return undefined;
}

function impactFor(outcome: unknown): string | undefined {
  switch (outcome) {
    case 'profile_unchanged': return tr('本次下载没有更改配置中的模组版本。', 'This download did not change mod versions in the profile.');
    case 'game_unchanged': return tr('本次操作没有写入游戏目录。', 'This operation did not write to the game folder.');
    case 'rolled_back': return tr('已撤销本次写入，游戏文件已恢复到操作前的状态。', 'This write was rolled back. Game files are back to their previous state.');
    case 'unknown': return tr('尚不能确认哪些更改已生效，请先核对任务状态，不要重复提交。', 'Changes are not confirmed. Check the task status before submitting again.');
  }
}

// Only function names and positions survive. A WebView stack can contain the
// entire URL (including tokens), a local path, or an arbitrary exception string.
function safeFrames(stack: unknown): string[] {
  if (typeof stack !== 'string') return [];
  const frames: string[] = [];
  for (const line of stack.slice(0, 8192).split('\n')) {
    const match = /^\s*at (?:async )?([\w.$]{1,100}) \(.+:(\d{1,7}):(\d{1,7})\)\s*$/.exec(line);
    if (match && safeDiagnosticText(match[1])) frames.push(`at ${match[1]} (…:${match[2]}:${match[3]})`);
    if (frames.length === 8) break;
  }
  return frames;
}

export function presentUiError(cause: unknown, context: UiErrorContext = 'host', options: UiErrorOptions = {}): UiErrorPresentation {
  const failure = payload(cause);
  const ordinary = typeof cause === 'string' ? cause : record(cause) && typeof cause.message === 'string' ? cause.message : '';
  // Some native control commands reject as CODE: message.key rather than AppError.
  const native = /^([A-Z][A-Z0-9_]+)(?::\s*([\w.]+))?$/.exec(ordinary);
  const code = failure?.code ?? native?.[1] ?? '';
  // A credential may itself look like a native CODE or arrive in a provider's "code" field.
  const diagnosticCode = failure && knownErrorCode(code) ? code : !options.sensitive && code ? identifier(code) : undefined;
  const reason = typeof failure?.details?.reason === 'string' ? failure.details.reason : '';
  const details = failure?.details;
  const oversizedWorkerFrame = code === 'INSTALL_FAILED' && reason === 'worker_frame_too_large';
  const legacyMod = code === 'INSTALL_FAILED' && /Mod install failed: ([^\r\n]+?): Failed to process pak for mod: \1: /.exec(reason);
  const name = cleanLabel((legacyMod && legacyMod[1]) || options.modName || '');
  const failedMod = options.sensitive ? undefined : failedModFromDetails(details) ?? (name ? { displayName: name } : undefined);
  const key = failure?.messageKey ?? native?.[2] ?? '';
  const message = oversizedWorkerFrame ? '' : typeof details?.message === 'string' ? details.message
    : (failure && (isUserFacingError(cause) || payload(ordinary))) || ordinary === key ? '' : ordinary;
  const operation = operationLabel(details, code, key, options.operation);
  const download = downloadProblem(code, reason, message, details?.httpStatus);
  const text = `${code} ${key} ${reason} ${message}`;
  const nested = code === 'RECOVERY_REQUIRED' && record(failure?.details?.cause) ? failure.details.cause : undefined;
  const storage = nested && typeof nested.reason === 'string'
    ? storageFailure(key, nested.reason, nested.reason, nested)
    : storageFailure(key, reason, text, failure?.details);
  const safeReason = Object.prototype.hasOwnProperty.call(safeReasons, reason) ? safeReasons[reason] : options.sensitive ? undefined : safeDiagnosticText(reason);
  const safeMessage = options.sensitive ? undefined : safeDiagnosticText(message);
  let kind: UiErrorKind = 'generic';
  let title = tr('操作未完成', 'Could not complete the operation');
  let description = tr('未收到具体原因。请在「诊断与恢复」中点「状态」检查后台连接。如果刚刚提交了任务，先核对结果，避免重复操作。', 'No specific cause was reported. Check Status in Diagnostics & recovery. If you just submitted a task, check the outcome before submitting again.');
  let action: UiErrorPresentation['action'];
  let actionLabel: string | undefined;
  let volume: string | undefined;
  let retryable = failure?.retryable ?? true;
  let gameDirectoryHref: string | undefined;
  if (!failure && isUserFacingError(cause) && safeMessage) {
    description = safeMessage;
    action = cause.action;
    retryable = false;
  } else if (oversizedWorkerFrame) {
    ({ kind, title, description, retryable, action } = installProblem(reason));
  } else if (key === 'jobs.not_found') {
    kind = 'job-not-found';
    title = tr('后台找不到此任务', 'Task not found');
    description = tr('请先核对实际文件和配置。确认不再需要跟踪后，可移除此任务的本地记录，不会删除文件。', 'Check the files and profile first. If tracking is no longer needed, dismiss the local record. This does not delete files.');
    retryable = false;
  } else if (key === 'storage.inspection') {
    kind = 'recovery-required';
    title = tr('无法核实清理范围', 'Could not verify which files can be removed');
    description = tr('请连接原磁盘，完成未决安装或恢复后，刷新存储空间。', 'Reconnect the original drive and complete pending installations or recovery, then refresh Storage.');
    action = 'storage';
    retryable = false;
  } else if (code === 'RECOVERY_REQUIRED' || key === 'source.frozen_configuration_unavailable') {
    kind = 'recovery-required';
    const stale = key === 'source.frozen_configuration_unavailable' || /snapshot identity mismatch/i.test(reason);
    action = stale ? 'downloads' : key.startsWith('backup.') ? 'cloud' : 'diagnostics';
    title = stale ? tr('旧版未完成任务已失效', 'An unfinished task can no longer resume') : tr('任务需要恢复', 'Task needs recovery');
    description = stale
      ? tr('旧任务使用的来源或插件版本已变化。请在「任务中心」核对任务和现有文件，确认没有未完成的写入再开始新任务。', 'The source or plugin used by this task has changed. Check the task and existing files in Task Center. Confirm no writes are pending before starting a new task.')
      : tr('请保留任务记录，查看恢复状态并完成恢复。结果未确认前，不要删除文件或重复提交。', 'Keep the task record, check its recovery status and finish recovery. Do not delete files or resubmit while the outcome is unknown.');
    if (storage) {
      description = tr(`${storage.title}。${storage.description}${description}`, `${storage.title}. ${storage.description} ${description}`);
      volume = storage.volume;
    }
    retryable = false;
  } else if (/data directory lock|another daemon owns|daemon\.lock|data_directory_locked|数据目录锁/i.test(text)) {
    kind = 'daemon-unavailable';
    title = tr('数据目录已被占用', 'Data folder already in use');
    description = tr('请检查是否打开了另一个 MintCat，等其中的任务结束后退出多余的实例。不要手动删除锁文件。', 'Check for another running copy of MintCat. Wait for its tasks to finish, then close the extra instance. Do not delete the lock file.');
    action = 'diagnostics';
    retryable = false;
  } else if (/\bIPC\b|daemon (?:is |connector |response )?(?:unavailable|disconnected|failed|returned|contains|not ready)|DAEMON_(?:UNAVAILABLE|NOT_READY|DISCONNECTED)|STALE_SESSION|SESSION_GENERATION_MISMATCH|DEADLINE_EXCEEDED|后台(?:断开|未就绪|连接失败)/i.test(text)
    || (!code && context === 'host' && /connection failed|connection refused/i.test(ordinary))) {
    kind = 'daemon-unavailable';
    title = tr('后台连接失败', 'Could not connect to the background service');
    description = tr('在诊断与恢复中检查后台连接。重新连接后刷新任务状态，确认上次结果前不要再次提交。', 'Check the background connection in Diagnostics & recovery. After reconnecting, refresh task status and check the last result before submitting again.');
    action = 'diagnostics';
    retryable = false;
  } else if (key === 'game.installation.invalid_directory') {
    kind = 'game-directory';
    title = tr('游戏安装目录无效', 'Invalid game installation folder');
    description = tr(
      '未找到所选版本的游戏文件。请核对游戏版本，选择安装目录、Paks 目录或游戏主 .pak 文件（不是模组包），然后点击「验证并关联」。',
      'Could not find the files for this game variant. Check the variant, choose the installation folder, Paks folder, or main .pak file (not a mod), then click “Verify and link.”',
    );
    const gameId = failure?.details?.gameId;
    if (typeof gameId === 'string' && /^[\w.:-]{1,160}$/.test(gameId)) {
      gameDirectoryHref = `#/mintcat.library/game-directories?gameId=${encodeURIComponent(gameId)}`;
    } else {
      action = 'settings';
    }
    retryable = false;
  } else if (code === 'GAME_RUNNING') {
    kind = 'game-running';
    title = tr('游戏正在运行', 'Game is currently running');
    description = tr('请先完全关闭游戏后再安装或卸载模组。', 'Close the game completely before installing or uninstalling mods.');
    retryable = true;
  } else if (storage) {
    ({ kind, title, description, retryable, action, actionLabel, volume } = storage);
  } else if (key === 'storage.preview_changed') {
    kind = 'resource-busy';
    title = tr('可清理内容已变化', 'Cleanup contents changed');
    description = tr('请刷新存储空间，重新核对清理范围后再确认。', 'Refresh Storage, review the updated list of files and confirm cleanup again.');
    action = 'storage';
    retryable = false;
  } else if (code === 'APPROVAL_REQUIRED' || failure?.details?.actionKind === 'download-risk-confirmation'
    || /download-risk-confirmation|risk_confirmation_required|risk_approval_required|DOWNLOAD_RISK_REQUIRED/i.test(text)) {
    kind = 'approval-required';
    const download = /download|risk/i.test(text) || failure?.details?.actionKind === 'download-risk-confirmation';
    title = download ? tr('下载等待确认', 'Download awaiting confirmation') : tr('此操作等待确认', 'Action awaiting confirmation');
    description = download
      ? tr('请在「任务中心」核对来源、文件和风险提示。只在信任文件时允许下载，否则取消。', 'Review the source, file and risk warning in Task Center. Allow the download only if you trust the file; otherwise cancel.')
      : tr('请在原任务核对影响范围，再选择确认或取消。无需重新提交。', 'Review the scope of the original task, then confirm or cancel it. Do not resubmit.');
    action = download ? 'downloads' : key.startsWith('proxy.') ? 'proxy' : key.startsWith('backup.') ? 'cloud' : undefined;
    retryable = false;
  } else if (['STALE_PLAN', 'STALE_TARGET', 'STALE_FENCE', 'INVALID_DOWNLOAD_PLAN'].includes(code) || key === 'actions.invalid_state') {
    title = tr('操作目标或确认请求已变化', 'Target or approval request changed');
    description = tr('刷新当前任务，确认所选配置和文件版本。请勿使用旧确认请求，按最新状态重新选择操作。', 'Refresh the task and check the selected profile and file versions. Use the current options instead of an old approval request.');
    retryable = false;
  } else if (download) {
    ({ kind, title, description, retryable, action } = download);
  } else if (code === 'INSTALL_FAILED' || code === 'UNINSTALL_FAILED' || code === 'PACK_FAILED') {
    ({ kind, title, description, retryable, action } = installProblem(reason, failedMod?.displayName));
  } else if (reason === 'database_error' || code === 'DATABASE_ERROR') {
    title = tr('无法读写本机数据', 'Local data unavailable');
    description = tr('请检查数据目录的访问权限和可用空间。不要删除数据库；先在诊断与恢复中核对后台状态。', 'Check data folder permissions and free space. Do not delete the database. Check the background service in Diagnostics & recovery.');
    retryable = false;
    action = 'diagnostics';
  } else if (key === 'backup.owner_unavailable') {
    title = tr('处理这份备份所需的功能不可用', 'Required backup component unavailable');
    description = tr('请确认当前版本支持这份备份，检查对应游戏插件是否已启用。请保留原备份文件。', 'Check that this version can read the backup and the game plugin is enabled. Keep the original backup.');
    action = 'settings';
    retryable = false;
  } else if (key === 'backup.failed') {
    title = tr('备份或恢复未完成', 'Backup or restore did not finish');
    description = tr('检查备份文件、目标文件夹和读写权限。请先核对任务状态和现有文件，避免重复恢复。', 'Check the backup file, destination and permissions. Review the task status and existing files before starting another restore.');
    action = 'diagnostics';
    retryable = false;
  } else if (key === 'backup.target_exists' || key === 'library.backup_exists') {
    title = tr('备份文件已存在', 'Backup already exists');
    description = tr('请使用新文件名，或选择其他保存目录，保留已有备份。', 'Choose another name or folder to keep the existing backup.');
    retryable = false;
  } else if (key === 'backup.invalid' || key === 'library.backup_unsupported') {
    kind = 'invalid-input';
    title = tr('无法读取此备份', 'Cannot read this backup');
    description = tr('请核对备份格式和文件完整性。旧版数据库要使用旧版导入，不要直接替换当前数据库。', 'Check the backup format and file integrity. Use legacy import for old databases rather than replacing the current database.');
    retryable = false;
  } else if (key === 'backup.busy' || key === 'library.not_empty') {
    kind = 'resource-busy';
    title = key === 'backup.busy' ? tr('仍有任务正在修改数据', 'Data is being modified') : tr('当前模组库已有内容', 'The current library is not empty');
    description = key === 'backup.busy'
      ? tr('请先完成或取消进行中的任务，处理待确认和待恢复的操作，再继续备份或恢复。', 'Finish or cancel active tasks and resolve pending approvals and recovery before backing up or restoring.')
      : tr('请先导出当前模组库。只有确认可以覆盖现有内容时，才选择替换当前库。', 'Export your current library first. Choose to replace it only if you intend to overwrite existing content.');
    action = 'cloud';
    retryable = false;
  } else if (code === 'CLOUD_PREREQUISITE') {
    kind = 'cloud-prerequisite';
    const needsLogin = /sign in|login_required/i.test(reason);
    title = needsLogin ? tr('云备份需要登录', 'Sign in to use cloud backups') : tr('云备份未配置', 'Cloud backup is not configured');
    description = needsLogin
      ? tr('请登录 MintCat 账号后再使用云备份，也可以先导出离线备份。', 'Sign in to MintCat for cloud backups, or export an offline backup now.')
      : tr('当前未配置可用的云备份服务。请在备份恢复中选择导出或恢复离线备份。', 'No cloud backup service is configured. Use Backup & Restore to export or restore an offline backup.');
    action = 'cloud';
    retryable = false;
  } else if (code === 'SOURCE_UNAUTHORIZED' || reason === 'credential_missing_or_invalid') {
    kind = 'source-unauthorized';
    title = tr('来源授权失败', 'Source authorization failed');
    description = tr('授权缺失或已过期。请在「网络来源」为该来源配置或更换凭据。', 'Authorization is missing or expired. Set or replace this source’s credentials in Network & sources.');
    action = 'proxy';
    retryable = false;
  } else if (reason === 'credential_empty' || reason === 'credential_invalid_format') {
    kind = 'source-credential-invalid';
    title = tr('凭据格式无效', 'Invalid credential format');
    description = reason === 'credential_empty'
      ? tr('请输入有效的凭据后再保存。', 'Enter a valid credential before saving.')
      : tr('凭据不能包含空格、换行或非 ASCII 字符，请仅粘贴官方生成的令牌或 API 密钥本身。', 'Credentials cannot contain spaces, line breaks, or non-ASCII characters. Paste only the token or API key issued by the source.');
    retryable = false;
  } else if (reason === 'credential_vault_unavailable' || key === 'library.credential_store_failed' || key === 'library.credential_cleanup_failed') {
    kind = 'source-unavailable';
    title = tr('无法访问系统凭据库', 'Cannot access the system credential store');
    description = tr('请解锁系统凭据库并允许 MintCat 访问，再重试。', 'Unlock the system credential store and allow access, then try again.');
    action = 'proxy';
    retryable = true;
  } else if (reason === 'source_configuration' || code === 'SOURCE_CONFIGURATION_INVALID' || (code === 'INVALID_ARGUMENT' && (context === 'search' || key.startsWith('source.')))) {
    kind = 'source-configuration';
    title = tr('来源配置有误', 'Invalid source configuration');
    description = tr('请核对所选游戏和来源，确认该来源已启用且支持这个游戏，或切换来源。', 'Check that the selected source is enabled and supports this game, or switch sources.');
    action = 'proxy';
    retryable = false;
  } else if (code === 'SOURCE_RATE_LIMITED' || reason === 'source_rate_limited') {
    kind = 'source-rate-limited';
    title = tr('来源请求过于频繁', 'Too many requests to the source');
    description = tr('来源暂时限制了请求，请等待一段时间后重试，或切换到其他已启用的来源。', 'This source is temporarily rate-limiting requests. Wait and try again, or switch to another enabled source.');
    retryable = true;
  } else if (code === 'SOURCE_NOT_FOUND' || code === 'SOURCE_FILE_NOT_FOUND' || reason === 'source_not_found') {
    kind = 'source-not-found';
    title = tr('来源中没有此资源', 'Resource not found in this source');
    description = operation === stageLabels.download
      ? tr('文件可能已被作者移除或替换。请核对模组页面，选择仍可下载的版本。', 'The author may have replaced or removed this file. Choose an available version on the mod page.')
      : tr('请确认游戏与来源绑定，或使用其他已启用的来源浏览。', 'Check that the game is linked to this source, or browse another enabled source.');
    if (operation === stageLabels.download) action = 'search';
    retryable = false;
  } else if (code === 'SOURCE_INTERACTION_REQUIRED' || reason === 'source_interaction_required') {
    kind = 'source-interaction-required';
    title = tr('来源需要进一步确认', 'This source requires confirmation');
    description = tr('请到来源网站完成登录或确认，再回到原任务继续。也可以切换到其他已启用的来源。', 'Sign in or complete the prompt on the source website, then return to the task. You can also switch sources.');
    action = 'proxy';
    retryable = false;
  } else if (code === 'SOURCE_INVALID_RESPONSE' || reason === 'source_response') {
    kind = 'source-invalid-response';
    title = tr('来源数据无法读取', 'Could not read source data');
    description = tr('来源返回的数据不完整或无法识别。请核对游戏和来源，检查代理是否拦截了请求，或切换来源。', 'The source returned incomplete or unreadable data. Check the selected game and source, check for proxy interference, or switch sources.');
    action = 'proxy';
    retryable = true;
  } else if (/proxy|代理|HTTP 407/i.test(text)) {
    kind = 'source-network';
    title = tr('代理连接或认证失败', 'Proxy connection or authentication failed');
    description = tr('核对代理地址、端口和认证设置。无需代理时请关闭代理，再检查连接。', 'Check the proxy address, port and credentials. If no proxy is needed, turn it off and check the connection.');
    action = 'proxy';
    retryable = false;
  } else if (reason === 'source_network' || /network|fetch failed|failed to fetch|connection|timed? ?out|offline|ECONN|ENOTFOUND|EAI_AGAIN|DNS|TLS|网络|连接超时/i.test(text)) {
    kind = 'source-network';
    title = tr('网络连接失败', 'Network connection failed');
    description = tr('检查网络连接和代理设置，确认可以访问目标站点。若只有一个来源无法访问，也可切换来源。', 'Check your connection and proxy settings, then verify the site is reachable. If only one source is affected, you can switch sources.');
    action = 'proxy';
    retryable = true;
  } else if (code === 'SOURCE_UNAVAILABLE' || reason === 'source_unavailable') {
    kind = 'source-unavailable';
    title = tr('来源暂时不可用', 'Source temporarily unavailable');
    description = tr('请检查来源网站能否打开，确认所选游戏对应的来源已启用，或切换到其他来源。', 'Check that the source website opens and the source is enabled for this game, or switch sources.');
    action = 'proxy';
    retryable = true;
  } else if (code === 'CLOUD_FAILURE') {
    title = tr('云备份请求失败', 'Cloud backup request failed');
    description = tr('检查账号登录状态、网络连接和所选快照。若需要立即备份，请先导出离线备份。', 'Check your sign-in, connection and selected snapshot. If you need a backup now, export an offline copy.');
    action = 'cloud';
    retryable = false;
  } else if (code === 'UNAUTHORIZED' || code === 'AUTH_REQUIRED' || code === 'AUTH_FAILED') {
    title = tr('账号未登录或无权访问', 'Sign-in or permission required');
    description = tr('请重新登录并确认当前账号有权执行此操作。不要在错误报告中粘贴令牌。', 'Sign in again and check that this account has access. Do not paste tokens into error reports.');
    action = 'settings';
    retryable = false;
  } else if (code === 'GAME_NOT_ENROLLED' || code === 'GAME_NOT_FOUND' || ((code === 'NOT_FOUND' || code === 'INVALID_ARGUMENT') && context === 'bindings')) {
    kind = 'game-not-enrolled';
    title = tr('游戏尚未关联或关联信息无效', 'Game installation folder is not linked or invalid');
    description = tr('请在游戏设置中关联游戏安装目录，再到模组管理创建配置。浏览在线模组无需创建配置。', 'Link the game installation folder in game settings, then create a profile in Mod Library. You don’t need a profile to browse online mods.');
    action = 'settings';
    retryable = false;
  } else if (code === 'PROFILE_NOT_FOUND' || ((code === 'NOT_FOUND' || code === 'INVALID_ARGUMENT') && context === 'add')) {
    kind = 'profile-not-found';
    title = tr('目标配置不可用', 'Target profile unavailable');
    description = tr('请刷新配置并选择有效的目标配置；没有配置时，请先在模组管理中创建。', 'Refresh profiles and choose a valid target. If there are no profiles, create one in Mod Library.');
    retryable = false;
    action = 'home';
  } else if (code === 'ARTIFACT_NOT_VERIFIED' || code === 'ARTIFACT_UNAVAILABLE') {
    title = tr('缺少已校验的模组文件', 'Verified mod file unavailable');
    description = tr('请在「任务中心」核对缺失的文件。在线模组请重新下载，本地模组请重新导入，也可以先禁用该模组。', 'Check missing files in Task Center. Download online mods again, reimport local files or disable the affected mod.');
    action = 'downloads';
    retryable = false;
  } else if (/invalid[_ ]json|json (?:parse|syntax|error)|not valid JSON|unexpected (?:token|end of JSON)|JSON 格式/i.test(text)) {
    kind = 'invalid-input';
    title = tr('JSON 格式无效', 'Invalid JSON');
    description = tr('请检查文件是否完整，补齐引号和括号，移除末尾多余的逗号。导入时请选择原始导出的文件。', 'Check for an incomplete file, missing quotes or brackets, or a trailing comma. For imports, choose the original exported file.');
    retryable = false;
  } else if (code === 'INVALID_ARGUMENT') {
    kind = 'invalid-input';
    title = tr('输入内容不符合要求', 'Invalid input');
    description = tr('请检查必填项、输入格式和当前选择，纠正后再提交。', 'Check required fields, input formats and your current selection before submitting.');
    retryable = false;
  } else if (code === 'RESOURCE_BUSY' || code === 'CONFLICT' || code === 'REVISION_CONFLICT' || reason === 'resource_busy') {
    kind = 'resource-busy';
    title = tr('配置正在处理或已发生变更', 'Profile is busy or has changed');
    description = tr('请等待当前任务完成，并刷新配置后再操作。', 'Wait for the current task to finish, then refresh the profile before trying again.');
    retryable = false;
  } else if (code === 'PERMISSION_DENIED' || code === 'SYSTEM_AUTHORIZATION_REQUIRED') {
    kind = 'permission-denied';
    title = tr('当前操作未获授权', 'Operation not authorized');
    description = tr('请确认当前模块和操作已获授权；不要重复提交尚未授权的操作。', 'Check that the module and operation are authorized before trying again.');
    retryable = false;
  } else if (code === 'TRANSFER_FAILED' || code === 'DOWNLOAD_FAILED' || key === 'download.failed') {
    kind = 'download-failed';
    title = tr('未能取得模组文件', 'Could not retrieve the mod file');
    description = tr('请在「任务中心」核对模组和版本，确认来源页面仍提供该文件，再重新下载。', 'Check the mod and version in Task Center and confirm the file is still available before downloading again.');
    action = 'downloads';
    retryable = false;
  } else if (context === 'bindings') {
    title = tr('读取配置失败', 'Could not load profiles');
    description = tr('请重试加载配置。仍可浏览在线模组；添加模组需要已关联的游戏安装目录和有效的目标配置。', 'Try loading profiles again. You can still browse online mods, but adding mods requires a linked game installation folder and a valid target profile.');
  } else if (context === 'search') {
    title = tr('来源浏览失败', 'Could not browse the source');
    description = tr('检查游戏和来源选择，或切换到其他已启用的来源。', 'Check the selected game and source, or switch to another enabled source.');
  } else if (context === 'add') {
    title = tr('模组未能添加', 'Could not add the mod');
    description = tr('请检查目标配置与当前任务状态后再操作。', 'Check the target profile and current tasks before trying again.');
    retryable = false;
  } else {
    action = isUserFacingError(cause) && cause.action ? cause.action : 'diagnostics';
    if (operation) title = tr('未能完成', 'Could not finish');
    retryable = false;
  }
  const unknown = kind === 'recovery-required' || details?.impact === 'unknown';
  const impact = unknown ? (kind === 'recovery-required' ? undefined : impactFor('unknown'))
    : impactFor(details?.impact) ?? options.impact;
  if (unknown) {
    retryable = false;
    if (kind !== 'recovery-required') {
      if (kind !== 'insufficient-space') {
        description = tr('请保留当前文件和任务记录，在诊断与恢复中检查后台状态。', 'Keep the files and task history and check the background service in Diagnostics & recovery.');
        actionLabel = undefined;
      }
      action = kind === 'insufficient-space' ? 'storage' : 'diagnostics';
    }
  }
  if (operation || failedMod) {
    const subject = failedMod ? tr(`「${failedMod.displayName}」`, ` “${failedMod.displayName}”`) : '';
    const label = `${operation ?? tr('模组', 'Mod')}${subject}`;
    const prefix = operation && tr(`${operation}：`, `${operation}: `);
    if (prefix && title.startsWith(prefix)) title = title.slice(prefix.length);
    title = tr(`${label}：${title}`, `${label}: ${title}`);
  }
  const diagnostics: string[] = [];
  if (failedMod) {
    const idSuffix = failedMod.profileModId ? ` (${identifier(failedMod.profileModId)})` : '';
    diagnostics.push(tr(`出错模组：${failedMod.displayName}${idSuffix}`, `Failed mod: ${failedMod.displayName}${idSuffix}`));
  }
  if (diagnosticCode) diagnostics.push(tr('错误码：', 'Error code: ') + diagnosticCode);
  if (!options.sensitive && failure?.requestId && safeDiagnosticText(failure.requestId)) diagnostics.push(tr('请求标识：', 'Request ID: ') + identifier(failure.requestId));
  if (key && !options.sensitive) diagnostics.push(tr('消息标识：', 'Message key: ') + identifier(key));
  if (storage && (kind === storage.kind || kind === 'recovery-required')) diagnostics.push(...storage.diagnostics);
  if (safeReason) diagnostics.push(tr(`原因：${safeReason}`, `Reason: ${safeReason}`));
  const wrapped = isUserFacingError(cause) && !failure ? cause.appError : undefined;
  const technical = isUserFacingError(cause)
    ? !options.sensitive && typeof wrapped === 'string' ? safeDiagnosticText(wrapped) : undefined
    : safeMessage;
  if (technical && !native && technical !== safeReason) {
    diagnostics.push(tr(`技术说明：${technical}`, `Technical message: ${technical}`));
  }
  if (!options.sensitive && oversizedWorkerFrame) {
    const moduleId = safeId(details?.moduleId);
    const method = safeId(details?.method);
    if (moduleId) diagnostics.push(`moduleId: ${moduleId}`);
    if (method) diagnostics.push(`method: ${method}`);
    for (const field of ['actualBytes', 'limitBytes'] as const) {
      const bytes = details?.[field];
      if (typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > 0) diagnostics.push(`${field}: ${bytes}`);
    }
  } else if (!options.sensitive) {
    for (const field of ['httpStatus', 'expectedBytes', 'actualBytes'] as const) {
      if (Number.isSafeInteger(details?.[field])) diagnostics.push(`${field}: ${details?.[field]}`);
    }
    const stack = details?.stack ?? (cause instanceof Error && !failure && !isUserFacingError(cause) ? cause.stack : undefined);
    diagnostics.push(...safeFrames(stack));
  }
  return { kind, title, description, impact, failedMod, retryable, diagnostics, gameDirectoryHref,
    code: diagnosticCode, action, actionLabel: actionLabel ?? (action && actionLabels[action]), volume };
}

export function createErrorDetails(text: string, lazy = true): HTMLDetailsElement {
  const details = document.createElement('details');
  details.className = 'mc-error-details';
  const summary = document.createElement('summary');
  summary.className = 'mc-error-summary';
  summary.textContent = tr('技术详情', 'Technical details');
  details.append(summary);
  if (!text) return details;
  const fill = () => {
    const pre = document.createElement('pre');
    pre.className = 'mc-error-pre';
    pre.textContent = text;
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'mc-error-action';
    copy.textContent = tr('复制技术详情', 'Copy technical details');
    const status = document.createElement('span');
    status.role = 'status';
    copy.addEventListener('click', async () => {
      const copied = await copyTextToClipboard(text).catch(() => false);
      status.textContent = copied ? tr('已复制', 'Copied') : tr('请选中上面的文字手动复制。', 'Select the text above and copy it manually.');
    });
    summary.after(pre, copy, status);
  };
  if (lazy) details.addEventListener('toggle', fill, { once: true });
  else fill();
  details.addEventListener('toggle', () => {
    if (details.open && details.closest('[role="dialog"]')) details.scrollIntoView?.({ block: 'nearest' });
  });
  return details;
}

export function renderUiError(target: HTMLElement, error: UiErrorPresentation, allowExport = true): void {
  target.classList.add('mc-error-box');
  const title = document.createElement('strong');
  title.className = 'mc-error-title';
  title.textContent = error.title;
  const description = document.createElement('p');
  description.className = 'mc-error-description';
  description.textContent = error.description;
  target.replaceChildren(title, description);
  if (error.impact) {
    const impact = document.createElement('p');
    impact.className = 'mc-error-impact';
    impact.textContent = error.impact;
    target.append(impact);
  }
  const { action, volume } = error;
  if (action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'mc-error-action';
    button.textContent = error.actionLabel ?? actionLabels[action];
    button.addEventListener('click', () => navigateUi(action, volume));
    target.append(button);
  }
  if (error.gameDirectoryHref) {
    const link = document.createElement('a');
    link.href = error.gameDirectoryHref;
    link.textContent = tr('重新选择目录', 'Choose another folder');
    target.append(link);
  }
  const exporter = allowExport && createDiagnosticExportControl(() => ({ diagnostics: error.diagnostics }));
  if (error.diagnostics.length || exporter) {
    const details = createErrorDetails(error.diagnostics.join('\n'), false);
    if (exporter) details.append(exporter);
    target.append(details);
  }
}
export class UserFacingError extends Error {
  readonly userFacing = true;
  constructor(message: string, readonly appError?: unknown, readonly action?: UiErrorPresentation['action']) {
    super(message);
    this.name = 'UserFacingError';
  }
}
export function isUserFacingError(error: unknown): error is UserFacingError {
  return error instanceof UserFacingError
    || (record(error) && error.userFacing === true && typeof error.message === 'string');
}
export function formatUserError(cause: unknown, context: UiErrorContext = 'host'): string {
  if (isUserFacingError(cause)) {
    const safe = safeDiagnosticText(cause.message);
    if (safe) return safe;
  }
  const presented = presentUiError(cause, context);
  return [tr(`${presented.title}：${presented.description}`, `${presented.title}: ${presented.description}`), presented.impact].filter(Boolean).join(' ');
}
