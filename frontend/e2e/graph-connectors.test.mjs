// Zero-dependency real-browser CDP test asserting every SVG connector path's
// endpoints stay anchored inside its source and target card bounding boxes
// across selection switches and depth changes.
//
// Run: APP_URL=http://127.0.0.1:18080 node frontend/e2e/graph-connectors.test.mjs

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

function findCachedChrome() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH
  }
  const roots = [
    join(homedir(), 'AppData', 'Local', 'ms-playwright'),
    join(homedir(), '.cache', 'ms-playwright'),
  ]
  for (const root of roots) {
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root)) {
      if (!entry.startsWith('chromium-')) continue
      for (const rel of [
        join(entry, 'chrome-win64', 'chrome.exe'),
        join(entry, 'chrome-linux', 'chrome'),
        join(entry, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      ]) {
        const candidate = join(root, rel)
        if (existsSync(candidate)) return candidate
      }
    }
  }
  throw new Error('No cached Chromium binary found; set CHROME_PATH.')
}

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl)
    this.id = 0
    this.pending = new Map()
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(JSON.stringify(msg.error)))
        else resolve(msg.result)
      }
    })
  }
  async open() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true })
      this.ws.addEventListener('error', reject, { once: true })
    })
  }
  send(method, params = {}) {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  close() {
    try { this.ws.close() } catch { /* ignore */ }
  }
}

