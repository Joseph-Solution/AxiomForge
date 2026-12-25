// The code and the documents agree (scripts/docs/check.ts): the feature matrix has the rows of the e2e
// flows, and every link between the two leads somewhere. The documents are kept in a private repository,
// cloned into docs/; without it these are skipped. The checks on the documents alone are kept with them,
// in docs/checks.
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { anchors, cells, linkProblems, matrixProblems } from '../scripts/docs/check';
import { flows } from '../scripts/e2e/flows';

const ROOT = resolve(import.meta.dir, '..');
const DOCS = join(ROOT, 'docs');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
/** Files as Git has them in the repository at `dir`, new ones too, by their path from this one's root. */
function files(dir: string, ...patterns: string[]): Map<string, string> {
  const listed = Bun.spawnSync(['git', 'ls-files', '--cached', '--others', '--exclude-standard', '--', ...patterns], { cwd: join(ROOT, dir) });
  if (listed.exitCode !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  const paths = listed.stdout.toString().split('\n').filter(Boolean).map((path) => (dir ? `${dir}/${path}` : path));
  return new Map(paths.filter((path) => existsSync(join(ROOT, path))).map((path) => [path, read(path)]));
}

const there = existsSync(DOCS);
if (!there) {
  console.log('SKIPPED in tests/docs.test.ts: the feature matrix against the e2e flows, and the links between code and documents. docs/ is not here: the documents are kept in a private repository, cloned into docs/.');
}

describe.skipIf(!there)('the code and the documents', () => {
  test('the feature matrix has the rows and platforms of the e2e flows', () => {
    expect(matrixProblems(read('docs/plan/feature-matrix.md'), flows)).toEqual([]);
  });

  test('every link in the documents, and to them from the code, leads somewhere', () => {
    // docs/ is a repository of its own, ignored by this one, so each lists its own files.
    const documents = files('docs', '*.md');
    const docs = new Map([...files('', '*.md'), ...documents]);
    const code = files('', 'src', 'tests', 'scripts', 'src-tauri', '.github', '*.ts', '*.json', '*.toml', '*.md');
    code.delete('tests/docs.test.ts'); // its examples lead nowhere on purpose
    expect(documents.size).toBeGreaterThan(15);
    expect(code.size).toBeGreaterThan(100);
    expect(linkProblems(docs, code, (path) => existsSync(join(ROOT, path)))).toEqual([]);
  });
});

describe('what the checks refuse', () => {
  const both = ['browser', 'desktop'];
  const matrix = (...rows: string[]) => ['| ID | Feature | Browser | Desktop | Notes |', '| :--- | :--- | :---: | :---: | :--- |', ...rows].join('\r\n');

  test('a row without its flow, a flow without its row, and either one twice', () => {
    const f01 = '| F01 | Starts | ✅ | ✅ | |';
    expect(matrixProblems(matrix(f01), [{ id: 'F01', platforms: both }])).toEqual([]);
    expect(matrixProblems(matrix(f01, '| F02 | Gone | ✅ | ✅ | |'), [{ id: 'F01', platforms: both }])).toEqual(['F02 is in the feature matrix, but no flow has that id']);
    expect(matrixProblems(matrix(f01), [{ id: 'F01', platforms: both }, { id: 'F03', platforms: both }])).toEqual(['flow F03 has no row in the feature matrix']);
    expect(matrixProblems(matrix(f01, f01), [{ id: 'F01', platforms: both }])).toEqual(['F01 has more than one row in the feature matrix']);
    expect(matrixProblems(matrix(f01), [{ id: 'F01', platforms: both }, { id: 'F01', platforms: both }])).toEqual(['F01 is more than one flow']);
  });

  test('a row for another platform than its flow, and a status that is none', () => {
    expect(matrixProblems(matrix('| D01 | Stays | ✅ | ✅ |'), [{ id: 'D01', platforms: ['desktop'] }])).toEqual(["D01 doesn't run on the browser, but its row says ✅, not n/a"]);
    expect(matrixProblems(matrix('| D01 | Stays | n/a | ✅ |'), [{ id: 'D01', platforms: both }])).toEqual(['D01 runs on the browser, but its row says n/a']);
    expect(matrixProblems(matrix('| R01 | Real mouse | yes | 2026 |'), [])).toEqual(['R01 has the status "yes", not one of ✅ 🚧 ⬜ ❌ n/a']);
  });

  test('a link to no file or no heading; examples in code and links out are left alone', () => {
    const docs = new Map([
      ['docs/a.md', '# A page\n[ok](b/c.md#two-words) [here](#a-page) [src](../src/x.ts) [out](https://x.y/z.md#q)\n`[no](example.md)`\n```\n[no](example.md)\n```\n[file](gone.md) [head](b/c.md#gone)'],
      ['docs/b/c.md', '## Two words\n<a id="own"></a>\n[back](../a.md#a-page) [own](#own)'],
    ]);
    const code = new Map([['src/x.ts', '// docs/b/c.md#two-words, docs/b/c.md. docs/gone.md and docs/a.md#gone']]);
    expect(linkProblems(docs, code, (path) => path === 'src/x.ts')).toEqual([
      'docs/a.md: gone.md leads to no file',
      'docs/a.md: b/c.md#gone leads to no heading',
      'src/x.ts: docs/gone.md leads to no file',
      'src/x.ts: docs/a.md#gone leads to no heading',
    ]);
  });

  test('cells and anchors are read as GitHub reads them', () => {
    expect(cells('| `a\\|b` | c |')).toEqual(['`a\\|b`', 'c']);
    expect(cells('not a row')).toBeNull();
    expect([...anchors('## Completing with `]]`\n## E1: a, b\n## Same\n## Same\n```\n# not one\n```')]).toEqual(['completing-with-', 'e1-a-b', 'same', 'same-1']);
  });
});
