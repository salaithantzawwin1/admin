#!/usr/bin/env node
/**
 * Automated UI test for the Add Spend Entry modal on the TESTING stack.
 *
 * Covers:
 *  - sticky footer stays visible while the modal body scrolls
 *  - discard confirm on Escape / close button with its own focus trap
 *  - inline field errors (date, amount, litres, vehicle) + aria wiring
 *  - supplier and vehicle comboboxes (open, Arrow keys/Enter, filter, Escape)
 *  - Clear confirm (Keep editing keeps data, Clear form resets it)
 *  - filter/search state returns clean after switching back to General spend
 *
 * Run from frontend/ (needs Node 22+ for built-in WebSocket, and Edge/Chrome):
 *   npm run test:ui:spend
 *   BASE_URL=http://192.168.100.117:8030 npm run test:ui:spend
 *
 * Env:
 *   BASE_URL       default http://127.0.0.1:8030 (testing port; prod :80 is refused)
 *   TEST_USERNAME  default sysadmin
 *   TEST_PASSWORD  default ChangeMe#2026
 *   BROWSER_PATH   optional full path to Chrome/Edge/Chromium
 *
 * The test never saves a spend entry. It only logs in (one normal audit row).
 */
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const BASE_URL = (process.env.BASE_URL || 'http://127.0.0.1:8030').replace(/\/+$/, '');
const USERNAME = process.env.TEST_USERNAME || 'sysadmin';
const PASSWORD = process.env.TEST_PASSWORD || 'ChangeMe#2026';

if (!/:(8030|5173|4173)(\/|$)/.test(BASE_URL) && process.env.ALLOW_ANY_URL !== '1') {
  console.error(`Refusing to run UI test against ${BASE_URL}. The testing stack is :8030.`);
  console.error('Set ALLOW_ANY_URL=1 only if you are sure this is not production.');
  process.exit(2);
}
if (typeof globalThis.WebSocket !== 'function') {
  console.error('This UI test needs Node 22+ (built-in WebSocket). Current: ' + process.version);
  process.exit(2);
}

const D = `document.querySelector('[role="dialog"][aria-label="Add Spend Entry"]')`;
const ALERT = `document.querySelector('[role="alertdialog"][aria-label="Discard changes?"]')`;
const CLEAR_DLG = `document.querySelector('[role="dialog"][aria-label="Clear this entry?"]')`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const assert = (cond, message) => { if (!cond) throw new Error(message); };

