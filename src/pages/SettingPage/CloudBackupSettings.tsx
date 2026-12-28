import { t } from "i18next";
import React from "react";
import { Button, Card, Divider, Flex, Input, message, Modal, Space, Table, Tag, Typography } from "antd";
import {
    CloudUploadOutlined,
    DeleteOutlined,
    DownloadOutlined,
    EditOutlined,
    ReloadOutlined,
    RollbackOutlined,
} from "@ant-design/icons";
import { remove } from "@tauri-apps/plugin-fs";

import { CloudBackupApi, type CloudBackupRecord } from "@/apis/mintcat";
import { MessageBox } from "@/components/MessageBox";
import { confirmLibraryImport } from "@/components/LibraryImport";
import {formatBytes} from "@/utils/formatBytes";

const { Text } = Typography;

function formatDate(value?: string): string {
    if (!value) {
        return "-";
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
        return value;
    }
    return date.toLocaleString();
}

function formatError(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    return String(error);
}

export function CloudBackupSettings() {
    const [note, setNote] = React.useState<string>("");
    const [backups, setBackups] = React.useState<CloudBackupRecord[]>([]);
    const [loading, setLoading] = React.useState(false);
    const [backingUp, setBackingUp] = React.useState(false);
    const [downloadId, setDownloadId] = React.useState<string | null>(null);
    const [restoreId, setRestoreId] = React.useState<string | null>(null);
    const [deleteId, setDeleteId] = React.useState<string | null>(null);
    const [renameTarget, setRenameTarget] = React.useState<CloudBackupRecord | null>(null);
    const [renameValue, setRenameValue] = React.useState("");
    const [renaming, setRenaming] = React.useState(false);
    const busy = loading || backingUp || renaming || !!(downloadId || restoreId || deleteId);

    const loadBackups = async () => {
        setLoading(true);
        try {
            const list = await CloudBackupApi.listBackups();
            setBackups(list);
        } catch (error) {
            setBackups([]);
            message.error(`${t("Backup List Failed")}: ${formatError(error)}`);
        } finally {
            setLoading(false);
        }
    };

    React.useEffect(() => {
        loadBackups().then();
    }, []);

    const onBackupNow = async () => {
        setBackingUp(true);
        try {
            await CloudBackupApi.createBackup(note);
            message.success(t("Backup Created"));
            setNote("");
            await loadBackups();
        } catch (error) {
            message.error(`${t("Backup Failed")}: ${formatError(error)}`);
        } finally {
            setBackingUp(false);
        }
    };

    const onDownload = async (item: CloudBackupRecord) => {
        setDownloadId(item.id);
        try {
            if (await CloudBackupApi.downloadBackup(item)) {
                message.success(t("Backup Downloaded"));
            }
        } catch (error) {
            message.error(`${t("Backup Download Failed")}: ${formatError(error)}`);
        } finally {
            setDownloadId(null);
        }
    };

    const onRestore = async (item: CloudBackupRecord) => {
        setRestoreId(item.id);
        let path: string | undefined;
        try {
            path = await CloudBackupApi.stageRestore(item);
            if (await confirmLibraryImport(path)) {
                message.success(t("Backup Restored"));
            }
        } catch (error) {
            message.error(`${t("Backup Restore Failed")}: ${formatError(error)}`);
        } finally {
            if (path) {
                try {
                    await remove(path);
                } catch {
                    message.warning(t("cloudBackup.error.cleanup_failed"));
                }
            }
            setRestoreId(null);
        }
    };

    const onRename = async () => {
        if (!renameTarget || !renameValue.trim() || busy) return;
        setRenaming(true);
        try {
            await CloudBackupApi.renameBackup(renameTarget.id, renameValue);
            setRenameTarget(null);
            message.success(t("Backup Renamed"));
            await loadBackups();
        } catch (error) {
            message.error(`${t("Backup Rename Failed")}: ${formatError(error)}`);
        } finally {
            setRenaming(false);
        }
    };

    const onDelete = async (item: CloudBackupRecord) => {
        const confirmed = await MessageBox.confirm({
            title: t("Delete"),
            content: `${t("Delete Backup Confirm")} ${item.note || formatDate(item.createdAt)}`,
            okButtonProps: { danger: true },
        });
        if (!confirmed) {
            return;
        }
        setDeleteId(item.id);
        try {
            await CloudBackupApi.deleteBackup(item.id, confirmed);
            message.success(t("Backup Deleted"));
            await loadBackups();
        } catch (error) {
            message.error(`${t("Backup Delete Failed")}: ${formatError(error)}`);
        } finally {
            setDeleteId(null);
        }
    };

    return (
        <Card title={t("Cloud Backup")} style={{ marginBottom: "10px" }}>
            <Typography.Paragraph type="secondary">{t("cloudBackup.scope")}</Typography.Paragraph>
            <Space.Compact style={{ width: "100%", marginBottom: 16 }}>
                <Input
                    value={note}
                    disabled={busy}
                    onChange={(event) => setNote(event.target.value)}
                    placeholder={t("backup.optionalNote")}
                    style={{ flex: 1 }}
                />
                <Button
                    type="primary"
                    icon={<CloudUploadOutlined />}
                    loading={backingUp}
                    disabled={busy}
                    onClick={onBackupNow}
                >
                    {t("Backup Now")}
                </Button>
                <Button
                    icon={<ReloadOutlined />}
                    loading={loading}
                    disabled={busy}
                    onClick={loadBackups}
                >
                    {t("Refresh")}
                </Button>
            </Space.Compact>
            <Divider />
            <Flex vertical gap={12}>
                <Text strong>{t("Backup History")}</Text>
                <Table
                    loading={loading}
                    dataSource={backups}
                    rowKey="id"
                    size="small"
                    scroll={{ x: 820 }}
                    pagination={false}
                    locale={{ emptyText: t("No backups yet") }}
                    columns={[
                        {
                            title: t("Time"),
                            dataIndex: "createdAt",
                            key: "createdAt",
                            width: 180,
                            render: (value: string) => formatDate(value),
                        },
                        {
                            title: t("Size"),
                            dataIndex: "size",
                            key: "size",
                            width: 100,
                            render: (value: number) => formatBytes(value),
                        },
                        {
                            title: t("Version"),
                            dataIndex: "appVersion",
                            key: "appVersion",
                            width: 80,
                            render: (value: string) => value ? <Tag color="purple">{value}</Tag> : "-",
                        },
                        {
                            title: t("Note"),
                            dataIndex: "note",
                            key: "note",
                            ellipsis: true,
                            render: (value: string) => value || "-",
                        },
                        {
                            title: t("Actions"),
                            key: "actions",
                            width: 335,
                            render: (_: unknown, item: CloudBackupRecord) => (
                                <Space size={0}>
                                    <Button
                                        type="text"
                                        size="small"
                                        icon={<EditOutlined />}
                                        disabled={busy}
                                        onClick={() => {
                                            setRenameTarget(item);
                                            setRenameValue(item.note ?? "");
                                        }}
                                    >
                                        {t("Rename")}
                                    </Button>
                                    <Button
                                        type="text"
                                        size="small"
                                        icon={<DownloadOutlined />}
                                        loading={downloadId === item.id}
                                        disabled={busy}
                                        onClick={() => onDownload(item)}
                                    >
                                        {t("Download")}
                                    </Button>
                                    <Button
                                        type="text"
                                        size="small"
                                        icon={<RollbackOutlined />}
                                        loading={restoreId === item.id}
                                        disabled={busy}
                                        onClick={() => onRestore(item)}
                                    >
                                        {t("Restore")}
                                    </Button>
                                    <Button
                                        type="text"
                                        size="small"
                                        danger
                                        icon={<DeleteOutlined />}
                                        loading={deleteId === item.id}
                                        disabled={busy}
                                        onClick={() => onDelete(item)}
                                    >
                                        {t("Delete")}
                                    </Button>
                                </Space>
                            ),
                        },
                    ]}
                />
            </Flex>
            <Modal
                title={t("Rename")}
                open={!!renameTarget}
                onOk={onRename}
                onCancel={() => setRenameTarget(null)}
                confirmLoading={renaming}
                okButtonProps={{ disabled: !renameValue.trim() }}
                cancelButtonProps={{ disabled: renaming }}
                closable={!renaming}
                keyboard={!renaming}
                maskClosable={!renaming}
            >
                <Input
                    value={renameValue}
                    disabled={renaming}
                    placeholder={t("Backup Note")}
                    onChange={event => setRenameValue(event.target.value)}
                    onPressEnter={onRename}
                />
            </Modal>
        </Card>
    );
}