async function waitForJson(url, timeoutMs = 10000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url)
      if (res.ok) return await res.json()
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Timed out waiting for ${url}`)
}

async function evalJS(cdp, expression) {
  const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  })
  if (exceptionDetails) throw new Error(`JS error: ${JSON.stringify(exceptionDetails)}`)
  return result?.value
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms))
}

async function selectBySubstring(cdp, substr) {
  const selected = await evalJS(cdp, `(() => {
    const sel = document.querySelector('select[aria-label="Selected conflict"]');
    const opt = Array.from(sel.options).find((o) => o.text.includes(${JSON.stringify(substr)}));
    if (!opt) return null;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    setter.call(sel, opt.value);
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return opt.text;
  })()`)
  assert.ok(selected, `Dropdown option not found: ${substr}`)
  await sleep(350)
  return selected
}

async function clickDepth(cdp, depth) {
  const ok = await evalJS(cdp, `(() => {
    const btn = Array.from(document.querySelectorAll('.cg-depth-btn')).find((b) => b.textContent.trim() === ${JSON.stringify(String(depth))});
    if (!btn) return false;
    btn.click();
    return true;
  })()`)
  assert.ok(ok, `Depth button not found: ${depth}`)
  await sleep(350)
}

async function assertConnectorsAnchored(cdp, label) {
  const report = await evalJS(cdp, `(() => {
    const svg = document.querySelector('svg.cg-connectors');
    const cards = Array.from(document.querySelectorAll('.cg-node-card')).map((el) => {
      const r = el.getBoundingClientRect();
      return {
        name: el.querySelector('.cg-node-name')?.textContent || '',
        left: r.left, right: r.right, top: r.top, bottom: r.bottom,
      };
    });
    const ctm = svg ? svg.getScreenCTM() : null;
    const toScreen = (x, y) => ctm
      ? { x: ctm.a * x + ctm.c * y + ctm.e, y: ctm.b * x + ctm.d * y + ctm.f }
      : { x, y };
    const distToCard = (pt, c) =>
      Math.hypot(Math.max(c.left - pt.x, 0, pt.x - c.right), Math.max(c.top - pt.y, 0, pt.y - c.bottom));
    const parseCoords = (d) => (d.match(/-?\\d+(?:\\.\\d+)?/g) || []).map(Number);
    const paths = Array.from(document.querySelectorAll('path.cg-connector-path')).map((p) => {
      const d = p.getAttribute('d') || '';
      const arrowEl = p.parentElement?.querySelector('path.cg-connector-arrow');
      const arrowD = arrowEl?.getAttribute('d') || '';
      const nums = parseCoords(d);
      const aNums = parseCoords(arrowD);
      if (nums.length < 4 || aNums.length < 6) {
        return { d, arrowD, valid: false };
      }
      const sRaw = { x: nums[0], y: nums[1] };
      const eRaw = { x: nums[nums.length - 2], y: nums[nums.length - 1] };
      const prevRaw = { x: nums[nums.length - 4], y: nums[nums.length - 3] };
      const baseX = aNums[0];
      const baseMidY = (aNums[1] + aNums[5]) / 2;
      const tipRaw = { x: aNums[2], y: aNums[3] };
      const s = toScreen(sRaw.x, sRaw.y);
      const tip = toScreen(tipRaw.x, tipRaw.y);
      const stroke = getComputedStyle(p).stroke;
      const arrowFill = arrowEl ? getComputedStyle(arrowEl).fill : '';
      return {
        valid: true,
        d,
        s,
        tip,
        startDist: Math.min(...cards.map((c) => distToCard(s, c))),
        tipDist: Math.min(...cards.map((c) => distToCard(tip, c))),
        endHorizontalDy: Math.abs(eRaw.y - prevRaw.y),
        baseMidDy: Math.abs(eRaw.y - baseMidY),
        baseXGap: Math.abs(eRaw.x - baseX),
        tipCenteredDy: Math.abs(tipRaw.y - baseMidY),
        stroke,
        arrowFill,
        highlighted: p.classList.contains('is-highlighted'),
      };
    });
    return {
      pathCount: paths.length,
      cardCount: cards.length,
      scrollDelta: document.documentElement.scrollHeight - window.innerHeight,
      theme: document.documentElement.getAttribute('data-theme') || 'light',
      paths,
    };
  })()`)

  assert.ok(report.pathCount > 0, `${label}: expected at least 1 connector path`)
  assert.equal(report.scrollDelta, 0, `${label}: page must not scroll`)
  for (const p of report.paths) {
    assert.ok(p.valid, `${label}: invalid path/arrow geometry: ${p.d}`)
    assert.ok(
      p.startDist <= 2,
      `${label}: connector start ${JSON.stringify(p.s)} is ${p.startDist.toFixed(1)}px outside nearest card`,
    )
    assert.ok(
      p.tipDist <= 2,
      `${label}: arrowhead tip ${JSON.stringify(p.tip)} is ${p.tipDist.toFixed(1)}px outside nearest card`,
    )
    assert.ok(
      p.endHorizontalDy <= 0.1,
      `${label}: final connector segment is not horizontal (dy=${p.endHorizontalDy.toFixed(3)})`,
    )
    assert.ok(
      p.baseMidDy <= 0.1 && p.tipCenteredDy <= 0.1 && p.baseXGap <= 1.2,
      `${label}: line does not meet arrowhead base center (baseMidDy=${p.baseMidDy}, tipCenteredDy=${p.tipCenteredDy}, baseXGap=${p.baseXGap})`,
    )
    assert.equal(
      p.stroke,
      p.arrowFill,
      `${label} [${report.theme}]: line stroke (${p.stroke}) != arrowhead fill (${p.arrowFill})`,
    )
  }
  console.log(`PASS ${label} [${report.theme}]: ${report.pathCount} connector(s) anchored, aligned, and color-matched`)
}

async function captureIfRequested(cdp, name) {
  const shotDir = process.env.SHOT_DIR
  if (!shotDir) return
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(join(shotDir, name), Buffer.from(data, 'base64'))
}

const appUrl = process.env.APP_URL || 'http://127.0.0.1:18080'
const chromePath = findCachedChrome()
const userDir = mkdtempSync(join(tmpdir(), 'ci-graph-e2e-'))
const chrome = spawn(chromePath, [
  '--headless=new',
  '--disable-gpu',
  '--no-sandbox',
  '--remote-debugging-port=0',
  `--user-data-dir=${userDir}`,
  'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] })

let port = 0
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Chrome did not start')), 15000)
  const onData = (chunk) => {
    const m = String(chunk).match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)
    if (m) {
      port = Number(m[1])
      clearTimeout(timer)
      resolve()
    }
  }
  chrome.stderr.on('data', onData)
  chrome.stdout.on('data', onData)
})

let cdp
try {
  const targets = await waitForJson(`http://127.0.0.1:${port}/json/list`)
  const page = targets.find((t) => t.type === 'page') || targets[0]
  cdp = new CDP(page.webSocketDebuggerUrl)
  await cdp.open()
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1366, height: 768, deviceScaleFactor: 1, mobile: false,
  })
  await cdp.send('Page.navigate', { url: `${appUrl}/commitgraph` })
  await waitForJson(`${appUrl}/api/graph`)
  await sleep(1000)

  await assertConnectorsAnchored(cdp, 'initial process_order_lifecycle (d1)')

  // Toggle dark mode explicitly and assert connector line/arrowhead color parity.
  await evalJS(cdp, `document.documentElement.setAttribute('data-theme', 'dark')`)
  await sleep(150)
  await assertConnectorsAnchored(cdp, 'dark process_order_lifecycle (d1)')
  await evalJS(cdp, `document.documentElement.setAttribute('data-theme', 'light')`)
  await sleep(150)
  await assertConnectorsAnchored(cdp, 'light process_order_lifecycle (d1)')

  await selectBySubstring(cdp, 'apply_promotional_discounts')
  await assertConnectorsAnchored(cdp, 'apply_promotional_discounts (d1)')

  await selectBySubstring(cdp, 'reserve_inventory_pool')
  await assertConnectorsAnchored(cdp, 'reserve_inventory_pool (d1)')

  await selectBySubstring(cdp, 'apply_promotional_discounts')
  await assertConnectorsAnchored(cdp, 'back to apply_promotional_discounts (d1)')
  await captureIfRequested(cdp, 'item1-apply-depth1.png')

  await clickDepth(cdp, 2)
  await assertConnectorsAnchored(cdp, 'apply_promotional_discounts (d2)')
  await captureIfRequested(cdp, 'item1-apply-depth2.png')
} finally {
  cdp?.close()
  chrome.kill()
  await sleep(250)
  try { rmSync(userDir, { recursive: true, force: true }) } catch { /* ignore */ }
}
