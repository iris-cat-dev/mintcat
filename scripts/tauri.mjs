import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform === 'win32') {
  // Cargo changes directories again for the WinGDK hook, so use an absolute path.
  const bin = fileURLToPath(new URL('../target/winlibs/mingw64/bin', import.meta.url));
  if (['gcc', 'ar', 'windres', 'dlltool'].every(tool => existsSync(join(bin, `${tool}.exe`)))) {
    process.env.PATH += delimiter + bin;
  }
}

await import('@tauri-apps/cli/tauri.js');
