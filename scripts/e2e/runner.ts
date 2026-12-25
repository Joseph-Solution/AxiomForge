// Runs the selected flows on each platform and says what became of every one, for run.ts. The platforms come
// from outside (`Harness`), so the runner itself is tested without a browser (tests/e2e-runner.test.ts).

import type { Flow } from './flows';
import type { Platform, Target } from './targets';

/** What became of a flow on a platform (docs/guides/dev-process.md#what-a-run-says). */
export type Status =
  /** It ran, and passed. */
  | 'PASS'
  /** It ran, and failed. */
  | 'FAIL'
  /** Selected, but it could not run: its platform didn't start, or a flow it builds on didn't pass. */
  | 'BLOCKED'
  /** Not selected, or its platform wasn't. */
  | 'NOT_RUN'
  /** It isn't for this platform. */
  | 'N/A';

export interface RunReport {
  /** Every flow in the list, selected or not. */
  statuses: Map<string, Record<Platform, Status>>;
  /** Flows that ran and failed. */
  failures: string[];
  /** What kept flows from running, or broke around them: a platform that didn't start, or didn't stop. No verdict on a flow. */
  infrastructure: string[];
  /** How long each flow that ran took, in ms. */
  times: Map<string, Partial<Record<Platform, number>>>;
  /** How long each platform took, its starts and stops included, in ms. */
  durations: Partial<Record<Platform, number>>;
}

/** What a run was made on, for its report file. */
export interface RunContext {
  /** The commit checked out, and whether files were changed since; null when git can't say. */
  commit: { id: string; changed: boolean } | null;
  /** When the run began. */
  startedAt: Date;
  /** What the page was laid out at, by platform; none for one that didn't start. */
  windows: Partial<Record<Platform, WindowSize>>;
}

export interface WindowSize {
  width: number;
  height: number;
}

/** One platform's part of a run, as its file has it (docs/guides/dev-process.md#what-a-run-says). */
export interface PlatformReport {
  format: 'axiomforge-e2e';
  version: 1;
  platform: Platform;
  commit: string | null;
  /** The files differed from that commit; null when git can't say. */
  changed: boolean | null;
  startedAt: string;
  durationMs: number | null;
  window: WindowSize | null;
  /** Every flow in the list, selected or not. `ms` is null for one that didn't run. */
  flows: Array<{ id: string; name: string; status: Status; ms: number | null }>;
  /** As printed: what failed and why, and what kept flows from running. */
  failures: string[];
  infrastructure: string[];
}

