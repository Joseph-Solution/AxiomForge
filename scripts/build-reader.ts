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

if (process.argv.includes('--release')) {
  const host = Bun.spawnSync(['rustc', '-vV']).stdout.toString().match(/^host: (.+)$/m)?.[1];
  if (!host) throw new Error('Could not determine the Rust host target');
  const target = process.env.TAURI_ENV_TARGET_TRIPLE ?? host;
  const targets = target === 'universal-apple-darwin' ? ['aarch64-apple-darwin', 'x86_64-apple-darwin'] : [target];
  for (const triple of targets) {
    const built = Bun.spawnSync([
      'cargo', 'build', '--release', '-p', 'axiomforge-reader', '--message-format=json-render-diagnostics',
      ...(triple === host && !process.env.CARGO_BUILD_TARGET ? [] : ['--target', triple]),
    ], { cwd: resolve(root, 'src-tauri'), stderr: 'inherit' });
    if (built.exitCode !== 0) throw new Error('Could not build the reader');
    const exe = built.stdout.toString().trim().split('\n').map((line) => JSON.parse(line))
      .find((event) => event.reason === 'compiler-artifact' && event.target.name === 'axiomforge-reader' && event.executable)?.executable;
    if (!exe) throw new Error('Cargo did not report the built reader');
    const embedded = Bun.file(resolve(root, 'dist-agent', triple, exe.split(/[\\/]/).at(-1)!));
    const bytes = await Bun.file(exe).bytes();
    if (!(await embedded.exists()) || !Buffer.from(bytes).equals(await embedded.bytes())) await Bun.write(embedded, bytes);
  }
}
