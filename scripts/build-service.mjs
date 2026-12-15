// Bundles a backend service (api | workers) into apps/<service>/dist/main.mjs with esbuild.
// Workspace packages (@equip-gpu/*) are bundled from TypeScript sources; third-party packages stay external
// and are resolved from node_modules at runtime. Usage: node scripts/build-service.mjs api
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const service = process.argv[2];
if (!['api', 'workers'].includes(service ?? '')) {
  process.stderr.write('Usage: node scripts/build-service.mjs <api|workers>\n');
  process.exit(2);
}
const root = fileURLToPath(new URL('..', import.meta.url));
const externalThirdParty = {
  name: 'external-third-party',
  setup(b) {
    b.onResolve({ filter: /^[^./]/ }, (args) => (args.path.startsWith('@equip-gpu/') ? undefined : { path: args.path, external: true }));
  },
};
const result = await build({
  entryPoints: [`${root}apps/${service}/src/main.ts`],
  outfile: `${root}apps/${service}/dist/main.mjs`,
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  sourcemap: true,
  legalComments: 'none',
  plugins: [externalThirdParty],
  logLevel: 'warning',
  metafile: true,
});
const bytes = Object.values(result.metafile.outputs).reduce((s, o) => s + o.bytes, 0);
process.stdout.write(`Built apps/${service}/dist/main.mjs (${Math.round(bytes / 1024)} KiB)\n`);
