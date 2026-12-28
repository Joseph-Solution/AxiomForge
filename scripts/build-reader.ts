// Bundles what the reader program runs (src/agent/reader.ts) into dist-agent/, which the program's
// crate embeds when it compiles. Part of `bun run build`. A bundle that is there already stays
// untouched, so cargo doesn't compile the program again.

import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const result = await Bun.build({
  entrypoints: [resolve(root, 'src/agent/reader.ts')],
  target: 'browser',
  format: 'iife',
});
if (!result.success) throw new AggregateError(result.logs, 'The reader bundle failed');
const bundle = Bun.file(resolve(root, 'dist-agent/reader.js'));
const text = await result.outputs[0].text();
if (!(await bundle.exists()) || (await bundle.text()) !== text) await Bun.write(bundle, text);
