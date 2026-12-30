import {useState, useSyncExternalStore} from 'react';
import {Button, Modal, Pagination, Space} from 'antd';
import {CheckCircleFilled, CodeOutlined, DownOutlined, ExclamationCircleFilled, LoadingOutlined} from '@ant-design/icons';
import {useTranslation} from 'react-i18next';
import type {TFunction} from 'i18next';
import {
    dismissReport, getReport, retryDownloads, subscribeReports,
    type OperationReport,
} from '@/services/OperationReport';
import './OperationDiagnostics.css';

const PAGE_SIZE = 10;

function readableReason(reason: string, t: TFunction): string {
    if (/\b(?:(?:HTTP|status)\s*:?\s*(?:401|403)|unauthorized|forbidden)\b|^(?:401|403)$/i.test(reason)) return t('operation.auth');
    if (/\b(?:HTTP|status)\s*:?\s*429\b|^429$|too many requests/i.test(reason)) return t('operation.rateLimit');
    if (/\b(?:timeout|timed out|ETIMEDOUT|AbortError)\b/i.test(reason)) return t('operation.timeout');
    if (/failed to fetch|load failed|network(?:error| request failed)|ECONN|ENOTFOUND|DNS error/i.test(reason)) return t('operation.network');
    if (/\bHTTP\s+404\b/i.test(reason)) return t('operation.unavailable');
    if (/\bHTTP\s+5\d\d\b/i.test(reason)) return t('operation.server');
    if (/ENOSPC|not enough space|no space left|disk full/i.test(reason)) return t('operation.diskFull');
    if (/EACCES|EPERM|access (?:is )?denied|permission denied/i.test(reason)) return t('operation.permissions');
    if (/ENOENT|no such file|cannot find the file/i.test(reason)) return t('File Not Found');
    if (/checksum mismatch|hash mismatch|invalid zip|corrupt(?:ed)? archive/i.test(reason)) return t('Downloaded file is corrupted');

    const firstLine = reason.split(/\r?\n/, 1)[0].replace(/^Error:\s*/i, '').trim();
    if (!firstLine || firstLine.length > 180 || /\[REDACTED\]|https?:\/\/|[a-z]:\\|^\W*[\[{]|\b\w{40,}\b|^\w*Error:|^unknown error$/i.test(firstLine)) {
        return t('operation.unknown');
    }
    return firstLine;
}

function IssueList({issues}: Pick<OperationReport, 'issues'>) {
    const {t, i18n} = useTranslation();
    const [page, setPage] = useState(1);
    const start = (page - 1) * PAGE_SIZE;
    return <>
        <ul className="operation-issues" key={page}>
            {issues.slice(start, start + PAGE_SIZE).map((issue, index) => {
                const reason = issue.reason.length < 120 && i18n.exists(issue.reason)
                    ? t(issue.reason) : readableReason(issue.reason, t);
                const raw = reason !== issue.reason && !issue.detail?.includes(issue.reason) ? issue.reason : '';
                const detail = [raw, issue.detail].filter(Boolean).join('\n');
                const initial = issue.initialDetail && issue.initialDetail !== detail && issue.initialDetail !== issue.reason;
                return <li key={index}>
                    {issue.name && <strong>{issue.name}</strong>}
                    <div className="operation-reason">{reason}</div>
                    {(detail || initial) && <details>
                        <summary>
                            <CodeOutlined aria-hidden/>
                            {t('operation.details')}
                            <DownOutlined className="operation-chevron" aria-hidden/>
                        </summary>
                        {detail && <pre>{detail}</pre>}
                        {initial && <pre>{t('operation.initialFailure')}{'\n'}{issue.initialDetail}</pre>}
                    </details>}
                </li>;
            })}
        </ul>
        <Pagination size="small" align="end" hideOnSinglePage showSizeChanger={false}
                    total={issues.length} current={page} pageSize={PAGE_SIZE} onChange={setPage}/>
    </>;
}

function ReportDialog({report}: {report: OperationReport}) {
    const {t} = useTranslation();
    const {id, issues, progress, succeeded, retryCount} = report;
    const done = issues.length === 0;
    const Icon = progress ? LoadingOutlined : done ? CheckCircleFilled : ExclamationCircleFilled;
    let summary: string | undefined;
    if (progress) {
        summary = t('operation.downloading', {current: progress.current, total: retryCount, name: progress.name});
    } else if (succeeded !== undefined) {
        summary = t('operation.result', {succeeded, failed: issues.length});
    }

    return <Modal className="operation-report" open centered width={540} onCancel={() => dismissReport(id)}
                  title={<div className="operation-heading">
                      <span className={`operation-icon ${progress ? 'pending' : done ? 'success' : 'failure'}`}>
                          <Icon aria-hidden/>
                      </span>
                      <span>{done ? t('Download Finished') : report.title}</span>
                      {!summary && <span className="operation-count" role="status">
                          {t('operation.failed', {failed: issues.length})}
                      </span>}
                  </div>}
                  footer={<Space wrap>
                      <Button type={retryCount ? 'default' : 'primary'} onClick={() => dismissReport(id)}>
                          {t(progress ? 'operation.background' : 'operation.close')}
                      </Button>
                      {retryCount > 0 && <Button type="primary" loading={!!progress} onClick={() => retryDownloads(id)}>
                          {t('operation.retry')}
                      </Button>}
                  </Space>}>
        {summary && <div className="operation-summary" role="status">{summary}</div>}
        {!progress && !done && <IssueList key={issues.length} issues={issues}/>}
    </Modal>;
}

export default function OperationDiagnostics() {
    const report = useSyncExternalStore(subscribeReports, getReport);
    return report ? <ReportDialog key={report.id} report={report}/> : null;
}