function findBrowser() {
  const env = process.env.BROWSER_PATH || process.env.CHROME_PATH;
  if (env) {
    if (!fs.existsSync(env)) throw new Error(`BROWSER_PATH not found: ${env}`);
    return env;
  }
  const candidates = process.platform === 'win32'
    ? [
        path.join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
        path.join(process.env.ProgramFiles || 'C:/Program Files', 'Microsoft/Edge/Application/msedge.exe'),
        path.join(process.env.ProgramFiles || 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
        path.join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Google/Chrome/Application/chrome.exe'),
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/usr/bin/microsoft-edge',
          '/usr/bin/microsoft-edge-stable',
        ];
  const found = candidates.find((p) => p && fs.existsSync(p));
  if (!found) throw new Error('No Chrome/Edge/Chromium found. Set BROWSER_PATH.');
  return found;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function launchBrowser() {
  const exe = findBrowser();
  const port = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-spend-ui-'));
  const args = [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--window-size=1440,900',
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ];
  const proc = spawn(exe, args, { stdio: 'ignore', windowsHide: true });
  // On Windows the launcher process can exit while the browser keeps running,
  // so readiness is judged by the debugging endpoint, not by the child process.

  const endpoint = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 150; i++) {
    try {
      const res = await fetch(`${endpoint}/json/version`);
      if (res.ok) return { proc, port, endpoint, profile };
    } catch { /* not ready yet */ }
    await sleep(100);
  }
  try { proc.kill(); } catch { /* ignore */ }
  throw new Error('Timed out waiting for the browser debugging port.');
}

async function openTarget(endpoint, url) {
  let res = await fetch(`${endpoint}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  if (!res.ok) res = await fetch(`${endpoint}/json/new?${encodeURIComponent(url)}`);
  if (!res.ok) throw new Error(`Could not create browser tab: HTTP ${res.status}`);
  return res.json();
}

async function main() {
  const browser = await launchBrowser();
  let ws = null;
  const passed = [];
  const failed = [];
  let currentTest = '';
  let cmdId = 0;
  const pending = new Map();
  const pageErrors = [];

  const cleanup = async () => {
    try { if (ws && ws.readyState === 1) { ws.send(JSON.stringify({ id: ++cmdId, method: 'Browser.close' })); } } catch { /* exit below */ }
    await sleep(800);
    try { ws?.close(); } catch { /* ignore */ }
    try { browser.proc.kill(); } catch { /* already gone */ }
    for (let i = 0; i < 8; i++) {
      try { fs.rmSync(browser.profile, { recursive: true, force: true }); break; } catch { await sleep(250); }
    }
  };

  try {
    const target = await openTarget(browser.endpoint, `${BASE_URL}/login`);
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket open timeout')), 10000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); });
      ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error('WebSocket error: ' + (e?.message || 'unknown'))); });
    });
    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails;
        const text = d?.exception?.description || d?.text || 'Uncaught exception';
        pageErrors.push(`[${currentTest || 'startup'}] ${text}`);
      }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${msg.error.message || 'CDP error'} (${msg.error.code})`));
        else p.resolve(msg.result);
      }
    });

    const cmd = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++cmdId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const ev = async (expression) => {
      const res = await cmd('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) {
        const d = res.exceptionDetails;
        throw new Error(d.exception?.description || d.text || 'Page evaluation failed');
      }
      return res.result?.value;
    };
    const waitFor = async (expression, message, timeout = 10000) => {
      const start = Date.now();
      let lastErr = null;
      while (Date.now() - start < timeout) {
        try {
          const value = await ev(expression);
          if (value) return value;
        } catch (e) { lastErr = e; }
        await sleep(80);
      }
      throw new Error(`Timed out: ${message}${lastErr ? ` (${lastErr.message})` : ''}`);
    };
    const setViewport = async (width, height) => {
      await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
      await sleep(100);
    };
    const navigate = async (route) => {
      await cmd('Page.navigate', { url: `${BASE_URL}${route}` });
      await sleep(300);
      await waitFor(`document.readyState === 'complete'`, `page ready: ${route}`, 15000);
    };
    const clickButton = async (text, root = 'document') => {
      const result = await ev(`(() => {
        const root = ${root};
        if (!root) return 'NO ROOT';
        const b = [...root.querySelectorAll('button')].find((x) => x.innerText.trim() === ${JSON.stringify(text)});
        if (!b) return 'NOT FOUND';
        if (b.disabled) return 'DISABLED';
        b.click();
        return 'clicked';
      })()`);
      assert(result === 'clicked', `button "${text}" was ${result}`);
    };
    const buttonDisabled = (text, root = 'document') => ev(`(() => {
      const root = ${root};
      if (!root) return null;
      const b = [...root.querySelectorAll('button')].find((x) => x.innerText.trim() === ${JSON.stringify(text)});
      return b ? b.disabled : null;
    })()`);
    const setValue = async (selector, value, blur = true) => {
      const result = await ev(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return 'NOT FOUND';
        el.focus();
        const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype
          : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
        const set = Object.getOwnPropertyDescriptor(proto, 'value').set;
        set.call(el, ${JSON.stringify(String(value))});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        if (${blur ? 'true' : 'false'}) el.blur();
        return el.value;
      })()`);
      assert(result !== 'NOT FOUND', `input not found: ${selector}`);
    };
    const pressEscape = () => ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))`);
    const pressEscapeOn = (selector) => ev(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.focus();
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
      return true;
    })()`);

    const fieldError = (selector) => ev(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const errorId = el.id + '-error';
      const err = document.getElementById(errorId);
      const ids = (el.getAttribute('aria-describedby') || '').split(' ').filter(Boolean);
      return {
        invalid: el.getAttribute('aria-invalid'),
        errorText: err ? err.innerText.trim() : '',
        linked: ids.includes(errorId),
      };
    })()`);
    const waitFieldError = async (selector, text) => {
      await waitFor(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        const err = el && document.getElementById(el.id + '-error');
        return !!(err && err.innerText.includes(${JSON.stringify(text)}));
      })()`, `inline error "${text}" on ${selector}`);
      return fieldError(selector);
    };

    const openSpendPage = async () => {
      await navigate('/spend');
      await waitFor(`!!([...document.querySelectorAll('button')].find((b) => b.innerText.trim() === '+ Add Spend Entry'))`,
        'Spending page with "+ Add Spend Entry" button (does the test user have spend write permission?)', 15000);
    };
    const openModal = async () => {
      await clickButton('+ Add Spend Entry');
      await waitFor(`!!${D} && !!document.querySelector('#spend-date')`, 'Add Spend Entry modal');
      // The modal can paint before the page's pickers finish loading. Wait for
      // the vehicle presets so a click does not hit a temporarily disabled button.
      await waitFor(`(() => {
        const b = [...(${D}).querySelectorAll('button')].find((x) => x.innerText.trim() === 'Vehicle repair');
        return !!(b && !b.disabled);
      })()`, 'vehicle presets enabled (fleet list loaded; test user needs fleet.read and fleet data)', 10000);
    };
    const openOptions = async (selector, listId) => {
      let lastCount = 0;
      for (let i = 0; i < 60; i++) {
        await ev(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return;
          if (document.activeElement === el) el.blur();
          el.focus();
        })()`);
        lastCount = await ev(`document.querySelectorAll(${JSON.stringify(`#${listId} [role="option"]`)}).length`);
        if (lastCount > 0) return lastCount;
        await sleep(120);
      }
      throw new Error(`Timed out: options for ${selector} (count ${lastCount})`);
    };

    const run = async (name, fn) => {
      currentTest = name;
      try {
        await fn();
        passed.push(name);
        console.log(`  ✓ ${name}`);
      } catch (e) {
        failed.push({ name, error: e });
        console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : String(e)}`);
        try {
          const shot = await cmd('Page.captureScreenshot', { format: 'png' });
          const file = path.join(os.tmpdir(), `spend-ui-fail-${Date.now()}.png`);
          fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
          console.error(`    screenshot: ${file}`);
        } catch { /* screenshot is optional */ }
      }
    };

    await cmd('Page.enable');
    await cmd('Runtime.enable');
    await setViewport(1440, 900);

    // ---- login once through the real form ----
    await navigate('/login');
    await waitFor(`!!document.querySelector('#login-username')`, 'login form');
    await setValue('#login-username', USERNAME, false);
    await setValue('#login-password', PASSWORD, false);
    await ev(`document.querySelector('button[type="submit"]').click()`);
    try {
      await waitFor(`location.pathname !== '/login'`, 'login redirect', 15000);
    } catch (e) {
      const alert = await ev(`document.querySelector('[role="alert"]')?.innerText || ''`);
      throw new Error(`Login failed${alert ? `: ${alert}` : ''}`);
    }
    console.log(`Add Spend Entry modal UI test — ${BASE_URL}\n`);

    // 1) Sticky footer: body scrolls, footer stays inside the dialog viewport.
    await run('sticky footer stays visible while the body scrolls', async () => {
      await setViewport(1280, 640);
      await openSpendPage();
      await openModal();
      await clickButton('Vehicle repair', D);
      await waitFor(`!!document.querySelector('#spend-vehicle')`, 'vehicle fields after preset');
      const layout = await ev(`(() => {
        const d = ${D};
        const body = [...d.children].find((el) => el.classList.contains('overflow-y-auto'));
        const footer = [...d.children].find((el) => el.classList.contains('border-t'));
        if (!body || !footer) return { missing: true };
        const before = footer.getBoundingClientRect();
        const dialogRect = d.getBoundingClientRect();
        body.scrollTop = body.scrollHeight;
        const after = footer.getBoundingClientRect();
        return {
          missing: false,
          bodyClient: body.clientHeight,
          bodyScroll: body.scrollHeight,
          scrollTop: body.scrollTop,
          footerInsideBody: body.contains(footer),
          beforeTop: before.top, beforeBottom: before.bottom,
          afterTop: after.top, afterBottom: after.bottom,
          dialogTop: dialogRect.top, dialogBottom: dialogRect.bottom,
          viewportH: window.innerHeight,
          footerButtons: [...footer.querySelectorAll('button')].map((b) => b.innerText.trim()),
        };
      })()`);
      assert(!layout.missing, 'modal body/footer not found');
      assert(layout.bodyScroll > layout.bodyClient, `body should overflow at 1280x640 (scroll ${layout.bodyScroll}, client ${layout.bodyClient})`);
      assert(layout.scrollTop > 0, 'body did not scroll');
      assert(!layout.footerInsideBody, 'footer must not be inside the scrolling body');
      for (const text of ['Clear', 'Cancel', 'Record spend']) {
        assert(layout.footerButtons.includes(text), `footer is missing button "${text}"`);
      }
      assert(layout.beforeBottom <= layout.viewportH + 1 && layout.afterBottom <= layout.viewportH + 1,
        `footer is outside the viewport (bottom ${layout.afterBottom}, viewport ${layout.viewportH})`);
      assert(layout.afterTop >= -1 && layout.afterBottom >= layout.dialogBottom - 2,
        `footer did not stay at the dialog bottom (footer ${layout.afterTop}-${layout.afterBottom}, dialog bottom ${layout.dialogBottom})`);
      assert(Math.abs(layout.afterTop - layout.beforeTop) <= 1 && Math.abs(layout.afterBottom - layout.beforeBottom) <= 1,
        'footer moved when the body scrolled');
    });

    // 2) Discard confirm: clean Escape closes directly; dirty Escape/× ask first.
    await run('discard confirm on dirty data (keep editing / discard, clean close)', async () => {
      await setViewport(1440, 900);
      await openSpendPage();
      await openModal();
      await pressEscape();
      await waitFor(`!${D}`, 'clean modal closes on Escape');
      assert(!(await ev(`!!${ALERT}`)), 'clean modal showed a discard confirm');

      // Filter/search text alone must not dirty the form after returning to General spend.
      await openModal();
      await clickButton('Vehicle repair', D);
      await waitFor(`!!document.querySelector('#spend-vehicle')`, 'vehicle field');
      await setValue('#spend-vehicle', 'zzz-no-vehicle', false);
      await clickButton('General spend', D);
      await waitFor(`!document.querySelector('#spend-vehicle')`, 'back to General spend');
      await pressEscape();
      await waitFor(`!${D}`, 'filter-only form closes cleanly');
      assert(!(await ev(`!!${ALERT}`)), 'filter/search state must not dirty the form');

      await openModal();
      const typed = 'Unsaved UI test entry';
      await setValue('#spend-description', typed, false);
      await pressEscape();
      await waitFor(`!!${ALERT}`, 'discard confirm on Escape');
      assert(await ev(`!!${D}`), 'modal closed before the user chose');
      const alertCopy = await ev(`${ALERT}.innerText`);
      assert(alertCopy.includes('You have unsaved changes.'), `discard text missing: "${alertCopy}"`);
      assert(!alertCopy.includes('typed data'), 'old discard wording should be gone');
      assert(!(await ev(`!!(${D}).querySelector('[data-dirty], [data-discard-ignore]')`)), 'unused dirty attributes should be gone');
      await waitFor(`document.activeElement?.innerText?.trim() === 'Keep editing' && ${ALERT}.contains(document.activeElement)`,
        'focus moves into the discard alertdialog');
      await ev(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }))`);
      assert(await ev(`document.activeElement?.innerText?.trim() === 'Discard and close' && ${ALERT}.contains(document.activeElement)`),
        'Shift+Tab should stay inside the discard alertdialog');
      await ev(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))`);
      assert(await ev(`document.activeElement?.innerText?.trim() === 'Keep editing' && ${ALERT}.contains(document.activeElement)`),
        'Tab should cycle back inside the discard alertdialog');
      await clickButton('Keep editing', ALERT);
      await waitFor(`!${ALERT}`, 'confirm closes after Keep editing');
      assert(await ev(`(${D})?.querySelector('#spend-description')?.value === ${JSON.stringify(typed)}`),
        'Keep editing must keep the typed value');
      await waitFor(`document.activeElement?.id === 'spend-description'`, 'focus returns to the field after Keep editing');

      await ev(`(${D}).querySelector('button[aria-label="Close"]').click()`);
      await waitFor(`!!${ALERT}`, 'discard confirm on close button');
      await clickButton('Discard and close', ALERT);
      await waitFor(`!${D} && !${ALERT}`, 'modal closes after Discard and close');
    });

    // 3) Inline field errors + aria-invalid / aria-describedby.
    await run('inline field errors show under their fields and clear when fixed', async () => {
      await openSpendPage();
      await openModal();

      await setValue('#spend-date', '', true);
      let info = await waitFieldError('#spend-date', 'Pick the date.');
      assert(info.invalid === 'true' && info.linked, `date error aria: ${JSON.stringify(info)}`);
      const originalDate = new Date().toISOString().slice(0, 10);
      await setValue('#spend-date', originalDate, true);
      await waitFor(`!document.getElementById('spend-date-error')`, 'date error clears');

      await setValue('#spend-amount', '0', true);
      info = await waitFieldError('#spend-amount', 'Amount must be more than 0.');
      assert(info.invalid === 'true' && info.linked, `amount error aria: ${JSON.stringify(info)}`);
      await setValue('#spend-amount', '25', true);
      await waitFor(`!document.getElementById('spend-amount-error')`, 'amount error clears');

      await clickButton('Vehicle fuel fill', D);
      await waitFor(`!!document.querySelector('#spend-litres')`, 'litres field');
      info = await waitFieldError('#spend-vehicle', 'Pick the vehicle to continue.');
      assert(info.invalid === 'true' && info.linked, `vehicle error aria: ${JSON.stringify(info)}`);

      await setValue('#spend-litres', '0', true);
      info = await waitFieldError('#spend-litres', 'Litres must be more than 0.');
      assert(info.invalid === 'true' && info.linked, `litres error aria: ${JSON.stringify(info)}`);

      await clickButton('Vehicle repair', D);
      await waitFor(`!!document.querySelector('#spend-vehicle') && !document.querySelector('#spend-litres')`, 'repair fields');
      info = await waitFieldError('#spend-vehicle', 'Pick the vehicle to continue.');
      assert(info.invalid === 'true', 'vehicle error should stay visible for repair');
      const status = await ev(`(${D})?.querySelector('[role="status"]')?.innerText || ''`);
      assert(status === 'Complete the highlighted fields.', `footer should not repeat the inline error: "${status}"`);
    });

    // 4) Supplier + vehicle combobox behavior (keyboard, filter, mouse, Escape).
    await run('supplier and vehicle comboboxes support keyboard, filter, pick, and Escape', async () => {
      await openSpendPage();
      await openModal();

      await openOptions('#spend-payee', 'spend-supplier-list');
      assert(await ev(`document.querySelector('#spend-payee').getAttribute('aria-expanded') === 'true'`), 'supplier aria-expanded should be true');
      const supplierNames = await ev(`[...document.querySelectorAll('#spend-supplier-list [role="option"]')].map((b) => b.innerText.trim())`);
      const supplierOptionIds = await ev(`[...document.querySelectorAll('#spend-supplier-list [role="option"]')].map((b) => b.id)`);
      const firstSupplier = supplierNames[0];
      const firstSupplierId = supplierOptionIds[0];
      assert(await ev(`document.querySelector('#spend-payee').getAttribute('aria-activedescendant') === ${JSON.stringify(firstSupplierId)}`),
        'supplier aria-activedescendant should point at the first option');
      if (supplierOptionIds.length > 1) {
        await ev(`document.querySelector('#spend-payee').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))`);
        assert(await ev(`document.querySelector('#spend-payee').getAttribute('aria-activedescendant') === ${JSON.stringify(supplierOptionIds[1])}`),
          'ArrowDown should move the supplier active option');
      }
      await ev(`document.querySelector('#spend-payee').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))`);
      assert(await ev(`document.querySelector('#spend-payee').getAttribute('aria-activedescendant') === ${JSON.stringify(firstSupplierId)}`),
        'ArrowUp should move the supplier active option back');
      await ev(`document.querySelector('#spend-payee').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);
      await waitFor(`!document.querySelector('#spend-supplier-list')`, 'supplier list closes after Enter');
      assert(await ev(`document.querySelector('#spend-payee').value === ${JSON.stringify(firstSupplier)}`),
        'Enter should pick the active supplier');
      assert(await ev(`document.querySelector('#spend-payee').getAttribute('aria-expanded') === 'false'`), 'supplier aria-expanded should be false after pick');

      const needle = firstSupplier.slice(0, Math.min(4, firstSupplier.length));
      await setValue('#spend-payee', needle, false);
      await waitFor(`document.querySelectorAll('#spend-supplier-list [role="option"]').length > 0`, 'filtered supplier options');
      const filtered = await ev(`[...document.querySelectorAll('#spend-supplier-list [role="option"]')].map((b) => b.innerText.trim())`);
      assert(filtered.every((n) => n.toLowerCase().includes(needle.toLowerCase())), 'supplier filter did not filter the list');
      const pickedSupplier = filtered[0];
      await ev(`[...document.querySelectorAll('#spend-supplier-list [role="option"]')].find((b) => b.innerText.trim() === ${JSON.stringify(pickedSupplier)}).click()`);
      await waitFor(`!document.querySelector('#spend-supplier-list')`, 'supplier list closes after mouse pick');
      assert(await ev(`document.querySelector('#spend-payee').value === ${JSON.stringify(pickedSupplier)}`),
        'picked supplier name should fill the Paid to input');
      await openOptions('#spend-payee', 'spend-supplier-list');
      await pressEscapeOn('#spend-payee');
      await waitFor(`!document.querySelector('#spend-supplier-list')`, 'supplier list closes on Escape');
      assert(await ev(`!!${D} && !${ALERT}`), 'Escape in supplier list must not close the modal');

      await clickButton('Vehicle fuel fill', D);
      await waitFor(`!!document.querySelector('#spend-vehicle')`, 'vehicle combobox');
      await waitFieldError('#spend-vehicle', 'Pick the vehicle to continue.');
      await openOptions('#spend-vehicle', 'spend-vehicle-list');
      assert(await ev(`document.querySelector('#spend-vehicle').getAttribute('aria-expanded') === 'true'`), 'vehicle aria-expanded should be true');
      const vehicleNames = await ev(`[...document.querySelectorAll('#spend-vehicle-list [role="option"]')].map((b) => b.innerText.trim())`);
      const vehicleOptionIds = await ev(`[...document.querySelectorAll('#spend-vehicle-list [role="option"]')].map((b) => b.id)`);
      const firstVehicle = vehicleNames[0];
      assert(await ev(`document.querySelector('#spend-vehicle').getAttribute('aria-activedescendant') === ${JSON.stringify(vehicleOptionIds[0])}`),
        'vehicle aria-activedescendant should point at the first option');
      if (vehicleOptionIds.length > 1) {
        await ev(`document.querySelector('#spend-vehicle').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))`);
        assert(await ev(`document.querySelector('#spend-vehicle').getAttribute('aria-activedescendant') === ${JSON.stringify(vehicleOptionIds[1])}`),
          'ArrowDown should move the vehicle active option');
      }
      await ev(`document.querySelector('#spend-vehicle').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))`);
      assert(await ev(`document.querySelector('#spend-vehicle').getAttribute('aria-activedescendant') === ${JSON.stringify(vehicleOptionIds[0])}`),
        'ArrowUp should move the vehicle active option back');
      await ev(`document.querySelector('#spend-vehicle').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);
      await waitFor(`!document.querySelector('#spend-vehicle-list')`, 'vehicle list closes after Enter');
      assert(await ev(`document.querySelector('#spend-vehicle').value === ${JSON.stringify(firstVehicle)}`),
        'Enter should pick the active vehicle');
      await waitFor(`document.getElementById('spend-vehicle-error') === null`, 'vehicle error clears after picking a vehicle');

      await setValue('#spend-vehicle', 'zzz-no-vehicle', false);
      await waitFor(`!!document.querySelector('#spend-vehicle-list') && document.querySelectorAll('#spend-vehicle-list [role="option"]').length === 0`,
        'empty vehicle search result');
      const noMatch = await ev(`document.querySelector('#spend-vehicle-list')?.innerText || ''`);
      assert(noMatch.includes('No vehicle matches'), `vehicle empty message missing: "${noMatch}"`);
      await pressEscapeOn('#spend-vehicle');
      await waitFor(`!document.querySelector('#spend-vehicle-list')`, 'vehicle list closes on Escape');
      assert(await ev(`!!${D} && !${ALERT}`), 'Escape in vehicle list must not close the modal');
    });

    // 5) Clear confirm: keep editing retains; Clear form resets and disables.
    await run('Clear asks first, Keep editing keeps data, Clear form resets', async () => {
      await openSpendPage();
      await openModal();
      assert(await buttonDisabled('Clear', D), 'Clear must start disabled on an empty form');
      assert(await buttonDisabled('Record spend', D), 'Record spend must start disabled on an empty form');
      const initialStatus = await ev(`(${D})?.querySelector('[role="status"]')?.innerText || ''`);
      assert(initialStatus.includes('Enter an amount, or add stock from the store below.'), `initial footer status: "${initialStatus}"`);

      await setValue('#spend-description', 'Clear me', false);
      await setValue('#spend-amount', '123', true);
      await clickButton('Clear', D);
      await waitFor(`!!${CLEAR_DLG}`, 'Clear confirmation dialog');
      assert(await ev(`!!${D}`), 'Add Spend Entry modal should stay behind Clear confirm');
      const confirmText = await ev(`${CLEAR_DLG}.innerText`);
      assert(confirmText.includes('Clear this entry?'), 'Clear confirm title');
      await clickButton('Keep editing', CLEAR_DLG);
      await waitFor(`!${CLEAR_DLG}`, 'Clear confirm closes on Keep editing');
      assert(await ev(`document.querySelector('#spend-description').value === 'Clear me' && document.querySelector('#spend-amount').value === '123'`),
        'Keep editing must keep the typed data');
      assert(!(await buttonDisabled('Clear', D)), 'Clear should stay enabled after Keep editing');

      await clickButton('Clear', D);
      await waitFor(`!!${CLEAR_DLG}`, 'Clear confirmation dialog again');
      await clickButton('Clear form', CLEAR_DLG);
      await waitFor(`!${CLEAR_DLG} && !document.querySelector('#spend-description').value`, 'Clear form resets fields');
      const reset = await ev(`(() => ({
        desc: document.querySelector('#spend-description').value,
        amount: document.querySelector('#spend-amount').value,
        generalPressed: [...(${D}).querySelectorAll('button[aria-pressed]')].find((b) => b.innerText.trim() === 'General spend')?.getAttribute('aria-pressed'),
      }))()`);
      assert(reset.desc === '' && reset.amount === '', `fields not cleared: ${JSON.stringify(reset)}`);
      assert(reset.generalPressed === 'true', 'preset should reset to General spend');
      assert(await buttonDisabled('Clear', D), 'Clear should be disabled after reset');
      assert(await buttonDisabled('Record spend', D), 'Record spend should be disabled after reset');
      const resetStatus = await ev(`(${D})?.querySelector('[role="status"]')?.innerText || ''`);
      assert(resetStatus.includes('Enter an amount, or add stock from the store below.'), `footer status after reset: "${resetStatus}"`);
    });

    await run('focus returns to opener after clean Escape close', async () => {
      await openSpendPage();
      await ev(`[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === '+ Add Spend Entry')?.focus()`);
      await openModal();
      await pressEscape();
      await waitFor(`!${D}`, 'clean modal closes on Escape');
      assert(!(await ev(`!!${ALERT}`)), 'clean modal showed a discard confirm');
      await sleep(100);
      const info = await ev(`({tag: document.activeElement?.tagName, text: (document.activeElement?.innerText || document.activeElement?.textContent || '').trim().slice(0,60), isBody: document.activeElement === document.body})`);
      assert(!info.isBody, `focus on body after close: ${JSON.stringify(info)}`);
      assert((info.text || '').includes('Add Spend Entry'), `focus not on opener: ${JSON.stringify(info)}`);
    });

    await run('no uncaught page errors', async () => {
      assert(pageErrors.length === 0, pageErrors.join('\n'));
    });
  } finally {
    await cleanup();
  }

  console.log(`\n${passed.length} passed, ${failed.length} failed`);
  if (failed.length > 0) process.exit(1);
}

main().catch((e) => {
  console.error('Fatal:', e instanceof Error ? e.stack || e.message : e);
  process.exit(1);
});
