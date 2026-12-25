// What an e2e run says of each flow (scripts/e2e/runner.ts): only one that ran is a pass or a failure. The
// platforms are stand-ins, so a start that fails can be played.

import { describe, expect, test } from 'bun:test';
import type { Flow } from '../scripts/e2e/flows';
import { flows as realFlows, selectFlows } from '../scripts/e2e/flows';
import { platformReports, resultTable, runFlows, summary, type Harness } from '../scripts/e2e/runner';
import type { Platform, Target } from '../scripts/e2e/targets';

const flow = (id: string, over: Partial<Flow> = {}): Flow => ({ id, name: `flow ${id}`, platforms: ['browser', 'desktop'], run: async () => {}, ...over });
const fails = async () => {
  throw new Error('wrong text');
};

/** Runs `only` of `all`; `log` has the launches and stops, and `ran` every flow that was started. */
async function play(all: Flow[], only: string[], platforms: Platform[], over: Partial<Harness> = {}) {
  const ran: string[] = [];
  const log: string[] = [];
  const selected = selectFlows(all, only);
  let clock = 0;
  const report = await runFlows(all, selected, platforms, {
    launch: async (platform, own) => {
      log.push(`start ${platform}${own ? ` for ${own.id}` : ''}`);
      return { platform } as Target;
    },
    isAppFault: (error) => String(error).includes('the app'),
    run: async (f, target) => {
      ran.push(`${target.platform} ${f.id}`);
      await f.run(target);
    },
    explain: async (error) => String(error),
    recover: async () => void log.push('recover'),
    stop: async (target, own) => void log.push(`stop ${target.platform}${own ? ` for ${own.id}` : ''}`),
    log: () => {},
    now: () => (clock += 10),
    ...over,
  });
  const said = Object.fromEntries([...report.statuses].map(([id, { browser, desktop }]) => [id, `${browser} ${desktop}`]));
  return { ran, log, said, report, selected, ...summary(report, selected) };
}

const noBrowser: Harness['launch'] = async (platform) => {
  if (platform === 'browser') throw new Error('port 5176 is already in use');
  return { platform } as Target;
};

