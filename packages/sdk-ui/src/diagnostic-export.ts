import { presentUiError, renderUiError } from './error-presentation';
import { tr } from './language';

export interface DiagnosticIncident {
  command?: string;
  jobId?: string;
  profileId?: string;
  state?: string;
  createdAtMs?: number;
  diagnostics: readonly string[];
  reason?: string;
}

type DiagnosticExporter = (incident: DiagnosticIncident | undefined, includeDatabases: boolean) => Promise<string | null>;
let exportBundle: DiagnosticExporter | undefined;

// Neither an error string nor a mod display name is a safe transport for paths,
// request bodies or credentials. Never try to find the end of a path with spaces.
export function safeDiagnosticText(value: string): string | undefined {
  const line = value.split(/[\r\n]/, 1)[0].trim();
  if (!line || /[\\{}]|^\[|(?:^|[\s"'=:（(：])(?:~?\/|[a-z]:\/)|:\/\/|@/i.test(line)
    || /authorization|bearer|credential|api[-_ ]?key|token|password|passwd|secret|cookie|(?:session|signature|auth|sig|pwd)\s*[=:]|private[-_ ]?key|密码|令牌|密钥|凭据/i.test(line)
    || /\b(?:eyJ[\w-]+\.|gh[pousr]_|github_pat_|sk-|[a-z0-9_-]{48,})/i.test(line)) return undefined;
  return line.slice(0, 600);
}

const diagnosticReasons: Readonly<Record<string, true>> = {
  insufficient_space: true, quota_exceeded: true, permission_denied: true, file_busy: true, path_not_found: true,
  read_only: true, io_error: true, cache_location_required: true, source_network: true, credential_missing_or_invalid: true,
  database_error: true, network_timeout: true, network: true, network_policy: true, http_status: true,
  invalid_input: true, response_too_large: true, authorization_expired: true, checksum_mismatch: true,
  size_mismatch: true, format_mismatch: true, invalid_resume: true, mod_asset_path: true, archive_filename_encoding: true,
  archive_path_conflict: true, unsupported_oodle: true, mod_content_missing: true, mod_archive_invalid: true,
  mod_input_invalid: true, target_changed: true, duplicate_target: true, commit_interrupted: true,
};

function safeIncident(incident: DiagnosticIncident): DiagnosticIncident {
  const id = (value?: string) => value && /^[\w.:-]{1,160}$/.test(value) ? safeDiagnosticText(value) : undefined;
  // Keep the selected operation and safe machine identifiers, never transport
  // arbitrary provider messages, mod names or local paths from a task snapshot.
  return {
    command: id(incident.command), jobId: id(incident.jobId), profileId: id(incident.profileId),
    state: id(incident.state), createdAtMs: incident.createdAtMs,
    reason: incident.reason && diagnosticReasons[incident.reason] === true ? incident.reason : undefined,
    diagnostics: incident.diagnostics.filter(line =>
      /^(?:(?:错误码：|Error code: )?[A-Z][A-Z0-9_]{1,99}|(?:消息标识：|Message key: )[\w.]{1,160}|volume: (?:[A-Z]:|\/|dev:\d+)|stage: [a-z]{1,20}|(?:requiredBytes|availableBytes|osError|httpStatus|expectedBytes|actualBytes): \d+)$/.test(line)
      || (/^(?:请求标识：|Request ID: )[\w.:-]{1,160}$/.test(line) && safeDiagnosticText(line))),
  };
}

export function bindDiagnosticExporter(exporter: DiagnosticExporter): void {
  exportBundle = exporter;
}

export function createDiagnosticExportControl(incident?: () => DiagnosticIncident): HTMLElement | null {
  const save = exportBundle;
  if (!save) return null;
  const control = document.createElement('div');
  control.className = 'mc-diagnostic-export';
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = tr('导出诊断 ZIP', 'Export diagnostic ZIP');
  button.title = tr('保存近期日志和错误信息；不会自动发送。', 'Save recent logs and error details. Nothing is sent automatically.');
  const databaseOption = document.createElement('label');
  const includeDatabases = document.createElement('input');
  includeDatabases.type = 'checkbox';
  databaseOption.append(includeDatabases, tr('包含数据库快照（未脱敏）', 'Include database snapshots (not redacted)'));
  databaseOption.title = tr(
    '额外导出完整模组库和任务数据库，可能包含个人路径、配置和任务记录。只发给信任的排查人员。',
    'Include the full mod library and job databases. They may contain personal paths, settings, and task history. Share only with trusted recipients.',
  );
  const status = document.createElement('div');
  status.setAttribute('role', 'status');
  button.addEventListener('click', async () => {
    button.disabled = true;
    includeDatabases.disabled = true;
    status.textContent = tr('正在准备诊断包…', 'Preparing diagnostics…');
    try {
      const path = await save(incident ? safeIncident(incident()) : undefined, includeDatabases.checked);
      status.textContent = path === null ? '' : tr(
        `已保存到 ${path}。请检查内容后手动发送。`,
        `Saved to ${path}. Review the contents before sharing.`,
      );
    } catch (error) {
      const failure = presentUiError(error, 'host', { operation: tr('导出诊断包', 'Export diagnostics') });
      const panel = document.createElement('div');
      renderUiError(panel, failure.kind === 'generic' ? { ...failure, action: undefined,
        title: tr('未能保存诊断包', 'Could not save diagnostics'),
        description: tr('检查目标磁盘的可用空间及写入权限，换一个文件夹或文件名再导出。', 'Check space and write permissions. Choose a different folder or file name before exporting again.') } : failure, false);
      status.replaceChildren(panel);
    } finally {
      button.disabled = false;
      includeDatabases.disabled = false;
    }
  });
  control.append(button, databaseOption, status);
  return control;
}
