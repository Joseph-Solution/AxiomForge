// AI agent switch (desktop) and agent citation code in the search box (F106).

import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CTRL } from '../cdp';
import { READER_EXE } from '../targets';
import { BOTH, EDITOR, eventually, expect, expectNotice, listHas, reload, selectNote, writeRows, type Flow } from './helpers';

const ROOT = resolve(import.meta.dir, '../../..');
const SWITCHED_OFF = 'Reading by AI agents is switched off. The user can switch it on in AxiomForge, under AI agents.';

function startReader(dataDir: string) {
  const bin = [READER_EXE, join(ROOT, 'src-tauri/target/bun-ffi/debug/axiomforge-reader.exe')].find(existsSync);
  if (!bin) throw new Error(`No reader binary at ${READER_EXE}. Run: cargo build --release -p axiomforge-reader`);
  const child = Bun.spawn([bin, dataDir], { stdin: 'pipe', stdout: 'pipe' });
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
    name: 'agent citation in the search box opens a block far down in a long note; on the desktop, the AI agents switch controls a real reader process and survives a restart',
    platforms: BOTH,
    async run({ page, platform, dataDir }) {
      const p = (id: string, text: string) => ({ type: 'paragraph', attrs: { blockId: id }, content: [{ type: 'text', text }] });
      const blocks = [
        ...Array.from({ length: 50 }, (_, i) => p(`e2e-fill-${i}`, `Filler line ${i + 1}`)),
        { type: 'heading', attrs: { blockId: 'e2e-far-h', level: 2 }, content: [{ type: 'text', text: 'Far heading' }] },
        { type: 'bulletList', attrs: { blockId: 'e2e-far-ul' }, content: [{ type: 'listItem', attrs: { blockId: 'e2e-far-li' }, content: [p('e2e-far-lip', 'Far bullet')] }] },
        p('e2e-far-blk', 'Far target block'),
      ];
      const entity = (id: string, title: string, extra: object = {}) => ({
        id, kind: 'note', title, parentId: null, content: '', props: {}, linkOrigin: null, createdAt: 1, updatedAt: 2,
        deletedAt: null, deleteCause: null, hostId: null, plainText: '', linkTargets: [], ...extra,
      });
      const rows = {
        entities: [
          entity('e2e-agent-long', 'E2E Agent Long', { content: JSON.stringify({ type: 'doc', content: blocks }), plainText: 'Filler line 1\nFar target block' }),
          entity('e2e-agent-other', 'E2E Agent Other'),
          entity('e2e-agent-trash', 'E2E Secret Trashed', { deletedAt: Date.now() }),
        ],
        roles: [],
      };
      await writeRows(page, rows);
      await reload(page);

      const pasteSearch = async (text: string) => { await page.click('input.search'); await page.press('a', CTRL); await page.commit(text); };
      const blockInView = (id: string) => `(() => { const el = document.querySelector('${EDITOR} [data-block-id="${id}"]'); const pane = document.querySelector('.editor-pane')?.getBoundingClientRect(); if (!el || !pane) return false; const r = el.getBoundingClientRect(); return r.height > 0 && r.top >= pane.top && r.bottom <= Math.min(pane.bottom, innerHeight); })()`;

      try {
        await selectNote(page, 'E2E Agent Other');
        await pasteSearch(' (axiomforge:e2e-agent-long#e2e-far-blk). ');
        await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === 'E2E Agent Long'`, 'long note opened');
        await page.waitFor(`document.querySelector('input.search').value === ''`, 'search box cleared');
        await page.waitFor(`${blockInView('e2e-far-blk')} && !!document.querySelector('${EDITOR} .block-revealed')`, 'far block in view and highlighted');

        for (const code of ['axiomforge:e2e-agent-trash', 'axiomforge:e2e-agent-missing']) {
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

        await selectNote(page, 'E2E Agent Other');
        await pasteSearch('axiomforge:e2e-agent-long#no-such-block');
        await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === 'E2E Agent Long' && document.querySelector('input.search').value === ''`, 'opened for missing block');
        await expectNotice(page, 'The linked block is no longer in this note.');
        expect((await page.evaluate<number>(`document.querySelector('.editor-pane').scrollTop`)) === 0, 'not at top for missing block');

        if (platform === 'browser') {
          expect(!(await page.evaluate<boolean>(`[...document.querySelectorAll('.footer-button')].some((b) => b.textContent === 'AI agents…')`)), 'browser showed AI agents button');
          return;
        }

        const sw = '[role="dialog"][aria-label="AI agents"] [role="switch"]';
        const openPanel = async () => { await page.click('.footer-button', 'AI agents…'); await page.waitFor(`!!document.querySelector('${sw}')`, 'AI agents panel'); };
        const state = () => page.evaluate<string>(`document.querySelector('${sw}')?.getAttribute('aria-checked') ?? ''`);
        const expectSwitch = (want: string, when: string) => eventually(state, (s) => s === want, (s) => `${when}: ${s}, not ${want}`);
        const mcp = startReader(dataDir!);
        try {
          expect((await mcp.send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } })).result != null, 'initialize failed while off');
          expect(((await mcp.send('tools/list', {})).result?.tools?.length ?? 0) >= 1, 'tools/list failed while off');
          const offCall = (await mcp.send('tools/call', { name: 'get_entity', arguments: { id: 'e2e-agent-long' } })).result!;
          expect(offCall.isError === true && offCall.content?.[0]?.text === SWITCHED_OFF, `expected switched off: ${JSON.stringify(offCall)}`);

          await openPanel();
          await expectSwitch('false', 'starts off');
          await page.click(sw);
          await expectSwitch('true', 'switched on');
          const onCall = (await mcp.send('tools/call', { name: 'get_entity', arguments: { id: 'e2e-agent-long' } })).result!;
          expect(onCall.isError === false && onCall.content?.[0]?.text.includes('Far target block ^e2e-far-blk'), `expected answer while on: ${JSON.stringify(onCall)}`);

          await reload(page);
          await openPanel();
          await expectSwitch('true', 'still on after reload');
          await page.click(sw);
          await expectSwitch('false', 'switched off');
          const offAgain = (await mcp.send('tools/call', { name: 'get_entity', arguments: { id: 'e2e-agent-long' } })).result!;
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
          rmSync(accessPath, { recursive: true, force: true });
          await page.press('Escape');
        } finally {
          await mcp.close();
        }
      } finally {
        await writeRows(page, rows, true);
        await reload(page);
      }
    },
  },
];
