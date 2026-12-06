import type { PointerEvent, ReactElement } from 'react';
import { getSharedRuntime, tr } from '@mintcat/sdk-ui';
import './library-atlas.css';

type Scene = { gameId: string; displayName: string };
export interface GameChange { from: Scene; to: string; revealing: boolean }
export type BannerActivity = 'installing' | 'uninstalling' | 'complete' | 'launching';

export function GameBanner({ game, change, activity, progressPercent }: {
  game?: Scene;
  change?: GameChange;
  activity?: BannerActivity;
  progressPercent?: number;
}): ReactElement {
  const { React } = getSharedRuntime();
  const h = React.createElement;
  const switching = change && (game?.gameId === change.to || game?.gameId === change.from.gameId) ? change : undefined;
  const scene = switching && !switching.revealing ? switching.from : game;
  const outgoing = switching?.revealing && scene?.gameId === switching.to ? switching.from : undefined;
  function plate(item: Scene | undefined, leaving = false): ReactElement {
    const drg = item?.gameId === 'game:drg';
    return h(leaving ? 'div' : 'header', { key: item?.gameId ?? 'empty', 'aria-hidden': leaving || undefined,
      className: `library-atlas${drg ? ' library-atlas--drg' : ''}${leaving ? ' atlas-leaving' : ''}` },
      h('span', { className: 'library-atlas-art', 'aria-hidden': true }),
      h('div', { className: 'library-survey', 'aria-hidden': true },
        h('span', { className: 'survey-dust' }), h('span', { className: 'survey-dust survey-dust--far' }), h('span', { className: 'survey-lamp' })),
      h('span', { className: 'library-atlas-kicker', 'aria-hidden': true }, drg ? 'HOXXES IV' : tr('矿物图鉴', 'MINERAL ATLAS')),
      h('h2', { title: item?.displayName }, item?.displayName ?? tr('选择游戏', 'Select a game')),
      drg ? null : h('span', { className: 'library-atlas-caption', 'aria-hidden': true }, tr('图 01 / 石英', 'FIG. 01  /  QUARTZ')),
      !leaving && activity && progressPercent !== undefined ? h('div', { className: 'library-atlas-energy', 'aria-hidden': true },
        h('span', {
          className: 'library-atlas-energy-fill',
          style: { width: `${Math.max(0, Math.min(100, progressPercent))}%` },
        })) : null);
  }
  return h('div', {
    className: `atlas-stage${outgoing ? ' atlas-stage--switch' : ''}`,
    'data-activity': activity || undefined,
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      const stage = event.currentTarget, box = stage.getBoundingClientRect();
      stage.style.setProperty('--lamp-x', `${event.clientX - box.left}px`);
      stage.style.setProperty('--lamp-y', `${event.clientY - box.top}px`);
    },
  }, plate(scene), outgoing && plate(outgoing, true));
}
