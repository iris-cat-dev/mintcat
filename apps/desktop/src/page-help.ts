import { copyTextToClipboard, getSearchShortcutLabel, getSharedRuntime, navigateUi, openExternalUrl, presentUiError, tr, UiErrorDetails, type UiErrorPresentation } from '@mintcat/sdk-ui';
import type { UiNavigationIcon, UiSelection } from '@mintcat/sdk-ui';
import type { ReactElement } from 'react';

interface Guide {
  steps: string[];
  next?: [string, UiNavigationIcon];
  keys?: [string, string][];
}

function pageGuide(route: string, selection: UiSelection | undefined): Guide {
  const search: [string, string] = [getSearchShortcutLabel(), tr('搜索', 'Search')];
  switch (route) {
    case '/mintcat.library/library': return {
      steps: [
        tr('左侧选游戏，顶部选配置。用「同步订阅」从 mod.io 选取订阅，或用「添加模组」导入本地包和链接。', 'Pick a game and profile. Sync subscriptions to choose mods from mod.io, or use Add mods for files and links.'),
        tr('移到序号上勾选，或勾表头全选展开的行。在「房间同步」列指定联机模组；游戏不支持时不显示此列。', 'Hover over row numbers to select mods. The header selects expanded rows. Use Room sync for multiplayer where supported.'),
        tr('检查启用项和顺序，再点「一键安装」。本地文件缺失时，从原位置重新导入或选择保存的副本。', 'Check enabled mods and order before installing. For a missing local file, reimport the original or select a saved copy.'),
      ],
      next: !selection?.profileId ? [tr('关联游戏目录', 'Set up game folder'), 'settings'] : [tr('打开任务中心', 'Open Task Center'), 'downloads'],
      keys: [search, ['Ctrl / ⌘', tr('点选多个', 'Toggle selection')], ['Shift', tr('连选', 'Select range')], ['Esc', tr('清空选择', 'Clear selection')]],
    };
    case '/mintcat.ui.search/search': return {
      steps: [tr('先选游戏和目标配置，再选来源并搜索。', 'Choose a game, target profile and source, then search.'), tr('核对版本后添加。到「任务中心」查看进度、确认下载风险。', 'Check the version before adding. Review progress and download risks in Task Center.')],
      keys: [search], next: [tr('管理来源账号及网络', 'Manage sources and network'), 'proxy'],
    };
    case '/mintcat.library/downloads': return {
      steps: [
        tr('这里记录模组下载、导入、更新和安装。点「待处理」查看等待确认、失败或需要恢复的任务。', 'Track downloads, imports, updates and installations. Select Needs attention to review approvals, failures and recovery.'),
        tr('只确认信任的文件。遇到错误，按提示处理或点「定位模组」核对版本。结果不明时不要重复提交。', 'Only approve files you trust. Follow the suggested action or use Locate mod to check its version. Do not resubmit if the outcome is unknown.'),
        tr('展开「技术详情」可排查问题。在「全部」中清除已结束记录不会删除模组文件。', 'Expand Technical details to investigate. Clearing finished records under All does not delete mod files.'),
      ],
      next: [tr('检查磁盘空间', 'Check disk space'), 'storage'],
    };
    case '/mintcat.desktop/storage': return {
      steps: [tr('选择报错的磁盘，查看可清理内容和保留原因。在线旧版本清理后需要重新下载。', 'Choose the affected drive. Check what will be kept. Clearing old online versions requires downloading them again.'), tr('更改目录只影响新文件，旧内容要单独搬迁。游戏盘空间不足时，需在游戏所在盘腾出空间。', 'Changing folders only affects new files. Move old content separately. Game files need space on the game drive.')],
      next: [tr('打开任务中心', 'Open Task Center'), 'downloads'],
    };
    case '/mintcat.feature.backup/backups': return {
      steps: [
        tr('换电脑或恢复前先导出当前备份。按文件来源选便携恢复、旧版导入或云端快照。', 'Export your current library first. Restore a portable backup, import older data, or choose a cloud snapshot.'),
        tr('展开「云端快照同步」可下载、恢复、重命名或删除备份。恢复前会列出配置供核对，删除只影响云端副本。', 'Open Cloud snapshot sync to download, restore, rename or delete a backup. Review profiles before restoring. Deletion only affects the cloud copy.'),
        tr('替换会覆盖当前库。断连时先检查任务结果，不要再次提交。', 'Replacing overwrites the current library. After a disconnect, check the task outcome before submitting again.'),
      ],
      next: [tr('检查后台与恢复点', 'Check service and recovery points'), 'diagnostics'],
    };
    case '/mintcat.desktop/runtime': return {
      steps: [tr('选择模组来源，按提示关联账号。订阅列表需要使用订阅时的 mod.io 账号。', 'Connect an account for your mod source. Use the same mod.io account you subscribed with.'), tr('网络不通时先检查代理设置。不要把令牌发给他人。', 'Check proxy settings for connection problems. Never share your tokens.')],
      next: [tr('查找在线模组', 'Browse mods'), 'search'],
    };
    case '/mintcat.desktop/settings': return {
      steps: [tr('选择主题立即预览。顶栏的衣服图标也可以切换主题。', 'Select a theme to apply it immediately, or use the shirt in the toolbar.'), tr('需要换游戏或修改目录？左侧可直接打开游戏设置或存储空间。', 'Use Game settings for your installation folder, or Storage to change the cache location.')],
      next: [tr('打开游戏设置', 'Game settings'), 'settings'],
    };
    case '/mintcat.install/tasks': return {
      steps: [tr('核对游戏、配置和目标位置。安装会写入游戏目录，只打包用于导出文件。', 'Check the game, profile and destination. Install writes to the game folder; packaging exports files.'), tr('文件被占用时，请退出游戏并关闭正在使用该文件的程序。', 'For locked files, quit the game and close apps using the file.')],
      next: [tr('检查磁盘空间', 'Check disk space'), 'storage'],
    };
    case '/mintcat.desktop/setup': return {
      steps: [tr('首次使用直接关联游戏。有旧版数据或备份，先选导入，再确认游戏目录。', 'New here? Set up your game. If you have a backup or older data, import it before confirming the game folder.'), tr('跳过不会删除数据。以后可在右上角用户菜单重新打开引导。', 'Skipping does not delete data. Reopen setup from the user menu at any time.')],
    };
    default: return {
      steps: [tr('在左侧选择游戏，自动查找安装目录，或手动选择包含游戏文件的文件夹。', 'Select a game on the left. Detect its installation or choose the folder containing the game files.'), tr('确认版本和启动参数并保存，再回到模组管理选择配置。', 'Confirm the version and launch options, save, then choose a profile in Mod Library.')],
      next: [tr('打开模组管理', 'Open Mod Library'), 'home'],
    };
  }
}

