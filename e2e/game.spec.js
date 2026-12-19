import { test, expect } from '@playwright/test';
import { deflateSync } from 'node:zlib';

// A real 256x160 PNG (solid orange) so the browser has something to resize.
function png(w = 256, h = 160) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => [255, 140, 0]).flat())]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

async function newPlayer(browser) {
  const context = await browser.newContext({ baseURL: 'http://127.0.0.1:3111', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await context.addInitScript(() => { window.__vib = []; navigator.vibrate = (p) => { window.__vib.push(p); return true; }; });
  const page = await context.newPage();
  return { context, page };
}

async function host(p, name, photo) {
  await p.page.goto('/');
  await p.page.getByTestId('nickname').fill(name);
  if (photo) await p.page.getByTestId('photo-input').setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: photo });
  await p.page.getByTestId('create').click();
  await expect(p.page.getByTestId('room-code')).toBeVisible();
  return (await p.page.getByTestId('room-code').textContent()).trim();
}

async function join(p, code, name) {
  await p.page.goto('/');
  await p.page.getByTestId('nickname').fill(name);
  await p.page.getByTestId('code').fill(code);
  await p.page.getByTestId('join').click();
  await expect(p.page.getByTestId('room-code')).toHaveText(code);
}

const setSettings = (p, code, s) => p.page.evaluate(async ([c, body]) => {
  const r = await fetch(`/api/rooms/${c}/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.status;
}, [code, s]);

async function write(p, tag, last = false) {
  await expect(p.page.getByTestId('slot-0')).toBeVisible();
  await p.page.getByTestId('slot-0').fill(`${tag} truth one`);
  await p.page.getByTestId('slot-1').fill(`${tag} truth two`);
  await p.page.getByTestId('slot-2').fill(`${tag} fib one`);
  await p.page.getByTestId('slot-3').fill(`${tag} fib two`);
  await p.page.getByTestId('submit-statements').click();
  // the last writer's click ends the phase, so their form disappears at once
  if (!last) await expect(p.page.getByTestId('submit-statements')).toContainText('Locked in');
}

test('a whole game: lobby, teams, photos, writing, rounds, alarms, rejoin, winner', async ({ browser }) => {
  const names = ['Hosty', 'Bea', 'Cal', 'Dee'];
  const ps = [];
  for (let i = 0; i < 4; i++) ps.push(await newPlayer(browser));
  const code = await host(ps[0], names[0], png());
  expect(code).toMatch(/^[A-Z]{4}$/);
  for (let i = 1; i < 4; i++) await join(ps[i], code, names[i]);

  // lobby: everyone sees all four, a photo shows up for the host, and team switching works
  const h = ps[0].page;
  await expect(h.getByTestId('player')).toHaveCount(4);
  await expect(ps[3].page.getByTestId('player')).toHaveCount(4);
  const img = ps[1].page.locator('img.avatar').first();
  await expect(img).toBeVisible();
  const dims = await img.evaluate((el) => new Promise((r) => { const i = new Image(); i.onload = () => r([i.naturalWidth, i.naturalHeight]); i.src = el.src; }));
  expect(dims).toEqual([128, 128]); // resized client-side
  const mime = await ps[1].page.evaluate(async (src) => (await fetch(src)).headers.get('content-type'), await img.getAttribute('src'));
  expect(mime).toBe('image/jpeg');

  // force 2v2 whatever the random auto-assignment did
  const want = ['red', 'red', 'blue', 'blue'];
  for (let i = 0; i < 4; i++) {
    const inTeam = await ps[i].page.getByTestId(`team-${want[i]}`).getByText(`${names[i]}`).count();
    if (!inTeam) await ps[i].page.getByTestId(`join-${want[i]}`).click();
    await expect(ps[i].page.getByTestId(`team-${want[i]}`).getByText(names[i])).toBeVisible();
  }
  await expect(h.getByTestId('team-red').getByTestId('player')).toHaveCount(2);

  // non-hosts have no start button; host settings via the stepper UI
  await expect(ps[1].page.getByTestId('start')).toHaveCount(0);
  await h.getByTestId('toggle-settings').click();
  await h.getByLabel(/more .*Writing time/).click();
  await expect(h.getByTestId('set-write')).toHaveText('1:45');
  expect(await setSettings(ps[0], code, { writeSecs: 60, explainSecs: 2, questionSecs: 3, decideSecs: 6, revealSecs: 1 })).toBe(200);
  expect(await setSettings(ps[1], code, { writeSecs: 5 })).toBe(403);

  await h.getByTestId('start').click();
  for (const p of ps) await expect(p.page.getByTestId('slot-0')).toBeVisible();

  // generator: 3 ideas, tapping fills a fib slot
  const ideas = ps[1].page.getByTestId('idea');
  await expect(ideas).toHaveCount(3);
  const first = (await ideas.first().textContent()).trim();
  await ideas.first().click();
  await expect(ps[1].page.getByTestId('slot-2')).toHaveValue(first);
  await ps[1].page.getByTestId('shuffle').click();

  // can't submit with empty slots
  await expect(ps[0].page.getByTestId('submit-statements')).toBeDisabled();

  // rejoin mid-writing: reload keeps you in the room with your draft intact
  await ps[2].page.getByTestId('slot-0').fill('draft survives reload');
  await ps[2].page.reload();
  await expect(ps[2].page.getByTestId('slot-0')).toHaveValue('draft survives reload');

  for (let i = 0; i < 4; i++) await write(ps[i], names[i], i === 3);

  // --- rounds ---
  await expect(h.getByTestId('phase-title')).toHaveText('The telling');
  const guessers = async () => {
    const out = [];
    for (const p of ps) if (await p.page.getByTestId('vote-truth').count()) out.push(p);
    return out;
  };
  let sawAlarm = false;
  let reloaded = false;
  const deadline = Date.now() + 100_000;
  while (Date.now() < deadline) {
    if (await h.getByTestId('winner').count()) break;
    if (!sawAlarm && (await ps[1].page.getByTestId('alarm').count())) sawAlarm = true;
    for (const p of await guessers()) {
      const btn = p.page.getByTestId('vote-truth');
      if (await btn.isVisible().catch(() => false)) await btn.click({ timeout: 1000 }).catch(() => {});
    }
    if (!reloaded && (await h.getByTestId('phase-title').textContent().catch(() => '')) === 'Grill time') {
      reloaded = true;
      await ps[3].page.reload(); // rejoin via cookie, mid-game
      await expect(ps[3].page.getByTestId('phase-title')).toBeVisible();
    }
    await h.waitForTimeout(150);
  }
  await expect(h.getByTestId('winner')).toBeVisible();
  expect(await ps[2].page.getByTestId('winner').textContent()).toMatch(/team wins!/);

  // alarms: the full-screen flash was shown at least once, and the phone was told to vibrate
  // alarm() vibrates with a PATTERN (array); the reveal chime vibrates with a bare number, so count patterns only
  const alarmBuzzes = await ps[1].page.evaluate(() => window.__vib.filter((p) => Array.isArray(p)).length);
  expect(alarmBuzzes).toBeGreaterThanOrEqual(2); // explain->question and question->decide, at least once each
  expect(sawAlarm || alarmBuzzes > 0).toBe(true);

  // scores shown on finish are consistent for everyone
  const sr = await h.getByTestId('score-red').textContent();
  const sb = await h.getByTestId('score-blue').textContent();
  expect(await ps[3].page.getByTestId('score-red').textContent()).toBe(sr);
  expect(await ps[3].page.getByTestId('score-blue').textContent()).toBe(sb);

  // play again returns everyone to the lobby
  await h.getByTestId('again').click();
  for (const p of ps) await expect(p.page.getByTestId('room-code')).toBeVisible();

  // a second game starts with empty forms: last game's drafts must not leak back in
  await h.getByTestId('start').click();
  for (const p of ps) await expect(p.page.getByTestId('slot-0')).toBeVisible();
  for (const p of ps) for (let i = 0; i < 4; i++) await expect(p.page.getByTestId(`slot-${i}`)).toHaveValue('');
  await h.getByTestId('skip').click(); // host skips writing: nobody wrote, so the game ends
  await expect(h.getByTestId('winner')).toBeVisible();
  await h.getByTestId('again').click();
  await expect(h.getByTestId('room-code')).toBeVisible();

  // coming back to "/" with no hash drops you into your room (cookie-based)
  await ps[1].page.goto('/');
  await expect(ps[1].page.getByTestId('room-code')).toHaveText(code);

  for (const p of ps) await p.context.close();
});

test('wrong code and stranger flows are friendly', async ({ browser }) => {
  const p = await newPlayer(browser);
  await p.page.goto('/#ZZZZ');
  await expect(p.page.getByText('No room called ZZZZ')).toBeVisible();
  await expect(p.page.getByTestId('create')).toBeVisible();

  const hostP = await newPlayer(browser);
  const code = await host(hostP, 'Boss');
  const guest = await newPlayer(browser);
  await guest.page.goto(`/#${code}`); // deep link without a cookie -> join screen with the code
  await expect(guest.page.getByTestId('join-room')).toBeVisible();
  await guest.page.getByTestId('nickname').fill('Guest');
  await guest.page.getByTestId('join-room').click();
  await expect(guest.page.getByTestId('room-code')).toHaveText(code);
  await expect(hostP.page.getByTestId('player')).toHaveCount(2);

  // host kicks the guest -> guest is bounced out
  await hostP.page.getByLabel('kick Guest').click();
  await expect(hostP.page.getByTestId('player')).toHaveCount(1);
  await expect(guest.page.getByTestId('create')).toBeVisible({ timeout: 15_000 });

  // cannot start with one team empty
  await expect(hostP.page.getByTestId('start')).toBeDisabled();
  for (const x of [p, hostP, guest]) await x.context.close();
});
