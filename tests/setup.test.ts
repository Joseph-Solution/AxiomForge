import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The limit once reached the first test file only, and nothing said so until a slow CI runner did.
test('the time limit of tests/setup.ts holds in every test file, for tests and hooks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'axiomforge-limit-'));
  try {
    const setup = join(import.meta.dir, 'setup.ts').replaceAll('\\', '/');
    const bunfig = readFileSync(join(import.meta.dir, '../bunfig.toml'), 'utf8');
    expect(bunfig).toContain('"./tests/setup.ts"');
    writeFileSync(join(dir, 'bunfig.toml'), bunfig.replace('./tests/setup.ts', setup));
    const slow = `import { afterAll, test } from 'bun:test';
test('slow test', () => Bun.sleep(1500));
afterAll(() => Bun.sleep(1500));`;
    for (const name of ['a', 'b', 'c']) writeFileSync(join(dir, `${name}.test.ts`), slow);
    const run = Bun.spawn([process.execPath, 'test'], {
      cwd: dir, env: { ...process.env, AXIOMFORGE_TEST_LIMIT_MS: '200' }, stdout: 'pipe', stderr: 'pipe',
    });
    const output = (await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()])).join('\n');
    expect(output.match(/this test timed out after 200ms/g)?.length, output).toBe(3);
    expect(output.match(/hook timed out/g)?.length, output).toBe(3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