export function PageHelp({ route, selection, connected, close }: {
  route: string; selection?: UiSelection; connected: boolean; close: () => void;
}): ReactElement {
  const { React, Antd, Icons } = getSharedRuntime();
  const h = React.createElement;
  const { message } = Antd.App.useApp();
  const [failure, setFailure] = React.useState<UiErrorPresentation>();
  const docsUrl = 'https://www.mintcat.work/docs/';
  const guide = pageGuide(route, selection);
  const next: Guide['next'] = connected ? guide.next : [tr('打开诊断与恢复', 'Open diagnostics'), 'diagnostics'];
  return h('section', { className: 'mc-page-help' },
    !connected && h('p', { role: 'status' }, tr('尚未连接后台。打开诊断与恢复，选择「启动并诊断」，确认就绪后加载工作台。', 'Not connected. In Diagnostics, choose Start and diagnose, then load the workbench once ready.')),
    h('ol', null, ...guide.steps.map(step => h('li', { key: step }, step))),
    guide.keys && h('div', { className: 'mc-help-keys' }, ...guide.keys.map(([key, text]) => h('span', { key }, h('kbd', null, key), ' ', text))),
    failure && h('div', { role: 'alert' },
      h('p', null, tr('无法打开文档。请将下方地址复制到浏览器。', 'Could not open the guide. Copy this address into your browser.')),
      h('code', { style: { userSelect: 'text' } }, docsUrl),
      h(Antd.Button, { size: 'small', type: 'link', onClick: async () => {
        if (await copyTextToClipboard(docsUrl)) void message.success(tr('已复制', 'Copied'));
        else void message.error(tr('请选择地址手动复制。', 'Select the address and copy it manually.'));
      } }, tr('复制链接', 'Copy link')), h(UiErrorDetails, { error: failure })),
    h('footer', null,
      next && h(Antd.Button, { onClick: () => { close(); navigateUi(next[1]); } }, next[0]),
      h(Antd.Button, { type: 'link', icon: h(Icons.ExportOutlined), onClick: () => {
        setFailure(undefined);
        void openExternalUrl(docsUrl).catch(cause => setFailure(presentUiError(cause)));
      } }, tr('完整文档', 'Full guide'))));
}
