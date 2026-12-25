import type { UiErrorPresentation } from './error-presentation';
import { tr } from './language';

type Explanation = Pick<UiErrorPresentation, 'kind' | 'title' | 'description' | 'action' | 'retryable'>;

export function downloadProblem(code: string, reason: string, message: string, status: unknown): Explanation | undefined {
  // Older jobs only recorded the transfer message. Never display it as the remedy.
  const legacy = !reason && /^(?:TRANSFER_FAILED|DOWNLOAD_FAILED)$/.test(code) ? message : '';
  const integrity = (title: string, description: string): Explanation => ({
    kind: 'download-integrity', title, description, retryable: false, action: 'downloads',
  });
  if (reason === 'checksum_mismatch' || code === 'CHECKSUM_MISMATCH' || /checksum mismatch|digest mismatch/i.test(legacy)) {
    return integrity(tr('文件校验未通过', 'File verification failed'),
      tr('下载的文件与来源提供的校验值不符。请重新下载；如果仍然失败，请到模组页面检查作者是否更换了文件。', 'The file does not match the checksum from the source. Download it again. If it still fails, check whether the author replaced the file.'));
  }
  if (reason === 'size_mismatch' || code === 'SIZE_MISMATCH' || /size mismatch|length mismatch/i.test(legacy)) {
    return integrity(tr('下载文件大小异常', 'Unexpected file size'),
      tr('文件大小与预期不符或超过下载上限。请核对模组页面上的文件大小和版本，再重新下载。', 'The file size differs from the expected size or exceeds the download limit. Check the size and version on the mod page before downloading again.'));
  }
  if (reason === 'format_mismatch' || reason === 'invalid_resume' || /invalid (?:range|resume)/i.test(legacy)) {
    return reason === 'format_mismatch'
      ? integrity(tr('下载内容不是预期的文件', 'Unexpected file format'), tr('请确认下载链接指向模组文件而非登录页，检查来源授权后重新下载。', 'Check that the link points to a mod file rather than a sign-in page. Check source access before downloading again.'))
      : integrity(tr('无法从上次中断处继续', 'Cannot resume this download'), tr('来源文件可能已更新，或服务器不支持续传。请核对版本，再重新下载。', 'The file may have changed or the server may not support resuming. Check the version and download again.'));
  }
  const network = (title: string, description: string, retryable = false): Explanation => ({
    kind: 'source-network', title, description, retryable, action: 'proxy',
  });
  if (reason === 'invalid_input' && /^(TRANSFER_FAILED|DOWNLOAD_FAILED|INVALID_ARGUMENT|INVALID_DOWNLOAD_PLAN)$/.test(code)) {
    return { kind: 'download-failed', title: tr('下载请求无效或文件信息已变化', 'Invalid or outdated download request'),
      description: tr('请刷新模组列表，核对来源和版本后重新选择要下载的文件。', 'Refresh the mod list and select the file again after checking its source and version.'), action: 'home', retryable: false };
  }
  if (reason === 'network') {
    return network(tr('无法连接下载服务器', 'Cannot reach the download server'),
      tr('请确认能打开模组来源网站。若浏览器可以访问，检查 MintCat 的代理设置后再下载。', 'Check whether the mod site opens in a browser. If it does, check the MintCat proxy before downloading again.'), true);
  }
  if (reason === 'authorization_expired') {
    return { kind: 'download-failed', title: tr('下载链接已过期', 'Download link expired'),
      description: tr('请从模组页面重新发起下载，获取新的链接。不要重复使用原来的临时链接。', 'Start a new download from the mod page rather than reusing the expired link.'), action: 'search', retryable: false };
  }
  if (reason === 'network_timeout' || /timed? ?out/i.test(legacy)) {
    return network(tr('下载连接超时', 'Download timed out'), tr('检查网络和代理，确认能打开模组来源网站后再下载。', 'Check your connection and proxy. Make sure the mod site opens before downloading again.'), true);
  }
  if (reason === 'network_policy') {
    return network(tr('下载地址不受信任', 'Download address not allowed'), tr('请从已启用的模组来源重新选择文件，不要使用第三方跳转链接。', 'Choose the file from an enabled mod source instead of a third-party redirect.'));
  }
  if (reason === 'response_too_large') {
    return { kind: 'download-failed', title: tr('来源返回的内容过大', 'Response exceeds the size limit'),
      description: tr('请核对文件大小，选择较小的版本，或从可信的模组页面下载后本地导入。', 'Check the size, choose a smaller version, or import a file downloaded from a trusted mod page.'), action: 'local', retryable: false };
  }
  if (reason === 'http_status' && typeof status === 'number') {
    if (status === 401 || status === 403) return { kind: 'source-unauthorized', retryable: false, action: 'proxy',
      title: tr('来源拒绝了下载请求', 'Download access denied'),
      description: tr('请确认账号有权访问该文件，重新授权后从模组页面获取新的下载链接。', 'Check that your account can access this file. Reauthorize the source and request a fresh link from the mod page.') };
    if (status === 404 || status === 410) return { kind: 'source-not-found', retryable: false, action: 'search',
      title: tr('来源已找不到这个文件', 'File no longer available'),
      description: tr('文件可能已被作者移除或替换。请在在线模组中查看其他可用版本。', 'The author may have removed or replaced the file. Check Online mods for another version.') };
    if (status === 407) return network(tr('代理服务器要求验证身份', 'Proxy authentication required'),
      tr('请在网络来源中检查代理地址和登录信息，或关闭代理后再下载。', 'Check the proxy address and sign-in details in Network & sources, or turn off the proxy before downloading again.'));
    if (status === 429) return { kind: 'source-rate-limited', retryable: true,
      title: tr('来源暂时限制下载', 'Downloads temporarily limited'),
      description: tr('请求过于频繁。请等一段时间再下载，不要连续提交。', 'Too many requests. Wait before starting another download.') };
    if (status >= 500) return { kind: 'source-unavailable', retryable: true,
      title: tr('下载服务器暂时无法处理请求', 'Download server unavailable'),
      description: tr('请查看来源网站的服务状态。服务恢复后再下载，或选择其他可信来源。', 'Check the mod site’s service status. Download when service returns or choose another trusted source.') };
  }
  return undefined;
}

