import {t} from 'i18next';
import {operationStatus} from './OperationStatus';

export type OperationIssue = {
    name: string;
    reason: string;
    detail?: string;
    retry?: () => Promise<void>;
};

type ReportedIssue = OperationIssue & {initialDetail?: string};

export type OperationReport = {
    id: number;
    title: string;
    issues: readonly ReportedIssue[];
    retryCount: number;
    progress?: { current: number; name: string };
    succeeded?: number;
};

// Keep concurrent failures separate. Only the head of the queue is visible.
const reports: OperationReport[] = [];
const listeners = new Set<() => void>();
let nextId = 0;

export function subscribeReports(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

export function getReport(): OperationReport | undefined {
    return reports[0];
}

function notify() {
    listeners.forEach(listener => listener());
}

// Download links may carry signed query strings; errors may include request headers.
function redact(text: string): string {
    return text
        .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
        .replace(/(https?:\/\/[^\s?#"'<>]+)[?#][^\s"'<>]*/gi, '$1?[REDACTED]')
        .replace(/((?:authorization|cookie|token|api[-_]?key|password|secret|oauth)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n,}]+)/gi, '$1[REDACTED]')
        .replace(/\bBearer\s+[^\s,"']+/gi, 'Bearer [REDACTED]')
        .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[REDACTED]');
}

function describeError(error: unknown): Pick<OperationIssue, 'reason' | 'detail'> {
    if (error instanceof Error) {
        return {reason: error.message, detail: error.stack};
    }
    if (error && typeof error === 'object') {
        const {message, reason, detail} = error as Record<string, unknown>;
        const text = typeof reason === 'string' ? reason : typeof message === 'string' ? message : '';
        if (text || typeof detail === 'string') {
            return {reason: text, detail: typeof detail === 'string' ? detail : undefined};
        }
        try {
            return {reason: '', detail: JSON.stringify(error, null, 2)};
        } catch {
            return {reason: '', detail: String(error)};
        }
    }
    return {reason: String(error ?? '')};
}

export function diagnosticDetail(error: unknown): string {
    const {detail, reason} = describeError(error);
    return redact(detail || reason);
}

function sanitize(issue: OperationIssue): OperationIssue {
    return {
        name: redact(issue.name),
        reason: redact(issue.reason).trim(),
        detail: issue.detail && redact(issue.detail),
        retry: issue.retry,
    };
}

function enqueue(report: OperationReport) {
    const duplicate = reports.some(other => other.title === report.title &&
        other.issues.length === report.issues.length && other.issues.every((issue, index) => {
            const incoming = report.issues[index];
            return issue.name === incoming.name && issue.reason === incoming.reason &&
                issue.detail === incoming.detail && !!issue.retry === !!incoming.retry;
        }));
    if (!duplicate && reports.push(report) === 1) notify();
}

export function reportIssues(title: string, issues: OperationIssue[]): void {
    if (!issues.length) return;
    enqueue({
        id: ++nextId,
        title: redact(title),
        issues: issues.map(sanitize),
        retryCount: issues.reduce((count, issue) => count + Number(!!issue.retry), 0),
    });
}

export function reportError(title: string, error: unknown): void {
    reportIssues(title, [{name: '', ...describeError(error)}]);
}

export function dismissReport(id: number): void {
    if (getReport()?.id !== id) return;
    reports.shift();
    notify();
}

export async function retryDownloads(id: number): Promise<void> {
    const report = getReport();
    if (report?.id !== id || report.progress || !report.retryCount) return;

    // Run one download at a time; a large failed batch must not flood the downloader.
    const remaining: ReportedIssue[] = [];
    let current = 0;
    let succeeded = 0;
    for (const issue of report.issues) {
        if (!issue.retry) {
            remaining.push(issue);
            continue;
        }
        if (getReport()?.id === id) {
            reports[0] = {...report, progress: {current: ++current, name: issue.name}};
            notify();
        }
        try {
            await issue.retry();
            succeeded++;
        } catch (error) {
            const {reason, detail} = describeError(error);
            remaining.push({
                ...issue,
                reason: reason ? redact(reason).trim() : issue.reason,
                detail: detail ? redact(detail) : undefined,
                initialDetail: issue.initialDetail ?? issue.detail ?? issue.reason,
            });
        }
    }

    const result = {...report, issues: remaining, retryCount: report.retryCount - succeeded, succeeded};
    if (getReport()?.id === id) {
        reports[0] = result;
        notify();
    } else if (remaining.length) {
        // The user sent the retries to the background. Never overwrite a newer report.
        enqueue(result);
    }
    await operationStatus(t('operation.result', {succeeded, failed: remaining.length}), remaining.length ? 'error' : 'success');
}
