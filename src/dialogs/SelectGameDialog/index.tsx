import {useState, useEffect, useImperativeHandle, forwardRef} from 'react';
import {t} from "i18next";
import {Button, Flex, message, Typography, Modal, Tag, Input, Tooltip, theme} from 'antd';
import {FolderOpenOutlined, RocketOutlined, CheckCircleFilled} from "@ant-design/icons";
import {useEventListener, emitEvent, emitVoidEvent} from "@/events";
import {open} from "@tauri-apps/plugin-dialog";

import {GameData} from "@/storage/dao/GameDAO.ts";
import {drgStoreForPak, type DrgStore, IntegrateApi} from "@/apis/IntegrateApi.ts";
import {DialogGameService} from "@/services/DialogGameService.ts";

const {Text} = Typography;
const {useToken} = theme;

export interface SelectGameDialogResult {
    gameId?: number;
    gameData?: GameData;
}

export interface SelectGameDialogRef {
    show: () => void;
}

export const SelectGameDialog = forwardRef<SelectGameDialogRef>((props, ref) => {
    const {token} = useToken();
    const [games, setGames] = useState<GameData[]>([]);
    const [selectedGameId, setSelectedGameId] = useState<number | undefined>();
    const [loading, setLoading] = useState<boolean>(true);
    const [isModalOpen, setIsModalOpen] = useState<boolean>(false);
    const [finding, setFinding] = useState<{gameId: number; store: DrgStore}>();
    const [pendingPaths, setPendingPaths] = useState<Record<number, string>>({});
    const dialogGameService = new DialogGameService();


    const loadGames = async () => {
        try {
            setLoading(true);
            const gamesList = await dialogGameService.getAllGames();

            // 默认选中第一个活跃游戏
            const activeGame = gamesList.find(game => game.isActive);
            const defaultSelectedId = activeGame?.id || (gamesList.length > 0 ? gamesList[0].id : undefined);

            setGames(gamesList);
            setPendingPaths({});
            setSelectedGameId(defaultSelectedId);
        } catch (error) {
            console.error('获取游戏列表失败:', error);
            message.error(t("Failed to load games"));
            setGames([]);
        } finally {
            setLoading(false);
        }
    };

    const handleOk = async () => {
        if (!selectedGameId) {
            await message.warning(t("Please select a game"));
            return;
        }

        const selectedGame = games.find(game => game.id === selectedGameId);
        if (!selectedGame) {
            return;
        }

        try {
            const installPath = pendingPaths[selectedGameId] ?? selectedGame.installPath;
            await dialogGameService.setGameActive(selectedGameId, pendingPaths[selectedGameId]);

            // 发送激活游戏变更事件
            const updatedGame = { ...selectedGame, installPath, isActive: true };
            await emitEvent('active-game-change', updatedGame);

            setPendingPaths({});
            setIsModalOpen(false);
            emitVoidEvent("select-game-dialog-closed");
        } catch (error) {
            console.error('error.updateActiveGame:', error);
            message.error(t("error.updateActiveGame"));
        }
    };

    const handleCancel = () => {
        setPendingPaths({});
        setIsModalOpen(false);
        emitVoidEvent("select-game-dialog-closed");
    };

    useImperativeHandle(ref, () => ({
        show: () => {
            setIsModalOpen(true);
        }
    }));

    const onGameChange = (gameId: number) => {
        setSelectedGameId(gameId);
    };

    const choosePath = (gameId: number, path: string) => {
        setSelectedGameId(gameId);
        setPendingPaths(paths => ({...paths, [gameId]: path}));
    };

    const onGamePathClick = async (gameId: number) => {
        const game = games.find(g => g.id === gameId);
        const currentPath = pendingPaths[gameId] ?? game?.installPath ?? "";
        const isRc = game?.name?.toLowerCase() === 'rc';

        const result = await open({
            defaultPath: currentPath,
            filters: [{
                name: isRc ? 'RogueCore-*' : 'FSD-*',
                extensions: ['pak'],
            }],
            multiple: false,
        });

        if (result) {
            const validDrg = drgStoreForPak(result) && /(?:^|[\\/])FSD[\\/]Content[\\/]Paks[\\/][^\\/]+$/i.test(result);
            const validRc = result.endsWith("RogueCore-Windows.pak");
            if ((isRc && validRc) || (!isRc && validDrg)) {
                choosePath(gameId, result);
            } else {
                message.error(isRc ? t("game.pleaseSelectRoguePak") : t("game.pleaseSelectFsdPak"));
            }
        }
    };

    const onFindGamePathClick = async (game: GameData, store: DrgStore) => {
        const gameName = game.name.toLowerCase();
        const notFound = gameName === "rc" ? "game.roguePakNotFound"
            : store === "steam" ? "game.steamPakNotFound" : "game.xboxPakNotFound";
        setFinding({gameId: game.id!, store});
        try {
            const path = await IntegrateApi.findGamePak(gameName, store);
            if (!path || (gameName === "drg" && drgStoreForPak(path) !== store)) {
                message.error(t(notFound));
                return;
            }
            choosePath(game.id!, path);
        } catch (error) {
            message.error(`${t(notFound)} (${error})`);
        } finally {
            setFinding(undefined);
        }
    };

    // 每次打开弹窗时重新拉取游戏列表（含 installPath），避免配置迁移等操作后路径未刷新
    useEffect(() => {
        if (isModalOpen) {
            loadGames().then();
        }
    }, [isModalOpen]);

    useEventListener("select-game-dialog-open", () => {
        setIsModalOpen(true);
    });

    const renderGameItem = (game: GameData) => {
        const isSelected = selectedGameId === game.id;
        const currentPath = pendingPaths[game.id!] ?? game.installPath ?? "";
        const isDrg = game.name.toLowerCase() === "drg";
        const store = drgStoreForPak(currentPath);

        return (
            <div
                key={game.id}
                onClick={() => onGameChange(game.id!)}
                className={isSelected ? 'select-game-item-selected' : 'select-game-item'}
            >
                {isSelected && (
<div className="select-game-check">
                        <CheckCircleFilled className="select-game-check-icon"/>
                    </div>
                )}

                <Flex vertical gap="middle">
                    <Flex justify="space-between" align="start">
                        <Flex gap="middle" align="center">
                            <div className={isSelected ? 'select-game-icon-selected' : 'select-game-icon'}>
                                <img
                                    src={game.icon}
                                    alt={game.displayName}
                                    className="select-game-icon-img"
                                />
                            </div>
                            <Flex vertical gap={2}>
                                <Text strong className="select-game-name">{game.displayName}</Text>
                                <Flex gap="small" align="center">
                                    <Text type="secondary" className="select-game-id">ID: {game.name}</Text>
                                    {store && <Tag>{store === 'steam' ? 'Steam' : 'Xbox / PC Game Pass'}</Tag>}
                                    {game.isActive && (
                                        <Tag color="success" className="select-game-active-tag">
                                            {t("Active")}
                                        </Tag>
                                    )}
                                </Flex>
                            </Flex>
                        </Flex>
                    </Flex>

<div className={isSelected ? 'select-game-path-selected' : 'select-game-path'} onClick={e => e.stopPropagation()}>
                        <Flex vertical gap="small">
                            <Flex align="center" justify="space-between" wrap>
                                <Text type="secondary" className="select-game-path-label">{t("Install Path")}</Text>
                                <Flex align="center" gap={4}>
                                    <Text type="secondary" className="select-game-path-label">{t("Auto Find")}</Text>
                                    <Button type="link" size="small" disabled={!!finding}
                                            loading={finding?.gameId === game.id && finding?.store === 'steam'}
                                            onClick={() => onFindGamePathClick(game, 'steam')}>Steam</Button>
                                    {isDrg && (
                                        <Button type="link" size="small" disabled={!!finding}
                                                loading={finding?.store === 'microsoft-store'}
                                                onClick={() => onFindGamePathClick(game, 'microsoft-store')}>
                                            Xbox / PC Game Pass
                                        </Button>
                                    )}
                                </Flex>
                            </Flex>
                            <Flex gap="small">
                                <Input
                                    value={currentPath}
                                    placeholder={t(game.name === 'rc' ? 'game.pleaseSelectRoguePak' : 'game.pleaseSelectFsdPak')}
                                    readOnly
                                    className="select-game-path-input"
                                    prefix={<FolderOpenOutlined className="select-game-path-input-icon"/>}
                                />
                                <Tooltip title={t("Browse")}>
                                    <Button
                                        icon={<FolderOpenOutlined/>}
                                        aria-label={t("Browse")}
                                        disabled={!!finding}
                                        onClick={() => onGamePathClick(game.id!)}
                                    />
                                </Tooltip>
                            </Flex>
                        </Flex>
                    </div>
                </Flex>
            </div>
        );
    };

    return (
        <Modal
            title={t("Select Game")}
            open={isModalOpen}
            zIndex={1200}
            closable={!finding}
            keyboard={!finding}
            mask={{closable: !finding}}
            onOk={handleOk}
            onCancel={handleCancel}
            width={520}
            centered
            styles={{
                header: {
                    borderBottom: "none",
                    marginBottom: 0,
                },
                footer: {
                    borderTop: "none",
                    marginTop: 0,
                },
            }}
            footer={[
                <Button key="cancel" onClick={handleCancel} disabled={!!finding}>
                    {t("Cancel")}
                </Button>,
                <Button
                    key="ok"
                    type="primary"
                    onClick={handleOk}
                    disabled={!selectedGameId || loading || !!finding}
                >
                    {t("Confirm")}
                </Button>
            ]}
        >
            <Flex vertical gap="large" className="select-game-modal-body">
                <div className="select-game-list-container">
                    {loading ? (
                        <Flex justify="center" align="center" className="select-game-empty">
                            <Text type="secondary">{t("Loading games...")}</Text>
                        </Flex>
                    ) : games && games.length > 0 ? (
                        <Flex vertical gap="small">
                            {games.map(renderGameItem)}
                        </Flex>
                    ) : (
                        <Flex justify="center" align="center" className="select-game-no-data">
                            <Flex vertical align="center" gap="small">
                                <RocketOutlined className="select-game-no-data-icon"/>
                                <Text type="secondary">
                                    {t("No games available")}
                                </Text>
                            </Flex>
                        </Flex>
                    )}
                </div>
            </Flex>
        </Modal>
    );
});