describe('an e2e run', () => {
  const all = [flow('F01'), flow('F02'), flow('F03', { needs: ['F02'] }), flow('F04'), flow('D01', { platforms: ['desktop'] })];

  test('a subset: what was asked for and what it builds on ran, the rest did not', async () => {
    const { ran, said, exitCode, text, report, selected } = await play(all, ['F03'], ['browser']);
    expect(ran).toEqual(['browser F02', 'browser F03']);
    expect(said).toEqual({ F01: 'NOT_RUN NOT_RUN', F02: 'PASS NOT_RUN', F03: 'PASS NOT_RUN', F04: 'NOT_RUN NOT_RUN', D01: 'N/A NOT_RUN' });
    expect(exitCode).toBe(0);
    expect(text).toBe('All flows passed (2)\n3 flow(s) not selected, so not run');
    expect(resultTable(report, selected).split('\n').slice(2)).toEqual(['| F02 | PASS | NOT_RUN |', '| F03 | PASS | NOT_RUN |']);
  });

  test('a platform that does not start blocks the flows asked for, fails none, and the other platform still runs', async () => {
    const { ran, said, exitCode, report, text } = await play(all, ['F03', 'D01'], ['browser', 'desktop'], { launch: noBrowser });
    expect(ran).toEqual(['desktop F02', 'desktop F03', 'desktop D01']);
    expect(said).toEqual({ F01: 'NOT_RUN NOT_RUN', F02: 'BLOCKED PASS', F03: 'BLOCKED PASS', F04: 'NOT_RUN NOT_RUN', D01: 'N/A PASS' });
    expect(report.failures).toEqual([]);
    expect(report.infrastructure).toEqual(['browser: the app could not start: port 5176 is already in use']);
    expect(exitCode).toBe(1);
    expect(text).toStartWith('3 passed, 0 failed, 2 blocked\n');
    expect(text).toContain('port 5176 is already in use');
  });

  test('the case reported: eight of the real flows asked for, eight blocked', async () => {
    const asked = ['F48', 'F68', 'F69', 'F70', 'F71', 'F72', 'F73', 'F74'];
    const { report, selected, exitCode } = await play(realFlows, asked, ['browser'], { launch: noBrowser });
    const blocked = [...report.statuses].filter(([, { browser }]) => browser === 'BLOCKED').map(([id]) => id);
    expect(blocked).toEqual(selected.map(({ id }) => id));
    expect(asked.every((id) => blocked.includes(id))).toBe(true);
    expect([...report.statuses.values()].some(({ browser, desktop }) => [browser, desktop].includes('FAIL'))).toBe(false);
    expect(exitCode).toBe(1);
  });

  test('a flow that fails: those that build on it are blocked, all the way, and the others run on a clean page', async () => {
    const chain = [flow('F01', { run: fails }), flow('F02', { needs: ['F01'] }), flow('F03', { needs: ['F02'] }), flow('F04')];
    const { ran, said, log, report, exitCode } = await play(chain, [], ['browser']);
    expect(ran).toEqual(['browser F01', 'browser F04']);
    expect(said).toEqual({ F01: 'FAIL NOT_RUN', F02: 'BLOCKED NOT_RUN', F03: 'BLOCKED NOT_RUN', F04: 'PASS NOT_RUN' });
    expect(log).toEqual(['start browser', 'recover', 'stop browser']);
    expect(report.failures).toEqual(['browser F01 flow F01: Error: wrong text']);
    expect(report.infrastructure).toEqual([]);
    expect(exitCode).toBe(1);
    // On the other platform it passed, so nothing is blocked there.
    const onDesktop = flow('F01', { run: async ({ platform }) => void (platform === 'browser' && (await fails())) });
    expect((await play([onDesktop, chain[1]], [], ['browser', 'desktop'])).said).toEqual({ F01: 'FAIL PASS', F02: 'BLOCKED PASS' });
  });

  test('a flow with a launch of its own: blocked if that does not start, failed if the start is what it checks', async () => {
    const own = [flow('D06', { platforms: ['desktop'], ownLaunch: { prepare: (root) => root } }), flow('D07', { platforms: ['desktop'], ownLaunch: {} })];
    const launch = (why: string): Harness['launch'] => async (platform, one) => {
      if (one) throw new Error(why);
      return { platform } as Target;
    };
    const list = [flow('F01'), ...own];
    expect((await play(list, [], ['desktop'])).log).toEqual(['start desktop', 'stop desktop', 'start desktop for D06', 'stop desktop for D06', 'start desktop for D07', 'stop desktop for D07']);
    const appDown = await play(list, [], ['desktop'], { launch: launch('the app exited with code 1') });
    expect(appDown.said).toEqual({ F01: 'NOT_RUN PASS', D06: 'N/A FAIL', D07: 'N/A BLOCKED' });
    const noBuild = await play(list, [], ['desktop'], { launch: launch('no release build') });
    expect(noBuild.said).toEqual({ F01: 'NOT_RUN PASS', D06: 'N/A BLOCKED', D07: 'N/A BLOCKED' });
    expect([appDown.exitCode, noBuild.exitCode]).toEqual([1, 1]);
    // The shared start fails: the same would happen once more for each.
    const starts: string[] = [];
    const down = await play(list, [], ['desktop'], {
      launch: async (_platform, one) => {
        starts.push(one?.id ?? 'shared');
        throw new Error('the app exited with code 1');
      },
    });
    expect(starts).toEqual(['shared']);
    expect(down.said).toEqual({ F01: 'NOT_RUN BLOCKED', D06: 'N/A BLOCKED', D07: 'N/A BLOCKED' });
  });

  test('nothing that ran is a pass by default: no flow for the platform, or a stop that fails', async () => {
    const none = await play(all, ['D01'], ['browser']);
    expect(none.log).toEqual([]);
    expect(none.text).toStartWith('No flow ran');
    expect(none.exitCode).toBe(1);
    // Blocked, whatever by.
    const { report, selected } = await play([flow('F01'), flow('F02')], [], ['browser']);
    report.statuses.get('F02')!.browser = 'BLOCKED';
    expect(summary(report, selected)).toEqual({ text: '1 passed, 0 failed, 1 blocked', exitCode: 1 });
    const stuck = await play(all, ['F01'], ['browser', 'desktop'], {
      stop: async () => {
        throw new Error('still running');
      },
    });
    expect(stuck.said.F01).toBe('PASS PASS');
    expect(stuck.report.infrastructure).toHaveLength(2);
    expect(stuck.exitCode).toBe(1);
  });

  test('the report file: one per platform, with every flow, its time if it ran, and only that platform’s errors', async () => {
    const chain = [flow('F01', { run: fails }), flow('F02', { needs: ['F01'] }), flow('F03'), flow('F04'), flow('D01', { platforms: ['desktop'] })];
    const { report } = await play(chain, ['F02', 'F03'], ['browser', 'desktop'], {
      stop: async ({ platform }) => {
        if (platform === 'desktop') throw new Error('still running');
      },
    });
    const context = { commit: { id: 'abc', changed: true }, startedAt: new Date(0), windows: { browser: { width: 1028, height: 749 } } };
    const [browser, desktop] = platformReports(chain, ['browser', 'desktop'], report, context);
    expect(browser).toEqual({
      format: 'axiomforge-e2e',
      version: 1,
      platform: 'browser',
      commit: 'abc',
      changed: true,
      startedAt: '1970-01-01T00:00:00.000Z',
      durationMs: expect.any(Number),
      window: { width: 1028, height: 749 },
      flows: [
        { id: 'F01', name: 'flow F01', status: 'FAIL', ms: 10 },
        { id: 'F02', name: 'flow F02', status: 'BLOCKED', ms: null },
        { id: 'F03', name: 'flow F03', status: 'PASS', ms: 10 },
        { id: 'F04', name: 'flow F04', status: 'NOT_RUN', ms: null },
        { id: 'D01', name: 'flow D01', status: 'N/A', ms: null },
      ],
      failures: ['browser F01 flow F01: Error: wrong text'],
      infrastructure: [],
    });
    expect(browser.durationMs).toBeGreaterThanOrEqual(20);
    expect(desktop).toMatchObject({ platform: 'desktop', window: null, failures: ['desktop F01 flow F01: Error: wrong text'], infrastructure: ['desktop: the app could not be stopped: still running'] });
    expect(JSON.parse(JSON.stringify(desktop))).toEqual(desktop); // nothing a file can't hold
  });

  test('the report file of a platform that did not start: nothing passed, nothing was timed, and it says why', async () => {
    const { report } = await play(all, ['F01'], ['browser'], { launch: noBrowser });
    const [browser] = platformReports(all, ['browser'], report, { commit: null, startedAt: new Date(0), windows: {} });
    expect(browser).toMatchObject({ commit: null, changed: null, window: null, infrastructure: ['browser: the app could not start: port 5176 is already in use'] });
    expect(browser.flows.map(({ status, ms }) => [status, ms])).toEqual([['BLOCKED', null], ['NOT_RUN', null], ['NOT_RUN', null], ['NOT_RUN', null], ['N/A', null]]);
  });
});
