import { chromium } from '/usr/local/share/bun-global/node_modules/playwright/index.mjs';
import fs from 'fs';
import path from 'path';

const URL = 'http://localhost:3000';
const CHROME = '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell';

function createPercussiveWav(filename, bpm, durSec = 14) {
  const sr = 22050;
  const numSamples = Math.floor(sr * durSec);
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);

  const beatPeriod = 60 / bpm;
  for (let i = 0; i < numSamples; i++) {
    const t = i / sr;
    const beatPos = t % beatPeriod;
    const kick = Math.exp(-beatPos * 18) * Math.sin(2 * Math.PI * (55 + 90 * Math.exp(-beatPos * 25)) * beatPos);
    const hatPos = t % (beatPeriod * 0.5);
    const hat = Math.exp(-hatPos * 45) * Math.sin(2 * Math.PI * 1950 * t) * 0.25;
    const chord = Math.sin(2 * Math.PI * 220 * t) * 0.16 + Math.sin(2 * Math.PI * 330 * t) * 0.12;
    const sample = Math.max(-0.95, Math.min(0.95, kick * 0.72 + hat + chord));
    buf.writeInt16LE(Math.round(sample * 32767), 44 + i * 2);
  }
  const outPath = path.join('tmp/pw_ui_test', filename);
  fs.writeFileSync(outPath, buf);
  return outPath;
}

async function enterStudio(page) {
  await page.goto(URL, { waitUntil: 'networkidle' });
  const deckAVisible = await page.locator('text=DECK A').first().isVisible({ timeout: 2500 }).catch(() => false);
  if (!deckAVisible) {
    const openBtn = page.locator('button:has-text("Abrir ShowLive"), button:has-text("Audio Local")').first();
    await openBtn.click();
  }
  await page.waitForSelector('text=DECK A', { timeout: 10000 });
  await page.waitForTimeout(500);
}

