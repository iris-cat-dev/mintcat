import { defineConfig, type BuildOptions, type Plugin } from 'vite';
import { fileURLToPath } from 'node:url';

function dependencyPath(id: string): string {
  const marker = '/node_modules/';
  const index = id.lastIndexOf(marker);
  return index === -1 ? '' : id.slice(index + marker.length);
}

const stripClientDirectives: Plugin = {
  name: 'mintcat:strip-antd-client-directives',
  apply: 'build',
  enforce: 'pre',
  transform(code, id) {
    if (!/^(?:antd|@ant-design\/icons)\/es\/.+\.js$/.test(dependencyPath(id))) return;
    const directive = /^(['"])use client\1;(?=\r?\n|$)/.exec(code);
    if (!directive) return;
    // The desktop never runs RSC. Keep every surviving source position unchanged.
    return { code: ' '.repeat(directive[0].length) + code.slice(directive[0].length), map: null };
  },
};

function desktopOutput() {
  let chunks: Map<string, string> | undefined;
  return {
    onlyExplicitManualChunks: true,
    manualChunks(id, { getModuleIds, getModuleInfo }) {
      if (!chunks) {
        const assignments = new Map<string, string>();
        const startup = new Set<string>();
        function visitStatic(roots: Iterable<string>, visit: (id: string) => boolean) {
          const pending = [...roots];
          while (pending.length) {
            const next = pending.pop()!;
            const module = getModuleInfo(next);
            if (module && !module.isExternal && visit(next)) {
              for (const dependency of module.importedIds) pending.push(dependency);
            }
          }
        }

        // Only split vendors already reachable at startup; leave lazy imports to Rollup.
        visitStatic([...getModuleIds()].filter(id => getModuleInfo(id)?.isEntry), id => {
          if (startup.has(id)) return false;
          startup.add(id);
          return true;
        });
        const vendors = [...startup].filter(id => dependencyPath(id) !== '');
        function split(name: string, pattern: RegExp) {
          visitStatic(vendors.filter(id => pattern.test(dependencyPath(id))), id => {
            if (assignments.has(id)) return false;
            assignments.set(id, name);
            return true;
          });
        }

        // Claim static dependencies from the bottom up so chunks cannot import
        // app code for vendor helpers or form a cycle with later vendor chunks.
        split('react-runtime', /^(?:react|react-dom|scheduler)\//);
        split('icons-outlined', /^@ant-design\/icons-svg\/es\/asn\/.+Outlined\.js$/);
        split('icons-filled-twotone', /^@ant-design\/icons-svg\/es\/asn\//);
        split('icons-react', /^@ant-design\/icons\//);
        split('antd-table-picker', /^@rc-component\/(?:table|picker)\//);
        split('antd-primitives', /^(?:@rc-component\/|@ant-design\/react-slick\/)/);
        split('antd-styles', /^antd\/es\/(?:[^/]+\/)?style\//);
        split('antd-form-controls', /^antd\/es\/(?:calendar|cascader|color-picker|date-picker|form|mentions|transfer|tree-select)\//);
        split('antd-components', /^antd\/es\//);
        chunks = assignments;
      }
      return chunks.get(id);
    },
  } satisfies NonNullable<NonNullable<BuildOptions['rollupOptions']>['output']>;
}

export default defineConfig({
  publicDir: false,
  plugins: [stripClientDirectives],
  build: { rollupOptions: { output: desktopOutput() } },
  resolve: {
    alias: {
      '@mintcat/sdk-ui': fileURLToPath(new URL('../../packages/sdk-ui/src/index.ts', import.meta.url)),
      '@mintcat/sdk-ts': fileURLToPath(new URL('../../packages/sdk-ts/src/index.ts', import.meta.url)),
    },
    dedupe: ['react', 'react-dom', 'antd', '@ant-design/icons'],
  },
  server: { host: '127.0.0.1', port: 1430, strictPort: true },
});
