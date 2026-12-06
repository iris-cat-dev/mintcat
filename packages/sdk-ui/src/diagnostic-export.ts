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
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  button.addEventListener('click', async () => {
    button.disabled = true;
    includeDatabases.disabled = true;
    status.textContent = tr('正在准备诊断包…', 'Preparing diagnostics…');
    try {
      const path = await save(incident?.(), includeDatabases.checked);
      status.textContent = path === null ? '' : tr(
        `已保存到 ${path}。请检查内容后手动发送。`,
        `Saved to ${path}. Review the contents before sharing.`,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      status.textContent = tr(`诊断包保存失败：${detail}`, `Could not save diagnostics: ${detail}`);
    } finally {
      button.disabled = false;
      includeDatabases.disabled = false;
    }
  });
  control.append(button, databaseOption, status);
  return control;
}
