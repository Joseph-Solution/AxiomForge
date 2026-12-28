// Bundles what the reader program runs (src/agent/reader.ts) into dist-agent/, which the program's
// crate embeds when it compiles. Part of `bun run build`.

import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const result = await Bun.build({
  entrypoints: [resolve(root, 'src/agent/reader.ts')],
  outdir: resolve(root, 'dist-agent'),
  target: 'browser',
  format: 'iife',
});
if (!result.success) throw new AggregateError(result.logs, 'The reader bundle failed');
