// @vitest-environment jsdom
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { bindDiagnosticExporter, createDiagnosticExportControl } from './diagnostic-export';
import { formatUserError, presentUiError, renderUiError } from './error-presentation';
import { prepareInstallInputs } from './install-flow';

const unauthorized = {
  code: 'SOURCE_UNAUTHORIZED', messageKey: 'source.operation', requestId: 'request-auth', retryable: true,
  details: { reason: 'credential_missing_or_invalid', message: 'worker returned SOURCE_UNAUTHORIZED: source.worker.failed' },
};

describe('human error presentation boundaries', () => {
  it('recognizes errors from another SDK realm without using class identity', () => {
    const foreign: unknown = runInNewContext('Object.assign(new Error("source.operation"), { appError: payload })', { payload: unauthorized });
    const error = presentUiError(foreign, 'search');
    expect(error.kind).toBe('source-unauthorized');
    expect(error.retryable).toBe(false);
    expect(error.title + error.description).not.toContain('source.operation');
    expect(error.diagnostics.join('\n')).toContain('request-auth');
  });
  it('recognizes native serialized AppError rejections and code-key control rejections', () => {
    expect(presentUiError(JSON.stringify(unauthorized), 'search').retryable).toBe(false);
    expect(presentUiError({ error: unauthorized }, 'search').retryable).toBe(false);
    const rateLimited = presentUiError('SOURCE_RATE_LIMITED: source.worker.failed', 'search');
    expect(rateLimited.retryable).toBe(true);
    expect(rateLimited.title + rateLimited.description).not.toContain('source.worker.failed');
  });
  it('prefers safe configuration reasons over a generic transport code and unknown worker text', () => {
    const error = presentUiError({ code: 'SOURCE_UNAVAILABLE', messageKey: 'source.operation', requestId: 'config-request', details: { reason: 'source_configuration', message: 'worker returned INVALID_ARGUMENT: source.worker.failed' } }, 'search');
    expect(error.retryable).toBe(false);
    expect(error.title + error.description).not.toContain('worker');
  });
  it('keeps unknown internals out of headlines and preserves binding-specific guidance', () => {
    const error = presentUiError(new Error('unexpected private worker panic at native.rs:42'));
    expect(error.description).not.toContain('native.rs');
    expect(error.diagnostics.join('\n')).toContain('native.rs:42');
    expect(presentUiError({ code: 'NOT_FOUND', messageKey: 'library.error', details: {} }, 'bindings').retryable).toBe(false);
    expect(presentUiError({ code: 'NOT_FOUND', messageKey: 'library.error', details: {} }, 'add').retryable).toBe(false);
  });
  it('starts diagnostics collapsed and excludes stacks, credential fields and credential-bearing URLs', () => {
    const root = document.createElement('div');
    const error = presentUiError({ ...unauthorized, details: {
      reason: 'credential_missing_or_invalid', message: 'request failed https://user:secret@example.org/v1?api_key=private',
      credential: 'do-not-display', headers: { authorization: 'Bearer also-private' }, stack: 'hidden stack',
    } }, 'search');
    renderUiError(root, error);
    expect(root.querySelector('details')?.open).toBe(false);
    expect(root.textContent).not.toMatch(/secret|private|do-not-display|hidden stack|Bearer|example\.org/);
    root.querySelector('details')!.open = true;
    expect(root.querySelector('pre')?.textContent).toContain('SOURCE_UNAUTHORIZED');
    expect(root.querySelector('pre')?.textContent).toContain('request-auth');
  });
  it('removes complete URLs even when no recognizable credential keyword is present', () => {
    const error = presentUiError(new Error('connection failed https://user:opaque-value@example.org/resource?session=opaque'));
    expect(error.diagnostics.join('\n')).not.toContain('opaque');
    expect(error.diagnostics.join('\n')).not.toMatch(/https?:\/\//);
  });
  it('treats missing cloud configuration as non-retryable without exposing operator details', () => {
    const error = presentUiError({ code: 'CLOUD_PREREQUISITE', messageKey: 'backup.cloud.prerequisite', retryable: true,
      details: { reason: 'https://user:opaque-value@example.org/v1/backups?session=opaque' } });
    expect(error.retryable).toBe(false);
    expect(error.title + error.description).not.toMatch(/opaque|example\.org|https?:\/\//);
    expect(error.diagnostics.join('\n')).not.toMatch(/opaque|example\.org|https?:\/\//);
  });
  it('presents credential validation and keychain availability errors clearly without leaking secrets', () => {
    const invalid = presentUiError({
      code: 'INVALID_ARGUMENT',
      messageKey: 'source.credential_format',
      requestId: 'cred-fmt',
      details: { reason: 'credential_invalid_format' },
    }, 'search');
    expect(invalid.kind).toBe('source-credential-invalid');
    expect(invalid.title).toBe('凭据格式无效');
    expect(invalid.retryable).toBe(false);
    expect(invalid.diagnostics.join('\n')).toContain('凭据包含空白或无效字符');

    const vault = presentUiError({
      code: 'SOURCE_UNAVAILABLE',
      messageKey: 'source.credential_vault',
      requestId: 'cred-vault',
      details: { reason: 'credential_vault_unavailable' },
    }, 'host');
    expect(vault.kind).toBe('source-unavailable');
    expect(vault.title).toBe('无法访问系统凭据库');
    expect(vault.retryable).toBe(true);
    expect(vault.diagnostics.join('\n')).toContain('系统凭据库不可用');
  });
  it('explains recovery-required frozen snapshot errors in plain language', () => {
    const stale = presentUiError({
      code: 'RECOVERY_REQUIRED',
      messageKey: 'source.frozen_configuration_unavailable',
      requestId: 'job-stale',
      details: { reason: 'source snapshot identity mismatch' },
    }, 'host');
    expect(stale.title).toBe('旧版未完成任务已失效');
    expect(stale.description).not.toContain('移除这条记录');
    expect(stale.action).toBe('downloads');
    expect(stale.retryable).toBe(false);
  });
  it('keeps the exact failing entry, not the caller’s selection, when an archive fails to load', () => {
    const error = presentUiError({
      code: 'INSTALL_FAILED',
      messageKey: 'install.operation.failed',
      requestId: 'job-install-1',
      details: {
        reason: 'mod "中文测试模组" (profile-mod:legacy:13144) failed in game adapter game:drg: invalid loader input: corrupt archive',
        failedMod: {
          profileModId: 'profile-mod:legacy:13144',
          modId: 'mod:legacy:13144',
          displayName: '中文测试模组',
        },
      },
    }, 'host', { modName: '其他选中的模组' });
    expect(error.failedMod).toEqual({ displayName: '中文测试模组', profileModId: 'profile-mod:legacy:13144', modId: 'mod:legacy:13144' });
    expect(error.kind).toBe('install-mod');
    expect(error.title).toContain(error.failedMod!.displayName);
    expect(error.title + error.description).not.toMatch(/其他选中的模组|corrupt archive|game:drg/);
    expect(error.impact).toBeUndefined();
  });
  it('identifies the broken mod package from the DRG error even without failedMod metadata', () => {
    const modName = '超频自用修改';
    const assetPath = 'FSD/WeaponsNTools/Autocannon/Overclocks/OC_Autocannon_MortarProjectiles_U.uasset';
    const error = presentUiError({
      code: 'INSTALL_FAILED',
      messageKey: 'install.operation.failed',
      details: {
        reason: `game adapter game:drg failed: worker returned GAME_ADAPTER_FAILED: game.drg.request_failed (DRG compatibility builder failed: Mod install failed: ${modName}: Failed to process pak for mod: ${modName}: Failed to populate asset registry for: "${assetPath}": failed to get game path)`,
      },
    });
    expect(error.kind).toBe('install-mod');
    expect(error.failedMod).toEqual({ displayName: modName });
    expect(error.title).toContain(modName);
    expect(error.title + error.description).not.toContain(assetPath);
    expect(error.gameDirectoryHref).toBeUndefined();
    expect(error.diagnostics.join('\n')).toContain(assetPath);
  });
  it('explains oversized game worker messages and only shows safe diagnostics outside sensitive mode', () => {
    const failure = { code: 'INSTALL_FAILED', messageKey: 'install.operation.failed',
      details: { reason: 'worker_frame_too_large', operation: 'install', impact: 'game_unchanged',
        moduleId: 'game.drg', method: 'build.prepare', actualBytes: 2_463_900, limitBytes: 1_048_576,
        message: 'untrusted worker text' } };
    const error = presentUiError(failure);
    expect(error).toMatchObject({ kind: 'install-failed', action: 'diagnostics', retryable: false });
    expect(error.title).toContain('消息过大');
    expect(error.impact).toContain('没有写入游戏目录');
    expect(error.diagnostics).toEqual(expect.arrayContaining([
      'moduleId: game.drg', 'method: build.prepare', 'actualBytes: 2463900', 'limitBytes: 1048576',
    ]));
    expect(JSON.stringify(error)).not.toContain('untrusted worker text');
    const sensitive = presentUiError(failure, 'host', { sensitive: true });
    expect(sensitive.title).toBe(error.title);
    expect(sensitive.diagnostics.join('\n')).not.toMatch(/game\.drg|build\.prepare|2463900|1048576/);
    const unsafe = presentUiError({ ...failure, details: {
      ...failure.details, moduleId: '/private/path', method: 'https://secret.example', actualBytes: -1,
    } });
    expect(unsafe.diagnostics.join('\n')).not.toMatch(/private|secret|actualBytes/);
  });
});

describe('actionable failure boundaries', () => {
  const full = {
    code: 'INSUFFICIENT_SPACE', messageKey: 'storage.insufficient_space',
    details: { reason: 'insufficient_space', stage: 'download', volume: 'E:', requiredBytes: 3 * 1024 ** 3, availableBytes: 2 * 1024 ** 3 },
  };
  it('uses structured space measurements and opens the affected volume without resubmitting', () => {
    const error = presentUiError({ appError: full });
    expect(error).toMatchObject({ kind: 'insufficient-space', action: 'storage', volume: 'E:', code: full.code, retryable: false });
    expect(error.title).toMatch(/下载.*E 盘.*还差 1\.0 GB/);
    expect(error.description).toMatch(/需要 3\.0 GB.*可用 2\.0 GB/);
    const node = document.createElement('div');
    renderUiError(node, error);
    const navigate = vi.fn();
    window.addEventListener('mintcat-ui-navigate', navigate, { once: true });
    node.querySelector<HTMLButtonElement>('.mc-error-action')!.click();
    expect(navigate.mock.calls[0][0].detail).toEqual({ icon: 'storage', volume: 'E:' });
    expect(formatUserError(full)).toContain('还差 1.0 GB');
  });
  it('does not infer the system drive or fabricate partial space readings', () => {
    const database = presentUiError({ ...full, details: { stage: 'database', reason: 'insufficient_space' } });
    expect(database.title).toContain('数据库');
    expect(database.volume).toBeUndefined();
    expect(database.title + database.description).not.toMatch(/C 盘|还差|GB/);
    const game = presentUiError({ ...full, details: { stage: 'install', volume: 'G:', availableBytes: 0, requiredBytes: -1 } });
    expect(game.title).toMatch(/安装.*G 盘/);
    expect(game.description).toContain('当前可用 0 B');
    expect(game.title + game.description).not.toMatch(/缓存|还差/);
    const quota = presentUiError({ ...full, details: { reason: 'quota_exceeded', stage: 'backup', volume: 'dev:42' } });
    expect(quota.title).toMatch(/备份.*dev:42.*配额/);
  });
  it.each([
    ['操作失败 (os error 112)', 'insufficient-space'],
    ['No space left on device (os error 28)', 'insufficient-space'],
    ['EDQUOT', 'insufficient-space'],
    ['error (os error 32)', 'file-busy'],
    ['device or resource busy (os error 16)', 'file-busy'],
    ['Access is denied. (os error 5)', 'permission-denied'],
    ['EACCES', 'permission-denied'],
    ['Read-only file system (os error 30)', 'permission-denied'],
    ['INVALID_JSON', 'invalid-input'],
    ['ENOENT', 'invalid-input'],
    ['IPC peer disconnected', 'daemon-unavailable'],
    ['another daemon owns the data directory lock at /private/data', 'daemon-unavailable'],
  ])('maps %s without leaking the raw input', (message, kind) => {
    const error = presentUiError(new Error(message));
    expect(error.kind).toBe(kind);
    expect(JSON.stringify(error)).not.toMatch(/\/private\/|联系支持|管理员/);
  });
  it('recognizes legacy space failures without overriding precise I/O causes', () => {
    const legacy = presentUiError({ code: 'INSTALL_FAILED', details: { reason: 'insufficient free space: need 200 bytes, have 150' } });
    expect(legacy.title).toContain('还差 50 B');
    const permission = presentUiError({ code: 'PERMISSION_DENIED', details: { stage: 'pack', reason: 'permission_denied', message: 'disk full' } });
    expect(permission.kind).toBe('permission-denied');
    expect(permission.action).toBe('storage');
    expect(presentUiError('cache directory changed; restart MintCat before building').description).toContain('完全退出');
  });
  it('distinguishes missing tasks from pending approvals and incomplete recovery', () => {
    expect(presentUiError('NOT_FOUND: jobs.not_found').kind).toBe('job-not-found');
    expect(presentUiError('NOT_FOUND: library.not_found').kind).not.toBe('job-not-found');
    const approval = presentUiError({ code: 'APPROVAL_REQUIRED', messageKey: 'download.risk_confirmation_required' });
    expect(approval).toMatchObject({ kind: 'approval-required', action: 'downloads', retryable: false });
    expect(approval.description).toContain('信任');
    const recovery = presentUiError({ code: 'RECOVERY_REQUIRED', details: { cause: full.details } });
    expect(recovery).toMatchObject({ kind: 'recovery-required', action: 'diagnostics', retryable: false });
    expect(recovery.description).toMatch(/E 盘.*保留任务记录/);
  });
  it('keeps unknown exceptions in diagnostics and drops private paths, URLs, credentials and stack lines', () => {
    const unknown = presentUiError({ code: 'UNEXPECTED', details: { message: 'Only one profile can be active.\nprivate stack' } });
    expect(unknown.title + unknown.description).not.toContain('Only one profile can be active.');
    expect(unknown.diagnostics.join('\n')).toContain('Only one profile can be active.');
    expect(unknown.diagnostics.join('\n')).toContain('UNEXPECTED');
    expect(JSON.stringify(unknown)).not.toContain('private stack');
    const network = presentUiError({ code: 'TRANSFER_FAILED', details: {
      message: 'proxy failed: socks5://user:private@example.org', reason: 'access_token=private',
      failedMod: { displayName: 'C:\\Users\\private user\\mods' },
    } });
    expect(network.action).toBe('proxy');
    expect(JSON.stringify(network)).not.toContain('private');
  });
  it('reports the download that blocked installation without claiming anything about the game files', () => {
    const error = presentUiError({ code: 'TRANSFER_FAILED', messageKey: 'download.failed', details: {
      operation: 'download', reason: 'checksum_mismatch', impact: 'profile_unchanged',
      failedMod: { displayName: 'Mod Hub', profileModId: 'p:m' },
    } }, 'host', { operation: '一键安装', impact: '游戏文件未变' });
    expect(error).toMatchObject({ kind: 'download-integrity', retryable: false });
    expect(error.title).toMatch(/下载.*Mod Hub/);
    expect(error.impact).toMatch(/配置.*版本/);
    expect(error.impact).not.toContain('游戏');
  });
  it('distinguishes confirmed rollback from a lost write result, even if the caller expected no changes', () => {
    const cause = (impact: string) => presentUiError({ code: 'INSTALL_FAILED', retryable: true,
      details: { operation: 'install', stage: 'pack', impact } }, 'host', { impact: '未写入' });
    expect(cause('rolled_back').impact).toMatch(/撤销|恢复/);
    const uncertain = cause('unknown');
    expect(uncertain).toMatchObject({ retryable: false, action: 'diagnostics' });
    expect(uncertain.impact).not.toMatch(/未写入|已恢复/);
    expect(uncertain.impact).toMatch(/不能确认/);
  });
  it('retains only safe frame positions and does not treat an echoed credential as a native error code', () => {
    const secret = 'PRIVATE123';
    const stack = `Error: ${secret}\n    at download (https://site.invalid/?key=${secret}:42:12)`;
    const failure = presentUiError({ code: 'TRANSFER_FAILED', details: { stack } });
    expect(failure.diagnostics.join('\n')).toMatch(/download.*42:12/);
    expect(JSON.stringify(failure)).not.toMatch(/PRIVATE123|site.invalid/);
    for (const cause of [secret, { code: secret, requestId: secret, details: { reason: secret, message: secret, stack } }]) {
      expect(JSON.stringify(presentUiError(cause, 'host', { sensitive: true }))).not.toContain(secret);
    }
  });
  it('keeps actionable contract codes but never copies the credential store response', () => {
    const auth = presentUiError({ code: 'SYSTEM_AUTHORIZATION_REQUIRED', details: { message: 'SHORT123' } }, 'host', { sensitive: true });
    expect(auth.code).toBe('SYSTEM_AUTHORIZATION_REQUIRED');
    expect(JSON.stringify(auth)).not.toContain('SHORT123');
  });
  it('preserves the selected download error through one-click installation', async () => {
    const call = vi.fn()
      .mockResolvedValueOnce({ items: [{ profileModId: 'm', sourceId: 'modio', verified: false }] })
      .mockResolvedValueOnce({ profileId: 'p', contentRevision: 1, writable: true })
      .mockResolvedValueOnce({ jobId: 'j' })
      .mockResolvedValueOnce({ snapshot: { command: 'library.download.apply', state: 'failed', error: full, lastSeq: 1 }, events: [], nextAfterSeq: 1 });
    const result = prepareInstallInputs({ call, signal: new AbortController().signal }, { profileId: 'p', contentRevision: 1 });
    await expect(result).rejects.toMatchObject({ appError: full, message: expect.stringContaining('E 盘') });
    expect(call.mock.calls.map(([method]) => method)).toEqual(['install.detectInputs', 'profiles.contentState', 'mods.updateBatch', 'jobs.watch']);
  });
  it('passes only safe error context to the diagnostic exporter, with database snapshots off', () => {
    const save = vi.fn(async () => null);
    bindDiagnosticExporter(save);
    const control = createDiagnosticExportControl(() => ({
      command: 'library.download.apply', jobId: 'job-1', profileId: '/private/profile',
      state: 'failed', reason: 'Bearer private', diagnostics: [...presentUiError(full).diagnostics, 'C:\\private', 'api_key=private'],
    }))!;
    control.querySelector('button')!.click();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      command: 'library.download.apply', jobId: 'job-1', state: 'failed',
      diagnostics: expect.arrayContaining(['错误码：INSUFFICIENT_SPACE', 'volume: E:', 'stage: download']),
    }), false);
    expect(JSON.stringify(save.mock.calls)).not.toContain('private');
  });
  it('keeps cleanup inspection failures distinct from completed or missing jobs', () => {
    const blocked = presentUiError({ code: 'RECOVERY_REQUIRED', messageKey: 'storage.inspection', details: { reason: 'io_error' } });
    expect(blocked.title).toContain('无法核实清理范围');
    expect(blocked).toMatchObject({ action: 'storage', retryable: false, kind: 'recovery-required' });
    expect(blocked.description).toContain('连接原磁盘');
    expect(presentUiError('RESOURCE_BUSY: storage.preview_changed').description).toContain('重新核对');
    expect(presentUiError('CACHE_DIRECTORY_CHANGED: storage.cache_directory_changed').description).toContain('托盘');
  });
  it('uses English labels, measurements and remediation for the same structured cause', async () => {
    const storage = Reflect.get(globalThis, 'jsdom').window.localStorage as Storage;
    vi.stubGlobal('localStorage', storage);
    try {
      localStorage.setItem('mintcat.ui.language', 'en-US');
      // The UI language is read once per window. Re-import to exercise an English startup.
      vi.resetModules();
      const { presentUiError: presentEnglish } = await import('./error-presentation');
      const error = presentEnglish(full);
      expect(error.title).toMatch(/Download.*drive E:.*1\.0 GB more needed/);
      expect(error.description).toMatch(/Free space on drive E:/);
      expect(error.actionLabel).toContain('drive E:');
    } finally {
      storage.removeItem('mintcat.ui.language');
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