export interface Harness {
  /** Starts a platform, ready for a flow; with `own`, for that flow alone. Throws when it can't. */
  launch(platform: Platform, own?: Flow): Promise<Target>;
  /** The app itself didn't come up, though all it needs was there. */
  isAppFault(error: unknown): boolean;
  /** Runs one flow; throws what went wrong. */
  run(flow: Flow, target: Target): Promise<void>;
  /** What to print of a failed flow, taken before `recover`. */
  explain(error: unknown, target: Target, flow: Flow): Promise<string>;
  /** Makes the page ready for the next flow after a failed one. */
  recover(target: Target): Promise<void>;
  /** Ends what `launch` started. */
  stop(target: Target, own?: Flow): Promise<void>;
  log(line: string): void;
  /** The time in ms, from any start. */
  now(): number;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function runFlows(all: Flow[], selected: Flow[], platforms: readonly Platform[], harness: Harness): Promise<RunReport> {
  // Blocked until it has run: whatever ends a platform early, a flow that never ran is never a verdict.
  const statusOf = (flow: Flow, platform: Platform): Status =>
    !flow.platforms.includes(platform) ? 'N/A' : platforms.includes(platform) && selected.includes(flow) ? 'BLOCKED' : 'NOT_RUN';
  const statuses: RunReport['statuses'] = new Map(all.map((flow) => [flow.id, { browser: statusOf(flow, 'browser'), desktop: statusOf(flow, 'desktop') }]));
  const report: RunReport = { statuses, failures: [], infrastructure: [], times: new Map(), durations: {} };

  for (const platform of platforms) {
    const flows = selected.filter((flow) => flow.platforms.includes(platform));
    if (flows.length === 0) continue; // nothing to start it for
    harness.log(`\n== ${platform}`);
    const start = harness.now();
    const ended = () => (report.durations[platform] = Math.round(harness.now() - start));
    const broken = (what: string, error: unknown) => {
      const line = `${what}: ${messageOf(error)}`;
      report.infrastructure.push(`${platform}: ${line}`);
      harness.log(`BLOCKED  ${line}`);
    };
    const failed = (flow: Flow, message: string) => {
      statuses.get(flow.id)![platform] = 'FAIL';
      report.failures.push(`${platform} ${flow.id} ${flow.name}: ${message}`);
      harness.log(`FAIL  ${flow.id} ${flow.name}\n      ${message}`);
    };
    const run = async (flow: Flow, target: Target) => {
      const unmet = (flow.needs ?? []).filter((id) => ['FAIL', 'BLOCKED'].includes(statuses.get(id)![platform]));
      if (unmet.length) {
        harness.log(`BLOCKED  ${flow.id} ${flow.name}\n      it builds on ${unmet.join(', ')}, which didn't pass`);
        return;
      }
      const began = harness.now();
      const took = () => report.times.set(flow.id, { ...report.times.get(flow.id), [platform]: Math.round(harness.now() - began) });
      try {
        await harness.run(flow, target);
        took();
        statuses.get(flow.id)![platform] = 'PASS';
        harness.log(`PASS  ${flow.id} ${flow.name}`);
      } catch (error) {
        took();
        failed(flow, await harness.explain(error, target, flow).catch(() => messageOf(error)));
        if (!flow.ownLaunch) await harness.recover(target);
      }
    };
    /** Starts, runs and stops; a stop that fails is told, and never hides what ran. False if it didn't start. */
    const on = async (what: string, own: Flow | undefined, act: (target: Target) => Promise<void>): Promise<boolean> => {
      let target: Target;
      try {
        target = await harness.launch(platform, own);
      } catch (error) {
        // Started on a folder set up for it, the start is what the flow checks (D06).
        if (own?.ownLaunch?.prepare && harness.isAppFault(error)) failed(own, messageOf(error));
        else broken(`${what} could not start`, error);
        return false;
      }
      try {
        await act(target);
      } finally {
        await harness.stop(target, own).catch((error) => broken(`${what} could not be stopped`, error));
      }
      return true;
    };

    const shared = flows.filter((flow) => !flow.ownLaunch);
    const started =
      shared.length === 0 ||
      (await on('the app', undefined, async (target) => {
        for (const flow of shared) await run(flow, target);
      }));
    ended();
    if (!started) continue; // nor would it for one flow
    // Flows that end the app, or start it on a folder set up for them: one launch each.
    for (const flow of flows) if (flow.ownLaunch) await on(`the app for ${flow.id}`, flow, (target) => run(flow, target));
    ended();
  }
  return report;
}

/** A row for each selected flow. The others are only counted (`summary`). */
export function resultTable(report: RunReport, selected: Flow[]): string {
  const rows = selected
    .map(({ id }) => ({ id, ...report.statuses.get(id)! }))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(({ id, browser, desktop }) => `| ${id} | ${browser} | ${desktop} |`);
  return ['| Flow | Browser | Desktop |', '| :--- | :---: | :---: |', ...rows].join('\n');
}

/** The last line, and the exit code: 0 only when something ran, everything selected passed, and nothing broke. */
export function summary(report: RunReport, selected: Flow[]): { text: string; exitCode: 0 | 1 } {
  const cells = [...report.statuses.values()].flatMap(({ browser, desktop }) => [browser, desktop]);
  const count = (status: Status) => cells.filter((cell) => cell === status).length;
  const [passed, failed, blocked] = [count('PASS'), count('FAIL'), count('BLOCKED')];
  const unselected = report.statuses.size - selected.length;
  const clean = passed > 0 && !failed && !blocked && !report.infrastructure.length;
  const lines = [
    clean ? `All flows passed (${passed})` : passed + failed + blocked === 0 ? 'No flow ran: none of those asked for is for that platform' : `${passed} passed, ${failed} failed, ${blocked} blocked`,
    ...(unselected ? [`${unselected} flow(s) not selected, so not run`] : []),
    ...(report.infrastructure.length ? ['Not the flows’ doing:', ...report.infrastructure.map((line) => `  ${line}`)] : []),
  ];
  return { text: lines.join('\n'), exitCode: clean ? 0 : 1 };
}

/** One report per platform: browser and desktop often run at the same time, as two runs. */
export function platformReports(all: Flow[], platforms: readonly Platform[], report: RunReport, context: RunContext): PlatformReport[] {
  return platforms.map((platform) => ({
    format: 'axiomforge-e2e',
    version: 1,
    platform,
    commit: context.commit?.id ?? null,
    changed: context.commit?.changed ?? null,
    startedAt: context.startedAt.toISOString(),
    durationMs: report.durations[platform] ?? null,
    window: context.windows[platform] ?? null,
    flows: all.map(({ id, name }) => ({ id, name, status: report.statuses.get(id)![platform], ms: report.times.get(id)?.[platform] ?? null })),
    failures: report.failures.filter((line) => line.startsWith(`${platform} `)),
    infrastructure: report.infrastructure.filter((line) => line.startsWith(`${platform}: `)),
  }));
}
