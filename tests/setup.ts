// Loaded before the tests (bunfig.toml): gives every test file a time limit of 30 s, not bun's 5 s.
//
// The store tests that build large graphs take 1-3 s on a CI runner, and a slow runner can take four times
// as long: such a test failed a pull request, and later main, with changes that had nothing to do with it
// (docs/guides/bug-record.md). A limit is there to stop a hung test, not to measure speed; speed has
// its own tests.
//
// In bun 1.4.0 setDefaultTimeout holds only for the file that is being loaded, so calling it here reaches
// the first test file alone, and bunfig.toml has no setting for it. So each test file is given the call as
// it is loaded, on its first line, which leaves its line numbers as they are. It covers hooks too.
// tests/setup.test.ts checks this, with a short limit.
import { plugin } from 'bun';

const limit = Number(process.env.AXIOMFORGE_TEST_LIMIT_MS ?? 30_000);

plugin({
  name: 'test time limit',
  setup(build) {
    build.onLoad({ filter: /\.test\.tsx?$/ }, async ({ path }) => ({
      loader: path.endsWith('x') ? 'tsx' : 'ts',
      contents: `import { setDefaultTimeout as __limit } from 'bun:test'; __limit(${limit}); ${await Bun.file(path).text()}`,
    }));
  },
});
