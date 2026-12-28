// AI agent switch and citations (F106), and desktop reader setup and update (F107).

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CTRL } from '../cdp';
import { launchDesktop, READER_EXE } from '../targets';
import { BOTH, closeTrash, DESKTOP, EDITOR, eventually, expect, expectNotice, listHas, listLacks, openTrash, reload, selectNote, writeRows, type Flow } from './helpers';

const LONG = '01K5Z0E2EAGENTF0NG00000000';
const OTHER = '01K5Z0E2EAGENT0THER0000000';
const TRASHED = '01K5Z0E2EAGENTTRASH0000000';
const MISSING = '01K5Z0E2EAGENTM1SS1NG00000';

const SWITCHED_OFF = 'Reading by AI agents is switched off. The user can switch it on in AxiomForge, under AI agents.';

function startReader(exe: string, ...args: string[]) {
  const child = Bun.spawn([exe, ...args], { stdin: 'pipe', stdout: 'pipe' });
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let rest = '', nextId = 1;
  const send = async (method: string, params: object) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params })}\n`);
    await child.stdin.flush();
    for (;;) {
      const nl = rest.indexOf('\n');
      if (nl >= 0) { const line = rest.slice(0, nl); rest = rest.slice(nl + 1); return JSON.parse(line) as { result?: { isError?: boolean; content?: Array<{ text: string }>; tools?: unknown[] } }; }
      const { value, done } = await reader.read();
      if (done) throw new Error('the reader ended early');
      rest += value;
    }
  };
  return { send, close: async () => { child.stdin.end(); await child.exited; } };
}

export const agentSwitchFlows: Flow[] = [
  {
    id: 'F106',
    name: 'agent citation in the search box opens a block far down in a long note; on the desktop, the AI agents switch controls a real reader process and survives a reload',
    platforms: BOTH,
    async run({ page, platform, dataDir }) {
      const p = (id: string, text: string) => ({ type: 'paragraph', attrs: { blockId: id }, content: [{ type: 'text', text }] });
      const blocks = [
        ...Array.from({ length: 50 }, (_, i) => p(`e2e-fill-${i}`, `Filler line ${i + 1}`)),
        { type: 'heading', attrs: { blockId: 'e2e-far-h', level: 2 }, content: [{ type: 'text', text: 'Far heading' }] },
        { type: 'bulletList', attrs: { blockId: 'e2e-far-ul' }, content: [{ type: 'listItem', attrs: { blockId: 'e2e-far-li' }, content: [p('e2e-far-lip', 'Far bullet')] }] },
        p('e2e-far-blk', 'Far target block'),
        { type: 'horizontalRule', attrs: { blockId: 'e2e-far-hr' } },
        p('e2e-far-end', 'Last line'),
      ];
      const entity = (id: string, title: string, extra: object = {}) => ({
        id, kind: 'note', title, parentId: null, content: '', props: {}, linkOrigin: null, createdAt: 1, updatedAt: 2,
        deletedAt: null, deleteCause: null, hostId: null, plainText: '', linkTargets: [], ...extra,
      });
      const rows = {
        entities: [
          entity(LONG, 'E2E Agent Long', { content: JSON.stringify({ type: 'doc', content: blocks }), plainText: 'Filler line 1\nFar target block' }),
          entity(OTHER, 'E2E Agent Other'),
          entity(TRASHED, 'E2E Secret Trashed', { deletedAt: Date.now(), deleteCause: 'user' }),
        ],
        roles: [],
      };
      await writeRows(page, rows);
      await reload(page);

      const pasteSearch = async (text: string) => { await page.click('input.search'); await page.press('a', CTRL); await page.commit(text); };
      const blockInView = (id: string) => `(() => { const el = document.querySelector('${EDITOR} [data-block-id="${id}"]'); const pane = document.querySelector('.editor-pane')?.getBoundingClientRect(); if (!el || !pane) return false; const r = el.getBoundingClientRect(); return r.height > 0 && r.top >= pane.top && r.bottom <= Math.min(pane.bottom, innerHeight); })()`;

      try {
        await selectNote(page, 'E2E Agent Other');
        await pasteSearch(` (axiomforge:${LONG}#e2e-far-blk). `);
        await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === 'E2E Agent Long'`, 'long note opened');
        await page.waitFor(`document.querySelector('input.search').value === ''`, 'search box cleared');
        await page.waitFor(`${blockInView('e2e-far-blk')} && !!document.querySelector('${EDITOR} .block-revealed')`, 'far block in view and highlighted');

        for (const code of [`axiomforge:${TRASHED}`, `axiomforge:${MISSING}`]) {
          await pasteSearch(code);
          await page.waitFor(`document.querySelector('.search-problem')?.textContent === 'This note isn’t here. It may be in the Trash.'`, `missing message for ${code}`);
          expect((await page.evaluate<string>(`document.querySelector('input.search').value`)) === code, 'box did not keep code');
          expect(!(await page.text('.search-box')).includes('E2E Secret Trashed'), 'trashed name leaked');
          await page.waitFor(listHas('E2E Agent Long'), 'list was searched for code');
        }
        await page.click('.search-toggle');
        await page.click('.pattern-toggle');
        await page.waitFor(`!document.querySelector('.search-problem') && document.body.innerText.includes('No matches.')`, 'pattern mode stayed a search');
        await page.click('.pattern-toggle');
        await page.click('.search-toggle');
        await page.click('input.search');
        await page.press('a', CTRL);
        await page.press('Backspace');
        await page.waitFor(listHas('E2E Agent Other'), 'list restored after clearing search');

        // Pasted over an earlier search, a code shows the whole list, as an empty box does.
        await pasteSearch('Other');
        await page.waitFor(listLacks('E2E Agent Long'), 'searched');
        await pasteSearch(`axiomforge:${MISSING}`);
        await page.waitFor(listHas('E2E Agent Long'), 'whole list with a code');

        // A key typed after opening at a horizontal rule leaves the rule.
        await selectNote(page, 'E2E Agent Other');
        await pasteSearch(`axiomforge:${LONG}#e2e-far-hr`);
        await page.waitFor(`document.activeElement?.matches('${EDITOR}') && !!document.querySelector('${EDITOR} .block-revealed')`, 'opened at the rule');
        await page.commit('x');
        await page.waitFor(`document.querySelector('${EDITOR}').textContent.includes('xLast line') && !!document.querySelector('${EDITOR} hr')`, 'typed after the rule, which stayed');

        // Restored while its code is in the box: it opens when the Trash is left.
        await pasteSearch(`axiomforge:${TRASHED}`);
        await page.waitFor(`!!document.querySelector('.search-problem')`, 'missing while trashed');
        await openTrash(page);
        await page.click('[aria-label="Restore E2E Secret Trashed"]');
        await page.waitFor(`!document.querySelector('[aria-label="Restore E2E Secret Trashed"]')`, 'restored');
        await closeTrash(page);
        await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === 'E2E Secret Trashed' && document.querySelector('input.search').value === ''`, 'restored note opened');

        await selectNote(page, 'E2E Agent Other');
        await pasteSearch(`axiomforge:${LONG}#no-such-block`);
        await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === 'E2E Agent Long' && document.querySelector('input.search').value === ''`, 'opened for missing block');
        await expectNotice(page, 'The linked block is no longer in this note.');
        expect((await page.evaluate<number>(`document.querySelector('.editor-pane').scrollTop`)) === 0, 'not at top for missing block');

        if (platform === 'browser') {
          expect(!(await page.evaluate<boolean>(`[...document.querySelectorAll('.footer-button')].some((b) => b.textContent === 'AI agents…')`)), 'browser showed AI agents button');
          return;
        }

        const sw = '[role="dialog"][aria-label="AI agents"] [role="switch"]';
        const openPanel = async () => { await page.click('.footer-button', 'AI agents…'); await page.waitFor(`!!document.querySelector('${sw}[aria-disabled="false"]')`, 'AI agents panel'); };
        const state = () => page.evaluate<string>(`document.querySelector('${sw}')?.getAttribute('aria-checked') ?? ''`);
        const expectSwitch = (want: string, when: string) => eventually(state, (s) => s === want, (s) => `${when}: ${s}, not ${want}`);
        const mcp = startReader(READER_EXE, dataDir!);
        try {
          expect((await mcp.send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } })).result != null, 'initialize failed while off');
          expect(((await mcp.send('tools/list', {})).result?.tools?.length ?? 0) >= 1, 'tools/list failed while off');
          const offCall = (await mcp.send('tools/call', { name: 'get_entity', arguments: { id: LONG } })).result!;
          expect(offCall.isError === true && offCall.content?.[0]?.text === SWITCHED_OFF, `expected switched off: ${JSON.stringify(offCall)}`);

          await openPanel();
          await page.click('.footer-button', 'AI agents…');
          await page.waitFor(`!document.querySelector('${sw}')`, 'a second click closed the panel');
          await openPanel();
          await expectSwitch('false', 'starts off');
          await page.click(sw);
          await expectSwitch('true', 'switched on');
          const onCall = (await mcp.send('tools/call', { name: 'get_entity', arguments: { id: LONG } })).result!;
          expect(onCall.isError === false && onCall.content?.[0]?.text.includes('Far target block ^e2e-far-blk'), `expected answer while on: ${JSON.stringify(onCall)}`);

          await reload(page);
          await openPanel();
          await expectSwitch('true', 'still on after reload');
          await page.click(sw);
          await expectSwitch('false', 'switched off');
          const offAgain = (await mcp.send('tools/call', { name: 'get_entity', arguments: { id: LONG } })).result!;
          expect(offAgain.isError === true && offAgain.content?.[0]?.text === SWITCHED_OFF, `expected refused after switch off: ${JSON.stringify(offAgain)}`);
          await page.press('Escape');
          await page.waitFor(`!document.querySelector('${sw}') && document.activeElement?.textContent === 'AI agents…'`, 'Escape closed panel and returned focus');

          const accessPath = join(dataDir!, 'agent-access.json');
          writeFileSync(accessPath, '{"on":true}\n');
          await openPanel();
          await expectSwitch('true', 'read external change on open');
          await page.click(sw);
          await expectSwitch('false', 'switched back off');
          rmSync(accessPath, { force: true });
          mkdirSync(accessPath);
          await page.click(sw);
          await page.waitFor(`document.querySelector('[role="dialog"][aria-label="AI agents"] [role="alert"]')?.textContent.includes('Could not save')`, 'write failure message');
          expect((await state()) === 'false' && !readdirSync(dataDir!).some((f) => f.endsWith('.partial')), 'write failure moved switch or left .partial');
          await page.press('Escape');

          // A save that fails after the panel is closed is told by the app's notice. The request is held back until then.
          await page.evaluate(`(() => { const real = window.fetch; window.fetch = (...args) => String(args[0]).includes('set_agent_access')
            ? new Promise((done) => setTimeout(done, 500)).then(() => { window.fetch = real; return real(...args); }) : real(...args); })()`);
          await openPanel();
          await page.click(sw);
          await page.press('Escape');
          await expectNotice(page, 'Could not save this setting, so nothing changed');
          rmSync(accessPath, { recursive: true, force: true });
        } finally {
          await mcp.close();
        }
      } finally {
        await writeRows(page, rows, true);
        await reload(page);
      }
    },
  },
  {
    id: 'F107',
    name: 'desktop copies, connects and updates the note reader, and gives copyable setup while on',
    platforms: DESKTOP,
    ownLaunch: { prepare: (root) => join(root, 'notes ö中') },
    async run(target) {
      const { page } = target;
      const dir = target.dataDir!;
      const exe = join(dir, 'axiomforge-reader.exe');
      const panel = '[role="dialog"][aria-label="AI agents"]';
      const sw = `${panel} [role="switch"]`;
      const open = async (p: typeof page) => {
        await p.click('.footer-button', 'AI agents…');
        await p.waitFor(`!!document.querySelector('${sw}[aria-disabled="false"]')`, 'AI agents panel ready');
      };
      const call = async (mcp: ReturnType<typeof startReader>) => (await mcp.send('tools/call', {
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
        name: 'read_whiteboard', arguments: {},
      })).result;
      const answers = async (mcp: ReturnType<typeof startReader>) => {
        const result = await call(mcp);
        expect(result?.isError === false && result.content?.[0]?.text.includes('"boards"'), 'the copied reader did not read the database beside it');
      };
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1028, height: 749, deviceScaleFactor: 1, mobile: false });
      await open(page);
      expect(!existsSync(exe), 'reader already present before it was enabled');
      mkdirSync(exe);
      await page.click(sw);
      await page.waitFor(`document.querySelector('${panel} [role="alert"]')?.textContent.includes('Could not copy the reader')`, 'copy failure is explained');
      expect(!existsSync(join(dir, 'agent-access.json')), 'failed copy saved the switch');
      rmSync(exe, { recursive: true });
      await page.click(sw);
      await page.waitFor(`!!document.querySelector('${sw}[aria-checked="true"]')`, 'reading switched on');
      expect(existsSync(exe), 'switch did not install the reader');
      const initial = startReader(exe);
      try { await answers(initial); } finally { await initial.close(); }

      const commands = [
        `claude mcp add --scope user axiomforge -- "${exe}"`,
        `codex mcp add axiomforge -- "${exe}"`,
        JSON.stringify({ mcpServers: { axiomforge: { command: exe } } }),
      ];
      expect(await page.evaluate(`(() => {
        const element = document.querySelector('${panel}');
        const box = element.getBoundingClientRect();
        return box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth
          && element.scrollHeight === element.clientHeight;
      })()`), 'setup panel did not fit the 1028×749 window');
      await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      await page.send('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
      await page.evaluate(`(async () => { window.savedClipboard = await navigator.clipboard.read(); })()`);
      try {
        for (const [index, command] of commands.entries()) {
          const entry = `.agent-setup-entry:nth-of-type(${index + 2})`;
          expect(await page.text(`${entry} > code`) === command, `setup entry ${index + 1} has the wrong command`);
          await page.press('Tab');
          expect(await page.evaluate(`document.activeElement === document.querySelector('${entry} button')`), 'Tab skipped a Copy button');
          await page.press('Enter');
          await page.waitFor(`document.querySelector('${entry} button').textContent.trim() === 'Copied'`, 'the Copy button says Copied');
          expect(await page.evaluate(`navigator.clipboard.readText().then((text) => text === ${JSON.stringify(command)})`), 'clipboard differs from setup command');
        }
      } finally {
        await page.evaluate(`navigator.clipboard.write(window.savedClipboard)`);
      }
      await page.press('Escape');
      await page.waitFor(`!document.querySelector('${panel}')`, 'Escape closed setup');
      await target.stop();

      const embedded = readFileSync(exe);
      appendFileSync(exe, 'older reader'); // A different PE image that Windows can still launch.
      const old = startReader(exe);
      try {
        await answers(old);
        const next = await launchDesktop(dir);
        try {
          await eventually(async () => existsSync(exe) && readFileSync(exe).equals(embedded), Boolean, () => 'app startup did not replace the running old reader');
          const outdated = await call(old);
          expect(outdated?.isError && outdated.content?.[0]?.text === 'AxiomForge was updated. Restart this agent to go on reading.', 'outdated reader did not refuse');
          const fresh = startReader(exe);
          try { await answers(fresh); } finally { await fresh.close(); }
          await open(next.page);
          await next.page.click(sw);
          await next.page.waitFor(`!!document.querySelector('${sw}[aria-checked="false"]') && !document.querySelector('.agent-setup-entry')`, 'commands disappear when switched off');
          expect(readFileSync(exe).equals(embedded), 'switching off removed or changed the reader copy');
        } finally {
          await next.stop();
        }
      } finally {
        await old.close();
      }
    },
  },
];
