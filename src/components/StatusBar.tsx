import { useState, useRef, useEffect } from "react";
import { t } from "i18next";
import { Flex, Progress, ProgressProps, theme } from "antd";
import {useEventListener} from '@/events';
import {operationStatus} from '@/services/OperationStatus';
import { taskQueueAPI } from 'tauri-plugin-task-queue';

const ProgressColors: ProgressProps['strokeColor'] = {
    '0%': '#108ee9',
    '100%': '#87d068',
};

/**
 * 日志级别类型
 */
type LogLevel = 'info' | 'success' | 'warning' | 'error';

/**
 * 状态栏组件
 * 显示应用状态消息和进度条
 *
 * 集中显示任务队列进度；任务发起方只等待各自的终态。
 */
function StatusBar({startup}: {startup: 'loading' | 'ready' | 'failed'}) {
    const { token } = theme.useToken();
    const [message, setMessage] = useState<string | null>(null);
    const [logLevel, setLogLevel] = useState<LogLevel>('info');
    const [percent, setPercent] = useState<number>(0);
    const timerRef = useRef<NodeJS.Timeout | undefined>(undefined);

    /**
     * 获取日志级别对应的颜色
     */
    const getLogLevelColor = (level: LogLevel): string => {
        switch (level) {
            case 'info':
                return token.colorPrimary; // 使用主题主色
            case 'success':
                return '#52c41a'; // Ant Design green
            case 'warning':
                return '#faad14'; // Ant Design orange
            case 'error':
                return '#ff4d4f'; // Ant Design red
            default:
                return '#666'; // Default gray
        }
    };

    // ✅ 自动清理的状态栏日志监听器（支持 backend.* key 与 { key, ...params } 多语言）
    useEventListener('status-bar-log', (msg) => {
        let text: string;
        if (typeof msg === 'string') {
            text = (msg.startsWith('backend.') || msg.startsWith('error.')) ? t(msg) : msg;
        } else if (msg && typeof msg === 'object' && 'key' in msg && typeof (msg as { key: string }).key === 'string') {
            const { key, ...params } = msg as { key: string; [k: string]: unknown };
            text = t(key, params as Record<string, string>);
        } else {
            const raw = (msg as { message?: string })?.message ?? String(msg);
            text = (raw.startsWith('backend.') || raw.startsWith('error.')) ? t(raw) : raw;
        }
        setMessage(text);
        setLogLevel((msg && typeof msg === 'object' && 'level' in msg) ? ((msg as { level?: LogLevel }).level || 'info') : 'info');

        clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
            setMessage(null);
        }, 60000);
    });

    // ✅ 自动清理的进度监听器
    useEventListener('status-bar-percent', (progressPercent) => {
        setPercent(progressPercent);
    });

    useEffect(() => {
        let active = true;
        let unlisten: (() => void) | undefined;

        const setupTaskListener = async () => {
            const unsubscribe = await taskQueueAPI.onTaskUpdated((task) => {
                if (!active) return;
                if (task.status === 'pending') return;
                clearTimeout(timerRef.current);
                setPercent(task.status === 'processing' ? task.progress : 0);

                // 根据任务状态更新消息
                if (task.status === 'processing') {
                    // 优先显示最新的任务消息
                    if (task.messages && task.messages.length > 0) {
                        const latestMessage = task.messages[task.messages.length - 1];
                        setMessage(latestMessage.message);
                        // 将任务消息级别映射到日志级别
                        const levelMap: Record<string, LogLevel> = {
                            'info': 'info',
                            'warning': 'warning',
                            'error': 'error'
                        };
                        setLogLevel(levelMap[latestMessage.level] || 'info');
                    }
                    // 如果没有消息但有步骤信息，显示步骤名称
                    else if (task.current_step) {
                        setMessage(`${task.current_step.name} (${task.current_step.current}/${task.current_step.total})`);
                        setLogLevel('info');
                    }
                    // 否则显示通用消息
                    else {
                        const taskName = task.type || 'Task';
                        setMessage(`${t("Processing")}: ${taskName} (${task.progress}%)`);
                        setLogLevel('info');
                    }
                } else if (task.status === 'failed') {
                    // The initiating action owns the detailed, redacted report.
                    setMessage(t(task.type === 'mod_install' ? 'Installation Failed' :
                        task.type === 'mod_conflict_check' ? 'Conflict check failed' : 'Update Failed'));
                    setLogLevel('error');
                } else if (task.status === 'cancelled') {
                    setMessage(t('Task Cancelled'));
                    setLogLevel('warning');
                } else if (task.status === 'completed') {
                    setMessage(task.messages?.at(-1)?.message || (task.type === 'mod_install' ? t('Installation Finish') : null));
                    setLogLevel('success');
                }
            });
            if (active) unlisten = unsubscribe;
            else unsubscribe();
        };

        void setupTaskListener().catch(error => console.error('[StatusBar] Failed to listen for task updates:', error));

        return () => {
            active = false;
            unlisten?.();
        };
    }, []);

    useEffect(() => () => clearTimeout(timerRef.current), []);

    return (
        <Flex className="status-bar" vertical={true} style={{ borderTop: "1px solid rgba(2, 2, 2, 0.01)" }}>
            <Progress
                className="status-bar-progress"
                strokeColor={ProgressColors}
                showInfo={false}
                size={[-1, 1]}
                percent={percent}
                style={{
                    width: "100%",
                    marginTop: -1,
                    border: 0,
                    padding: 0,
                    borderRadius: 0
                }}
            />
            <div className="status-bar-message" style={{
                lineHeight: "30px",
                marginLeft: "10px",
                color: getLogLevelColor(startup === 'failed' ? 'error' : startup === 'loading' ? 'info' : logLevel)
            }}>
                {startup === 'failed' ? t('error.applicationInitFailed') : startup === 'loading' ? t('Loading') : message ?? t('Ready')}
            </div>
        </Flex>
    );
}

/**
 * 静态方法：发送日志消息到状态栏
 * 支持指定日志级别
 *
 * @example
 * await StatusBar.log("操作完成");
 * await StatusBar.log("操作完成", "success");
 */
StatusBar.log = operationStatus;
StatusBar.info = (message: string) => operationStatus(message);
StatusBar.success = (message: string) => operationStatus(message, 'success');
StatusBar.warning = (message: string) => operationStatus(message, 'warning');
StatusBar.error = (message: string) => operationStatus(message, 'error');

export default StatusBar;
