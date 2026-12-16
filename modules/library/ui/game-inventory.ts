import type { InstallationSummary } from '@mintcat/sdk-ts';
import type { UiContext } from '@mintcat/sdk-ui';
import { tr } from '@mintcat/sdk-ui';
import type { DeployTarget } from './library-model';

export interface AvailableGame {
  gameId: string;
  displayName: string;
  variants: Array<{ variantId: string; displayName: string; store?: string; storeAppId?: string }>;
  installations: InstallationSummary[];
  enrolled?: boolean;
  localRemoteGameKey?: string;
  sourceIds: string[];
  roomPakSync?: boolean;
}

export function isDrgMicrosoftStoreVariant(gameId: string | undefined, variant: AvailableGame['variants'][number] | undefined): boolean {
  return gameId === 'game:drg' && variant?.variantId === 'xbox' && variant.store === 'microsoft-store';
}

export function drgMicrosoftStoreManualLaunch(): string {
  return tr('请在 Windows 的 Xbox 应用中手动启动游戏。', 'Launch the game manually from the Xbox app on Windows.');
}

export function librarySession(context: UiContext) {
  const saved = context.state('library', 1, { gameId: '', profileId: '', query: '', jobs: [] as Array<{ jobId: string; profileId: string; deployTarget?: DeployTarget }> });
  return typeof saved.query === 'string' ? saved : { ...saved, query: '' };
}

type GameTarget = { variantId: string; installationId: string };

export function gameTargetPreference(context: UiContext, gameId: string): GameTarget {
  return context.state<GameTarget>(`game-target/${gameId}`, 1, { variantId: '', installationId: '' });
}

export function selectedTarget(context: UiContext, game: AvailableGame): GameTarget {
  const saved = gameTargetPreference(context, game.gameId);
  return {
    variantId: game.variants.find(item => item.variantId === saved.variantId)?.variantId ?? game.variants[0]?.variantId ?? '',
    installationId: game.installations.find(item => item.installationId === saved.installationId)?.installationId ?? game.installations[0]?.installationId ?? '',
  };
}

export function saveTarget(context: UiContext, gameId: string, target: GameTarget): void {
  context.saveState(`game-target/${gameId}`, 1, target);
}

export async function loadAvailableGames(context: UiContext): Promise<AvailableGame[]> {
  const [inventory, first] = await Promise.all([
    context.call('modules.list', {}), context.call('games.list', { pageSize: 100 }),
  ]);
  const registered = [...first.items];
  let cursor = first.nextCursor;
  while (cursor) {
    const page = await context.call('games.list', { pageSize: 100, cursor });
    registered.push(...page.items); cursor = page.nextCursor;
  }
  const games = new Map<string, AvailableGame>(registered.map(game => [game.gameId, {
    gameId: game.gameId, displayName: game.displayName, installations: game.installations, enrolled: true, variants: [], sourceIds: [],
  }]));
  for (const { enabled, game } of inventory.modules) {
    if (!enabled || !game || !Array.isArray(game.descriptor.variants)) continue;
    const variants: AvailableGame['variants'] = game.descriptor.variants.flatMap(value => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
      const { variantId, displayName, store, storeAppId } = value as Record<string, unknown>;
      if (typeof variantId !== 'string' || typeof displayName !== 'string') return [];
      const localizedDisplayName = displayName === 'Steam Release'
        ? tr('Steam 正式版', 'Steam release')
        : displayName === 'Steam Playtest'
          ? tr('Steam 测试版', 'Steam playtest')
          : displayName;
      return [{ variantId, displayName: localizedDisplayName, ...(typeof store === 'string' ? { store } : {}), ...(typeof storeAppId === 'string' ? { storeAppId } : {}) }];
    });
    const sourceIds: string[] = [];
    let localRemoteGameKey: string | undefined;
    if (Array.isArray(game.descriptor.sourceBindings)) {
      for (const value of game.descriptor.sourceBindings) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        const { sourceId, remoteGameKey } = value as Record<string, unknown>;
        if (typeof sourceId !== 'string') continue;
        sourceIds.push(sourceId);
        if (sourceId === 'local' && typeof remoteGameKey === 'string') localRemoteGameKey = remoteGameKey;
      }
    }
    const existing = games.get(game.gameId);
    games.set(game.gameId, { gameId: game.gameId, displayName: game.displayName, variants, sourceIds,
      installations: existing?.installations ?? [],
      enrolled: existing?.enrolled ?? false,
      ...(game.bundledResourceIds?.includes('resource.drg.paksync') ? { roomPakSync: true } : {}),
      ...(localRemoteGameKey ? { localRemoteGameKey } : {}),
    });
  }
  return [...games.values()];
}
