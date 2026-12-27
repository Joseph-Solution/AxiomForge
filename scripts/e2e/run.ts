// End-to-end runner: the same user flows on every platform, then a parity table.
//
//   bun run e2e                 # browser and desktop
//   bun run e2e browser         # just one platform
//   bun run e2e desktop F16 F17 # just some flows (ids from docs/plan/feature-matrix.md)
//
// A flow that could not run is BLOCKED, not FAIL (runner.ts). The exit code is 0 only if all of them passed.
// The results are also kept as e2e-artifacts/report-<platform>.json, for a program to read.
// The desktop platform needs a current release build: `bun tauri build --no-bundle` first.
// See docs/guides/dev-process.md (Test layers) for what this layer can and cannot prove.

import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sleep } from './cdp';
import { ARTIFACTS, describePage, withTimeout } from './describe';
import { EXPECTED_PROBLEMS, flows, reload, selectFlows, type Flow } from './flows';
import { platformReports, resultTable, runFlows, summary, type Harness, type RunContext, type WindowSize } from './runner';
import { AppStartError, launchBrowser, launchDesktop, releaseAll, removeWhenFree, slowDown, type Platform, type Target } from './targets';

const args = process.argv.slice(2);
const platforms = (['browser', 'desktop'] as const).filter((p) => args.length === 0 || args.includes(p) || !args.some((a) => a === 'browser' || a === 'desktop'));
const only = args.filter((a) => /^[FD]\d+$/.test(a));
const selected = selectFlows(flows, only);
const added = selected.filter((f) => only.length > 0 && !only.includes(f.id)).map((f) => f.id);
if (added.length) console.log(`also running ${added.join(', ')}: the requested flows build on them`);

/** A flow that hangs (e.g. a CDP reply that never comes) fails instead of stalling the run. */
const FLOW_TIMEOUT_MS = 60_000;

/** Where a failed flow left the page, and what the app printed (describe.ts). */
async function describeFailure(target: Target, id: string): Promise<string> {
  const lines = await describePage(target.page, `${target.platform}-${id}`);
  await sleep(300); // an app that ended: its exit code comes a moment after its page is gone
  const printed = target.recentOutput().split(/\r?\n/).slice(-15).join('\n        ');
  if (printed) lines.push(`the app printed:\n        ${printed}`);
  return `\n      ${lines.join('\n      ')}`;
}

// Only this run's failures and reports. The other platform's stay: it may be running beside this one.
mkdirSync(ARTIFACTS, { recursive: true });
for (const file of readdirSync(ARTIFACTS)) if (platforms.some((p) => file.startsWith(`${p}-`) || file === `report-${p}.json`)) rmSync(join(ARTIFACTS, file), { force: true });

/** What git has checked out (scripts and tests included); null without git. */
function checkedOut(): RunContext['commit'] {
  const git = (...command: string[]) => {
    const { exitCode, stdout } = Bun.spawnSync(['git', ...command], { cwd: import.meta.dir, stderr: 'ignore' });
    if (exitCode !== 0) throw new Error(`git ${command[0]} failed`);
    return stdout.toString().trim();
  };
  try {
    return { id: git('rev-parse', 'HEAD'), changed: git('status', '--porcelain') !== '' };
  } catch {
    return null;
  }
}

const context: RunContext = { commit: checkedOut(), startedAt: new Date(), windows: {} };

/** The folder made for a flow with its own launch, removed when that ends. */
const roots = new Map<string, string>();

/** An interrupted run leaves nothing behind: no browser or app, started or still starting, and no scratch folder. */
let interrupted = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    interrupted = true;
    void releaseAll()
      .then(() => Promise.all([...roots.values()].map((root) => removeWhenFree(root))))
      .finally(() => process.exit(130));
  });
}
async function removeRoot(own: Flow | undefined): Promise<void> {
  const root = own && roots.get(own.id);
  if (root) await removeWhenFree(root);
}

/** The shared launch: slowed down and sized as asked (E2E_CPU_SLOWDOWN, E2E_VIEWPORT). */
async function launchShared(platform: Platform): Promise<Target> {
  const target = platform === 'browser' ? await launchBrowser() : await launchDesktop();
  try {
    await slowDown(target.page);
    // E2E_VIEWPORT=1024x700 lays the page out at that size, as on a small screen (a CI runner).
    const viewport = /^(\d+)x(\d+)$/.exec(process.env.E2E_VIEWPORT ?? '');
    if (viewport) {
      await target.page.send('Emulation.setDeviceMetricsOverride', { width: Number(viewport[1]), height: Number(viewport[2]), deviceScaleFactor: 1, mobile: false });
    }
    return target;
  } catch (error) {
    await target.stop();
    throw error;
  }
}

async function launchOwn(platform: Platform, flow: Flow): Promise<Target> {
  if (platform !== 'desktop') throw new Error('a flow with its own launch runs on the desktop only');
  const root = mkdtempSync(join(tmpdir(), `axiomforge-e2e-${flow.id}-`));
  roots.set(flow.id, root);
  try {
    return await launchDesktop(flow.ownLaunch!.prepare?.(root));
  } catch (error) {
    await removeRoot(flow);
    throw error;
  }
}

const harness: Harness = {
  async launch(platform, own) {
    const target = await (own ? launchOwn(platform, own) : launchShared(platform));
    // The first launch: a flow with one of its own can start on another size.
    context.windows[platform] ??= await withTimeout(target.page.evaluate<WindowSize>('({ width: innerWidth, height: innerHeight })'), 5_000, 'the window size').catch(() => undefined);
    return target;
  },
  isAppFault: (error) => error instanceof AppStartError,
  async run(flow, target) {
    const seen = target.page.problems.length;
    await withTimeout(flow.run(target), FLOW_TIMEOUT_MS, flow.id);
    if (flow.ownLaunch) return;
    const unexpected = target.page.problems.slice(seen).filter((p) => !EXPECTED_PROBLEMS.some((re) => re.test(p)));
    if (unexpected.length) throw new Error(`console problems:\n        ${unexpected.join('\n        ')}`);
  },
  async explain(error, target, flow) {
    let message = error instanceof Error ? error.message : String(error);
    if (!flow.ownLaunch && /took over/.test(message)) {
      message += `\n      last commands:\n        ${target.page.recentCommands().slice(-10).join('\n        ')}`;
    }
    return message + (await describeFailure(target, flow.id));
  },
  async recover(target) {
    await withTimeout(target.page.press('Escape'), 5_000, 'Escape').catch(() => {});
    await withTimeout(reload(target.page), 30_000, 'reload').catch(() => {});
  },
  async stop(target, own) {
    await target.stop();
    await removeRoot(own);
  },
  log: (line) => console.log(line),
  now: () => performance.now(),
};

const report = await runFlows(flows, selected, platforms, harness);
if (interrupted) await new Promise(() => {}); // the signal's handler exits, when its clean-up is done
for (const one of platformReports(flows, platforms, report, context)) writeFileSync(join(ARTIFACTS, `report-${one.platform}.json`), `${JSON.stringify(one, null, 2)}\n`);
const { text, exitCode } = summary(report, selected);
console.log(`\n${resultTable(report, selected)}\n\n${text}`);
process.exit(exitCode);