async function run() {
  const wavA = createPercussiveWav('Salsa_Mix_A.wav', 100, 14);
  const wavB = createPercussiveWav('Cumbia_Party_B.wav', 112, 14);

  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--autoplay-policy=no-user-gesture-required'],
  });

  const errors = [];
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (err) => errors.push(`PAGEERROR: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const txt = msg.text();
      if (!txt.includes('WebSocket')) errors.push(`CONSOLE_ERROR: ${txt}`);
    }
  });

  await enterStudio(page);

  // Upload generated WAV tracks via the library file input
  const fileInput = page.locator('input[type="file"][accept*="audio"]').first();
  await fileInput.setInputFiles([wavA, wavB]);
  await page.waitForTimeout(1000);

  // Load tracks into Deck A and Deck B
  const loadABtns = page.locator('button[title="Cargar en Deck A"]');
  const loadBBtns = page.locator('button[title="Cargar en Deck B"]');
  if ((await loadABtns.count()) > 0) await loadABtns.first().click();
  if ((await loadBBtns.count()) > 1) await loadBBtns.nth(1).click();
  else if ((await loadBBtns.count()) > 0) await loadBBtns.first().click();

  await page.waitForTimeout(1500);

  // Start playback on Deck A and Deck B briefly so waveforms & spinning platter & cues animate
  const playBtns = page.locator('button[title="Reproducir Deck"]');
  const pCount = await playBtns.count();
  if (pCount >= 1) await playBtns.first().click();
  await page.waitForTimeout(400);
  const playBtns2 = page.locator('button[title="Reproducir Deck"]');
  if ((await playBtns2.count()) >= 1) await playBtns2.first().click();
  await page.waitForTimeout(800);

  // Verify canvases have real non-empty painted pixels
  const canvasStats = await page.evaluate(() => {
    const canvases = Array.from(document.querySelectorAll('canvas'));
    return canvases.map((c, i) => {
      const rect = c.getBoundingClientRect();
      let nonZero = 0;
      try {
        const ctx = c.getContext('2d');
        if (ctx && c.width > 0 && c.height > 0) {
          const data = ctx.getImageData(0, 0, Math.min(260, c.width), Math.min(80, c.height)).data;
          for (let p = 0; p < data.length; p += 16) {
            if (data[p] > 25 || data[p + 1] > 25 || data[p + 2] > 25) nonZero++;
          }
        }
      } catch {}
      return {
        index: i,
        w: Math.round(rect.width),
        h: Math.round(rect.height),
        nonZero,
      };
    });
  });
  console.log('CANVAS_STATS_DESKTOP:', JSON.stringify(canvasStats));

  // Verify Desktop layout bounds (no horizontal scroll or vertical clipping)
  const desktopBounds = await page.evaluate(() => ({
    innerW: window.innerWidth,
    innerH: window.innerHeight,
    scrollW: document.documentElement.scrollWidth,
    scrollH: document.documentElement.scrollHeight,
  }));
  console.log('DESKTOP_BOUNDS:', JSON.stringify(desktopBounds));

  // Capture desktop screenshot with tracks loaded and playing
  await page.screenshot({ path: 'tmp/pw_ui_test/desktop.png' });

  // Test interactive controls: Hot Cue 5 click to store, Quitar Voz stem toggle, Beat Loop toggle, SYNC, Pitch %
  const cue5Btn = page.locator('button:has-text("Cue 5")').first();
  if (await cue5Btn.isVisible().catch(() => false)) {
    await cue5Btn.click();
    await page.waitForTimeout(200);
  }
  const stemVoiceBtn = page.locator('button[title*="Quitar voz"]').first();
  if (await stemVoiceBtn.isVisible().catch(() => false)) {
    await stemVoiceBtn.click();
    await page.waitForTimeout(150);
    await page.locator('button[title*="Pista Sin Voz activa"]').first().click();
  }
  const loopBtn = page.locator('button[title*="Loop automático"]').first();
  if (await loopBtn.isVisible().catch(() => false)) {
    await loopBtn.click();
    await page.waitForTimeout(300);
    await loopBtn.click();
  }
  const syncBtn = page.locator('button[title*="Igualar Pitch/BPM"]').first();
  if (await syncBtn.isVisible().catch(() => false)) {
    await syncBtn.click();
    await page.waitForTimeout(200);
  }
  const tonoPitchBtn = page.locator('button[title*="TONO (semitonos) y PITCH"]').first();
  await tonoPitchBtn.click();
  await page.locator('button[title*="Subir Pitch"]').first().click();
  await page.locator('button[title*="volver al 0.0%"]').first().click();

  // Tablet Landscape 1024x600 verification
  await page.setViewportSize({ width: 1024, height: 600 });
  await page.waitForTimeout(600);
  const tabletBounds = await page.evaluate(() => {
    const sections = Array.from(document.querySelectorAll('main > section'));
    const rects = sections.map((s) => {
      const r = s.getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height) };
    });
    return {
      innerW: window.innerWidth,
      innerH: window.innerHeight,
      scrollW: document.documentElement.scrollWidth,
      scrollH: document.documentElement.scrollHeight,
      rects,
    };
  });
  console.log('TABLET_BOUNDS:', JSON.stringify(tabletBounds));
  await page.screenshot({ path: 'tmp/pw_ui_test/tablet.png' });

  // Mobile 390x844 verification
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(500);
  const mobileBounds = await page.evaluate(() => ({
    innerW: window.innerWidth,
    innerH: window.innerHeight,
    scrollW: document.documentElement.scrollWidth,
    scrollH: document.documentElement.scrollHeight,
  }));
  console.log('MOBILE_BOUNDS:', JSON.stringify(mobileBounds));
  await page.screenshot({ path: 'tmp/pw_ui_test/mobile.png' });

  await browser.close();
  console.log('ERRORS_COUNT:', errors.length);
  if (errors.length > 0) {
    console.error(errors.join('\n'));
    process.exit(1);
  }
  console.log('ALL_UPPER_DESIGN_CHECKS_PASSED');
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
