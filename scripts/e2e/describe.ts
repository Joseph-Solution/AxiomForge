// What a failed flow or start left behind, for a machine nobody can watch: CI prints it and uploads
// e2e-artifacts/. Each part is asked for on its own, so a page that hangs still gets the rest described.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from './cdp';

export const ARTIFACTS = join(import.meta.dir, '../../e2e-artifacts');

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${label} took over ${ms / 1000} s`)), ms))),
  ]);
}

const indent = (lines: string[]) => lines.map((line) => `      ${line.replace(/\n/g, '\n        ')}`).join('\n');

const PAGE_STATE = `JSON.stringify({ url: location.href, title: document.title, document: document.readyState, viewport: innerWidth + 'x' + innerHeight, screen: screen.width + 'x' + screen.height, dpr: devicePixelRatio, focused: document.hasFocus(), visibility: document.visibilityState })`;
const PAGE_BODY = `(document.body?.innerText ?? '').trim().slice(0, 600) + '\\n' + document.documentElement.outerHTML.slice(0, 1200)`;

/** The page's address, state and a screenshot (`<name>.png`); `whole`: also what it shows, logged and was last asked. */
export async function describePage(page: Page, name: string, { whole = false } = {}): Promise<string[]> {
  const lines: string[] = [];
  const add = async (label: string, part: () => Promise<string>, ms: number) => {
    try {
      lines.push(`${label}: ${await withTimeout(part(), ms, label)}`);
    } catch (error) {
      lines.push(`${label}: could not be read (${error instanceof Error ? error.message : String(error)})`);
    }
  };
  // Before asking anything more of it.
  const asked = page.recentCommands().slice(-10);
  await add('page', () => page.evaluate<string>(PAGE_STATE), 5_000);
  if (whole) {
    await add('it shows', () => page.evaluate<string>(PAGE_BODY), 5_000);
    lines.push(`console problems: ${page.problems.slice(-20).join('\n') || 'none'}`, `last commands:\n${asked.join('\n')}`);
  }
  const shot = async () => {
    const { data } = (await page.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
    mkdirSync(ARTIFACTS, { recursive: true });
    const file = join(ARTIFACTS, `${name}.png`);
    writeFileSync(file, Buffer.from(data, 'base64'));
    return file;
  };
  await add('screenshot', shot, 10_000);
  return lines;
}

/** Keeps a report beside the screenshots, and gives it back for the log. */
export function keepReport(name: string, lines: string[]): string {
  const report = indent(lines);
  mkdirSync(ARTIFACTS, { recursive: true });
  writeFileSync(join(ARTIFACTS, `${name}.txt`), `${report}\n`);
  return report;
}

/**
 * What the machine and the app's process are doing (Windows): whether the app answers, its WebView2
 * processes with their debugging port, and what else takes the processor.
 */
export async function describeMachine(pid: number): Promise<string> {
  if (process.platform !== 'win32') return '';
  const script = [
    `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue`,
    `if ($p) { "process: session $($p.SessionId), window '$($p.MainWindowTitle)' handle $($p.MainWindowHandle), responding $($p.Responding), processor $([Math]::Round($p.CPU, 1)) s" } else { "process: gone" }`,
    `$web = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | Where-Object { $_.ParentProcessId -eq ${pid} -or $_.CommandLine -match 'remote-debugging-port' })`,
    `"webview2 processes: $($web.Count)"`,
    `$web | Select-Object -First 3 | ForEach-Object { "  " + $_.CommandLine.Substring(0, [Math]::Min(800, $_.CommandLine.Length)) }`,
    `$ports = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $web.ProcessId -contains $_.OwningProcess }`,
    `"webview2 listening on: $(($ports | ForEach-Object { $_.LocalPort }) -join ', ')"`,
    `$os = Get-CimInstance Win32_OperatingSystem`,
    `"memory free: $([Math]::Round($os.FreePhysicalMemory / 1MB, 1)) of $([Math]::Round($os.TotalVisibleMemorySize / 1MB, 1)) GB; processors: $env:NUMBER_OF_PROCESSORS"`,
    `$busy = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Where-Object { $_.Name -notin '_Total', 'Idle' } | Sort-Object PercentProcessorTime -Descending | Select-Object -First 8`,
    `"busiest now (% of one processor, MB/s of disk): " + (($busy | ForEach-Object { "$($_.Name) $($_.PercentProcessorTime)% $([Math]::Round($_.IODataBytesPersec / 1MB, 1))" }) -join ', ')`,
  ].join('\n');
  const shell = Bun.spawn(['powershell', '-NoProfile', '-NonInteractive', '-Command', script], { stdout: 'pipe', stderr: 'pipe', timeout: 45_000 });
  const [out, err] = await Promise.all([new Response(shell.stdout).text(), new Response(shell.stderr).text()]);
  return `${out}${err}`.trim() || 'the machine could not be described within 45 s';
}