export function installProblem(reason: string, modName?: string): Explanation {
  if (reason === 'worker_frame_too_large') return { kind: 'install-failed', retryable: false, action: 'diagnostics',
    title: tr('游戏插件的单条消息过大', 'Game plugin message too large'),
    description: tr('游戏插件与后台之间传输的一条消息超过了固定大小限制。可在「诊断与恢复」中查看和导出错误详情。', 'A message between the game plugin and the background service exceeded the fixed size limit. View and export the error details in Diagnostics & recovery.') };
  const mod = (title: string, description: string): Explanation => ({ kind: 'install-mod', title, description, retryable: false });
  if (reason === 'mod_asset_path' || /failed to populate asset registry.*failed to get game path/i.test(reason)) {
    return mod(tr('模组包内的文件路径有误', 'Invalid path inside the mod package'),
      tr('部分文件无法识别，无需更改游戏目录。请换用修正版，或暂时禁用这个模组后安装其他模组。', 'Some files cannot be recognized. Do not change the game folder. Use a fixed version or disable this mod and install the others.'));
  }
  if (reason === 'archive_filename_encoding' || /(?:ZIP entry name|archive entry path) is not UTF-8/i.test(reason)) {
    return mod(tr('无法识别压缩包内的文件名', 'Cannot read names inside the archive'), tr('请更新模组，或用 UTF-8 文件名重新打包后导入。', 'Update the mod or repack it with UTF-8 file names before importing.'));
  }
  if (reason === 'archive_path_conflict' || /duplicate or case-colliding|collides with/i.test(reason)) {
    return mod(tr('压缩包内有重名文件', 'Duplicate files in the archive'), tr('包内有重复或仅大小写不同的路径。请更换版本或暂时禁用该模组。', 'The archive has duplicate paths or paths that differ only in case. Change versions or disable the mod.'));
  }
  if (reason === 'unsupported_oodle' || /Oodle/i.test(reason)) {
    return mod(tr('不支持此模组的压缩格式', 'Unsupported mod compression'), tr('当前版本无法读取 Oodle 压缩文件。请换用其他版本的模组或暂时禁用。', 'Oodle compression is unsupported. Choose another version of the mod or temporarily disable it.'));
  }
  if (reason === 'mod_content_missing' || /not verified|no verified content binding|no immutable input metadata|blob .* not found|artifact/i.test(reason)) {
    return { ...mod(tr('缺少已校验的模组文件', 'Verified mod file unavailable'), tr('在线模组请重新下载，本地模组请从原文件重新导入。也可暂时禁用该模组。', 'Download the online mod again or reimport the original local file. You can also disable the mod temporarily.')), action: 'downloads' };
  }
  if (reason === 'mod_archive_invalid' || /corrupt|invalid archive|invalid ZIP|invalid loader input|invalid Unreal input/i.test(reason)) {
    return mod(tr('模组文件格式不符或压缩包已损坏', 'Invalid or damaged mod archive'), tr('请重新下载或导入原文件。若仍然失败，换用其他版本或暂时禁用该模组。', 'Download or import the original file again. If it still fails, switch versions or disable the mod.'));
  }
  if (reason === 'target_changed') return { kind: 'install-failed', retryable: false, action: 'settings',
    title: tr('游戏文件已发生变化', 'Game files changed'), description: tr('请核对当前游戏目录和版本。保留手动修改的文件，重新检查安装计划，不要强制覆盖。', 'Verify the current game folder and version. Keep any manual edits and review a new plan instead of forcing an overwrite.') };
  if (reason === 'duplicate_target') return { kind: 'install-failed', retryable: false, action: 'home',
    title: tr('多个文件要写入同一位置', 'Conflicting destination files'), description: tr('检查最近添加的模组，停用重复的模组后重新生成安装计划。', 'Check recent additions and disable duplicate mods before preparing a new installation.') };
  if (reason === 'commit_interrupted') return { kind: 'recovery-required', retryable: false, action: 'diagnostics',
    title: tr('写入中断，结果尚未确认', 'Write interrupted; outcome unknown'), description: tr('请保留文件和任务记录，先检查恢复状态，不要再次提交。', 'Keep the files and task history. Check recovery status before submitting again.') };
  if (modName || reason === 'mod_input_invalid') return mod(tr('无法处理模组文件', 'Could not process the mod file'),
    tr('请核对模组版本和原文件。可以先换用其他版本，或暂时禁用该模组。', 'Check the original file and mod version. Switch versions or temporarily disable this mod.'));
  return { kind: 'install-failed', retryable: false, action: 'diagnostics', title: tr('未能完成操作', 'Operation did not finish'),
    description: tr('请先核对游戏目录、已启用的模组和最近一次任务的状态。结果未确认前不要重复操作。', 'Check the game folder, enabled mods and last task status. Do not resubmit before confirming the outcome.') };
}
