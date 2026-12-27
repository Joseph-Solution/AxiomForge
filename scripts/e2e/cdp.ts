// A small Chrome DevTools Protocol client, enough to drive the app like a user: clicks, typing and
// keys go through the renderer's input pipeline (Input.*), not element.click(). The same client
// drives a headless Edge (browser) and the desktop app's WebView2. See docs/guides/dev-process.md.
//
// What this cannot reach: the operating system's input layer (a real mouse drag across the window,
// browser shortcuts handled outside the page). Those are the "real input" checks in
// docs/plan/feature-matrix.md.

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** E2E_TRACE=1 logs every protocol command and how long it took (to find a hang). */
const TRACE = !!process.env.E2E_TRACE;

export interface Point {
  x: number;
  y: number;
}

const KEYS: Record<string, { code: string; keyCode: number }> = {
  Enter: { code: 'Enter', keyCode: 13 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  Tab: { code: 'Tab', keyCode: 9 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  End: { code: 'End', keyCode: 35 },
  Home: { code: 'Home', keyCode: 36 },
  F2: { code: 'F2', keyCode: 113 },
  F10: { code: 'F10', keyCode: 121 },
  ContextMenu: { code: 'ContextMenu', keyCode: 93 },
  ' ': { code: 'Space', keyCode: 32 },
  a: { code: 'KeyA', keyCode: 65 },
  z: { code: 'KeyZ', keyCode: 90 },
  f: { code: 'KeyF', keyCode: 70 },
  y: { code: 'KeyY', keyCode: 89 },
  '0': { code: 'Digit0', keyCode: 48 },
  '2': { code: 'Digit2', keyCode: 50 },
  // With Shift, as a US keyboard sends them: Ctrl+Shift+[ arrives as "{".
  '*': { code: 'Digit8', keyCode: 56 },
  '{': { code: 'BracketLeft', keyCode: 219 },
  '}': { code: 'BracketRight', keyCode: 221 },
};

/** Modifier bit masks for Input.dispatch*Event. */
export const ALT = 1;
export const CTRL = 2;
export const SHIFT = 8;

const CONNECTION_CLOSED = 'the connection to the page closed: the app, or its page, ended';

export class Page {
  /** console errors and warnings, uncaught exceptions, and CSP / network errors, in order. */
  readonly problems: string[] = [];
  private readonly ws: WebSocket;
  private closed = false;
  private nextId = 0;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private readonly listeners = new Map<string, Array<(params: any) => void>>();
  /** The last protocol commands, for diagnosing a hang (see `recentCommands`). */
  private readonly recent: Array<{ method: string; started: number; ms: number }> = [];

  /** The last commands sent and how long each took ("pending" if it never answered). */
  recentCommands(): string[] {
    return this.recent.map((c) => `${c.ms < 0 ? 'pending' : `${c.ms} ms`}  ${c.method}`);
  }

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (event) => this.onMessage(JSON.parse(String(event.data)));
    // The app or its page is gone: say so at once, or every command left waits for its flow's time limit.
    ws.onclose = () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error(CONNECTION_CLOSED));
      this.pending.clear();
    };
  }

  static async connect(webSocketUrl: string): Promise<Page> {
    const ws = new WebSocket(webSocketUrl);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error(`could not connect to ${webSocketUrl}`));
    });
    const page = new Page(ws);
    await page.send('Runtime.enable');
    await page.send('Log.enable');
    await page.send('Page.enable');
    // Behave as the focused window even when it isn't (headless, or another app in front).
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    return page;
  }

  private onMessage(msg: any): void {
    if (msg.id && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.message}${msg.error.data ? `: ${msg.error.data}` : ''}`));
      else resolve(msg.result);
      return;
    }
    const { method, params } = msg;
    if (method === 'Runtime.consoleAPICalled' && ['error', 'warning', 'assert'].includes(params.type)) {
      this.problems.push(`console.${params.type}: ${params.args.map((a: any) => a.value ?? a.description).join(' ')}`);
    }
    if (method === 'Runtime.exceptionThrown') {
      const details = params.exceptionDetails;
      this.problems.push(`exception: ${details.exception?.description ?? details.text}`);
    }
    if (method === 'Log.entryAdded' && ['error', 'warning'].includes(params.entry.level)) {
      this.problems.push(`log: ${params.entry.text}${params.entry.url ? ` (${params.entry.url})` : ''}`);
    }
    for (const listener of this.listeners.get(method) ?? []) listener(params);
  }

  send(method: string, params: object = {}): Promise<any> {
    const id = ++this.nextId;
    const reply = new Promise<any>((resolve, reject) => {
      if (this.closed) return reject(new Error(CONNECTION_CLOSED));
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
    const entry = { method: `${method} ${JSON.stringify(params).slice(0, 60)}`, started: Date.now(), ms: -1 };
    this.recent.push(entry);
    if (this.recent.length > 25) this.recent.shift();
    void reply.then(
      () => (entry.ms = Date.now() - entry.started),
      () => (entry.ms = Date.now() - entry.started),
    );
    if (!TRACE || method === 'Runtime.evaluate') return reply;
    const started = Date.now();
    console.log(`  -> ${method} ${JSON.stringify(params).slice(0, 80)}`);
    return reply.finally(() => console.log(`  <- ${method} ${Date.now() - started} ms`));
  }

  /** The next `method` event (e.g. Input.dragIntercepted). */
  once(method: string, timeoutMs = 5000): Promise<any> {
    return new Promise((resolve, reject) => {
      const list = this.listeners.get(method) ?? [];
      const timer = setTimeout(() => {
        this.listeners.set(method, (this.listeners.get(method) ?? []).filter((l) => l !== listener));
        reject(new Error(`no ${method} within ${timeoutMs} ms`));
      }, timeoutMs);
      const listener = (params: any) => {
        clearTimeout(timer);
        this.listeners.set(method, (this.listeners.get(method) ?? []).filter((l) => l !== listener));
        resolve(params);
      };
      list.push(listener);
      this.listeners.set(method, list);
    });
  }

  /** Evaluate in the page (awaits promises) and return the value; a thrown error rejects. */
  async evaluate<T = unknown>(expression: string): Promise<T> {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      throw new Error(`page error: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
    }
    return result.result?.value as T;
  }

  async waitFor(expression: string, label: string, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let last: unknown = null;
    while (Date.now() < deadline) {
      try {
        if (await this.evaluate(expression)) return;
      } catch (error) {
        last = error;
      }
      await sleep(100);
    }
    throw new Error(`timed out waiting for ${label}${last ? ` (${String(last)})` : ''}`);
  }

  async text(selector: string): Promise<string> {
    return this.evaluate<string>(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
  }

  async count(selector: string): Promise<number> {
    return this.evaluate<number>(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
  }

  /**
   * Center of the first element matching `selector` (and containing `text`, if given), scrolled
   * into view. Waits up to `timeoutMs` for it to appear, as a user waits for the screen: content
   * can arrive after its element (a chip's label loads from the store, slower over desktop IPC).
   */
  async center(selector: string, text?: string, timeoutMs = 5000): Promise<Point> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const point = await this.evaluate<Point | null>(`(() => {
        const all = [...document.querySelectorAll(${JSON.stringify(selector)})];
        const el = ${text === undefined ? 'all[0]' : `all.find((e) => e.textContent.includes(${JSON.stringify(text)}))`};
        if (!el) return null;
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        // A link that wraps has two line boxes, and the middle of its bounding box is between them,
        // outside the link (a narrow window, CI 2026-12-03): aim at its widest line box instead.
        const boxes = [...el.getClientRects()];
        const r = boxes.length ? boxes.reduce((best, box) => (box.width > best.width ? box : best)) : el.getBoundingClientRect();
        return r.width && r.height ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
      })()`);
      if (point) return point;
      if (Date.now() > deadline) throw new Error(`no element ${selector}${text === undefined ? '' : ` containing "${text}"`}`);
      await sleep(100);
    }
  }

  async mouse(type: 'mousePressed' | 'mouseReleased' | 'mouseMoved', at: Point, extra: object = {}): Promise<void> {
    await this.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1, ...extra });
  }

  async clickAt(at: Point, options: { modifiers?: number; clickCount?: number; button?: 'left' | 'right' } = {}) {
    const extra = { modifiers: options.modifiers ?? 0, clickCount: options.clickCount ?? 1, button: options.button ?? 'left' };
    await this.mouse('mouseMoved', at, { button: 'none', modifiers: extra.modifiers });
    await this.mouse('mousePressed', at, extra);
    await this.mouse('mouseReleased', at, extra);
  }

  async click(selector: string, text?: string, options: { modifiers?: number; clickCount?: number } = {}) {
    await this.clickAt(await this.center(selector, text), options);
  }

  async doubleClick(selector: string, text?: string) {
    const at = await this.center(selector, text);
    await this.clickAt(at, { clickCount: 1 });
    await this.clickAt(at, { clickCount: 2 });
  }

  async hover(selector: string, text?: string): Promise<Point> {
    const at = await this.center(selector, text);
    await this.mouse('mouseMoved', at, { button: 'none' });
    return at;
  }

  /** Type text key by key, as a keyboard would (input rules and `[[` / `/` popups see each key). */
  async type(text: string): Promise<void> {
    for (const ch of text) {
      await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch });
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
    }
  }

  /**
   * Text committed without a key press, the way an input method (IME) commits it: each string is
   * one `Input.insertText`, as a CJK input method commits a full-width bracket.
   */
  async commit(...pieces: string[]): Promise<void> {
    for (const text of pieces) await this.send('Input.insertText', { text });
  }

  async press(key: keyof typeof KEYS | string, modifiers = 0): Promise<void> {
    const info = KEYS[key];
    if (!info) throw new Error(`unknown key ${key}`);
    const base = { key, code: info.code, windowsVirtualKeyCode: info.keyCode, nativeVirtualKeyCode: info.keyCode, modifiers };
    const text = key === 'Enter' && !modifiers ? { text: '\r' } : {};
    await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    if (Object.keys(text).length) await this.send('Input.dispatchKeyEvent', { type: 'char', ...base, ...text });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  /**
   * `times` presses of `key`, sent all at once without waiting for each to be handled, as a held key or a
   * fast typist sends them: the page gets them one after another, as fast as it takes them.
   */
  async pressRapidly(key: keyof typeof KEYS | string, times: number, modifiers = 0): Promise<void> {
    const info = KEYS[key];
    if (!info) throw new Error(`unknown key ${key}`);
    const base = { key, code: info.code, windowsVirtualKeyCode: info.keyCode, nativeVirtualKeyCode: info.keyCode, modifiers };
    const sent: Array<Promise<unknown>> = [];
    for (let i = 0; i < times; i++) {
      sent.push(this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base }), this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }));
    }
    await Promise.all(sent);
  }

  async wheel(at: Point, deltaY: number, modifiers = 0): Promise<void> {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: at.x, y: at.y, deltaX: 0, deltaY, modifiers });
  }

  /** A pointer drag (mouse down, moves, up): what the whiteboard uses to move cards and pan. */
  async pointerDrag(from: Point, to: Point, steps = 8): Promise<void> {
    await this.mouse('mouseMoved', from, { button: 'none' });
    await this.mouse('mousePressed', from);
    for (let i = 1; i <= steps; i++) {
      await this.mouse('mouseMoved', { x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps });
    }
    await this.mouse('mouseReleased', to);
  }

  /**
   * An HTML5 drag and drop from `from` to `to`: dragstart on the draggable element there (the app
   * fills a real DataTransfer), dragenter / dragover on the element at `to`, then drop (only if the
   * page accepted the dragover, or the target is editable, as a browser would) and dragend. Like a
   * browser, it sends dragend in a later task than drop, so the page can re-render in between, and
   * to the source element as it is then: one the page removed meanwhile never hears it (a real
   * drag's case; it hid the block handle for good, docs/guides/bug-record.md, 2026-12-06). The
   * app's own handlers run exactly as in a real drag. Not covered, by design: the browser starting
   * the drag natively and the OS drop target (a shell that swallows drops). Those are real-input
   * checks in docs/plan/feature-matrix.md. (Input.setInterceptDrags was tried first: in headless
   * Chrome a native drag loop sometimes starts before the interception and stalls all input.)
   * Returns 'dropped', or why not.
   */
  async html5Drag(from: Point, to: Point): Promise<'dropped' | 'refused' | 'cancelled'> {
    const outcome = await this.evaluate<string>(`(async () => {
      const opts = (x, y) => ({ bubbles: true, cancelable: true, composed: true, dataTransfer: data, clientX: x, clientY: y });
      const data = new DataTransfer();
      const hit = document.elementFromPoint(${from.x}, ${from.y});
      const source = hit && (hit.closest('[draggable="true"]') ?? hit);
      if (!source) return 'no element to drag';
      // The press that starts a real drag moves the focus: to what it can focus there, else out of any field.
      const focusable = source.closest('button, a[href], input, textarea, [tabindex], [contenteditable="true"]');
      if (focusable) focusable.focus({ preventScroll: true });
      else document.activeElement?.blur?.();
      const start = new DragEvent('dragstart', opts(${from.x}, ${from.y}));
      source.dispatchEvent(start);
      if (start.defaultPrevented) return 'cancelled';
      const target = document.elementFromPoint(${to.x}, ${to.y});
      if (!target) return 'no drop target';
      target.dispatchEvent(new DragEvent('dragenter', opts(${to.x}, ${to.y})));
      const over = new DragEvent('dragover', opts(${to.x}, ${to.y}));
      target.dispatchEvent(over);
      const editable = !!target.closest('[contenteditable="true"]');
      let result = 'refused';
      if (over.defaultPrevented || editable) {
        target.dispatchEvent(new DragEvent('drop', opts(${to.x}, ${to.y})));
        result = 'dropped';
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      source.dispatchEvent(new DragEvent('dragend', opts(${to.x}, ${to.y})));
      return result;
    })()`);
    if (outcome !== 'dropped' && outcome !== 'refused' && outcome !== 'cancelled') throw new Error(`drag: ${outcome}`);
    return outcome;
  }

  close(): void {
    this.ws.close();
  }
}

export { sleep };
