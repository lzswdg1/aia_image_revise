/**
 * Headless browser smoke test for the light "paper studio" workbench (fixture
 * providers). It asserts the 1440×900 full-height layout and drives every UI
 * flow through the real DOM: upload → chat generate → preview/draft views →
 * accept → rectangle selection → region edit → text edit → compare slider →
 * same-turn switch_version → undo/redo → export → trace-thumbnail focus.
 *
 * Screenshots are saved to verify-out/ui/.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { buildServer } from '../src/server.ts';
import { makeTwoCupsPng } from '../tests/helpers.ts';

const outDir = path.resolve('verify-out/ui');
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const env: NodeJS.ProcessEnv = {
  ...process.env,
  LLM_PROVIDER: 'fixture',
  IMAGE_BACKEND: 'fixture',
  DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-image-agent-ui-')),
};
const bundle = await buildServer({ env });
const baseUrl = await bundle.app.listen({ port: 0, host: '127.0.0.1' });
const uploadPath = path.join(outDir, 'upload-two-cups.png');
fs.writeFileSync(uploadPath, await makeTwoCupsPng());

const VIEWPORT = { width: 1440, height: 900 };
const checks: Array<{ name: string; ok: boolean }> = [];
function check(name: string, ok: unknown, detail?: unknown) {
  checks.push({ name, ok: Boolean(ok) });
  console.log(`  ${ok ? '✓' : '✗'} ${name}`);
  if (!ok) throw new Error(`UI CHECK FAILED: ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);
}

const pageErrors: string[] = [];

function chromiumExecutable(): string | undefined {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE) return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const cache = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  try {
    const entries = fs
      .readdirSync(cache)
      .filter((name) => /^chromium-\d+$/.test(name))
      .sort()
      .reverse();
    for (const entry of entries) {
      const candidate = path.join(
        cache,
        entry,
        'chrome-mac-arm64',
        'Google Chrome for Testing.app',
        'Contents',
        'MacOS',
        'Google Chrome for Testing',
      );
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    /* fall through to Playwright's own lookup */
  }
  return undefined;
}

const executablePath = chromiumExecutable();
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1, acceptDownloads: true });
page.on('pageerror', (error: Error) => pageErrors.push(error.message));
page.on('console', (message) => {
  if (message.type() === 'error') pageErrors.push(message.text());
});

async function sendMessage(text: string) {
  const textarea = page.locator('.chat-composer textarea');
  await textarea.fill(text);
  await page.locator('[data-action=send]').click();
}

async function acceptDraft() {
  await page.locator('[data-action=accept-draft]').click();
  await page.waitForSelector('.draft-action-bar', { state: 'detached', timeout: 10000 });
}

async function readLayout() {
  return page.evaluate(() => {
    const boxes: Record<string, { x: number; y: number; width: number; height: number; right: number; bottom: number } | null> = {
      topbar: null,
      workspace: null,
      sidebar: null,
      center: null,
      right: null,
      stageArea: null,
      statusBar: null,
      composerArea: null,
      stageCanvas: null,
    };
    const mapping: Record<string, string> = {
      topbar: '.topbar',
      workspace: '.workspace',
      sidebar: '.sidebar',
      center: '.center-pane',
      right: '.right-pane',
      stageArea: '.stage-area',
      statusBar: '.canvas-status',
      composerArea: '.chat-composer-area',
      stageCanvas: '.stage-canvas:not(.stage-static)',
    };
    for (const key of Object.keys(mapping)) {
      const element = document.querySelector(mapping[key]!);
      if (!element) {
        boxes[key] = null;
        continue;
      }
      const box = element.getBoundingClientRect();
      boxes[key] = { x: box.x, y: box.y, width: box.width, height: box.height, right: box.right, bottom: box.bottom };
    }
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight,
      bodyScrollWidth: document.body.scrollWidth,
      bodyScrollHeight: document.body.scrollHeight,
      bodyOverflow: getComputedStyle(document.body).getPropertyValue('overflow'),
      topbar: boxes.topbar,
      workspace: boxes.workspace,
      sidebar: boxes.sidebar,
      center: boxes.center,
      right: boxes.right,
      stageArea: boxes.stageArea,
      statusBar: boxes.statusBar,
      composerArea: boxes.composerArea,
      centerBg: document.querySelector('.center-pane')
        ? getComputedStyle(document.querySelector('.center-pane')!).backgroundColor
        : null,
      topbarBg: document.querySelector('.topbar')
        ? getComputedStyle(document.querySelector('.topbar')!).backgroundColor
        : null,
      sidebarBg: document.querySelector('.sidebar')
        ? getComputedStyle(document.querySelector('.sidebar')!).backgroundColor
        : null,
      rightBg: document.querySelector('.right-pane')
        ? getComputedStyle(document.querySelector('.right-pane')!).backgroundColor
        : null,
      stageCanvas: boxes.stageCanvas,
    };
  });
}

try {
  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await page.waitForSelector('.topbar .product-name');
  await page.waitForSelector('.fixture-badge');
  const bodyText = await page.locator('body').innerText();
  check('light studio shell renders without old dark panel classes', (await page.locator('.panel').count()) === 0);
  check('product title is the plain top-bar name', (await page.locator('.product-name').innerText()) === '图片 Agent');
  check('fixture badge replaces full-width fixture banner', (await page.locator('.fixture-badge').innerText()).includes('FIXTURE 模式') && (await page.locator('.fixture-banner').count()) === 0);
  check(
    'no engineering-manual copy in the visible UI',
    !/EXIF|递增修订号|采纳才会创建子版本|服务端统一|Fastify|@google\/genai/.test(bodyText),
  );

  /* fixture badge popover (hover, then click) */
  await page.locator('[data-action=fixture-badge]').hover();
  await page.waitForSelector('.fixture-popover', { state: 'visible' });
  check('fixture popover also opens on hover', true);
  await page.locator('[data-action=fixture-badge]').click();
  await page.waitForSelector('.fixture-popover', { state: 'visible' });
  const fixturePopoverText = await page.locator('.fixture-popover').innerText();
  check(
    'fixture popover explains .env configuration',
    fixturePopoverText.includes('LLM_API_KEY') && fixturePopoverText.includes('GEMINI_API_KEY') && fixturePopoverText.includes('.env'),
  );

  /* runtime status popover */
  await page.locator('[data-action=runtime-status]').click();
  await page.waitForSelector('.runtime-popover', { state: 'visible' });
  const runtimePopoverText = await page.locator('.runtime-popover').innerText();
  check(
    'runtime popover shows provider, full model names and selection mode',
    runtimePopoverText.includes('fixture-orchestrator') &&
      runtimePopoverText.includes('fixture-image-backend') &&
      runtimePopoverText.includes('binary_mask') &&
      runtimePopoverText.includes('编排') &&
      runtimePopoverText.includes('图像后端'),
  );
  check(
    'runtime trigger uses compact orchestrator/image shorthand',
    (await page.locator('[data-action=runtime-status]').innerText()).replace(/\s+/g, ' ').trim() === 'fixture / fixture',
  );
  await page.locator('[data-action=runtime-status]').click();
  await page.mouse.move(700, 500);
  await page.waitForFunction(() => {
    const popover = document.querySelector('.runtime-popover') as HTMLElement | null;
    return !popover || getComputedStyle(popover).display === 'none';
  });

  /* 1440×900 shell geometry before upload */
  let layout = await readLayout();
  check('viewport is 1440×900', layout.innerWidth === 1440 && layout.innerHeight === 900, layout.innerWidth);
  check('top bar is exactly 44px tall', layout.topbar !== null && Math.abs(layout.topbar.height - 44) < 0.5, layout.topbar);
  check('workspace fills the rest of the viewport', layout.workspace !== null && Math.abs(layout.workspace.height - 856) < 1, layout.workspace);
  check('sidebar is 220px and right panel is 360px', layout.sidebar?.width === 220 && layout.right?.width === 360, [layout.sidebar, layout.right]);
  check('center canvas pane is at least 50% of viewport width', layout.center !== null && layout.center.width >= 720, layout.center);
  check('no outer scrollbars at 1440×900', layout.scrollHeight <= 900 && layout.scrollWidth <= 1440 && layout.bodyScrollHeight <= 900, layout);
  check('center stage background is #E3E7E8', layout.centerBg === 'rgb(227, 231, 232)', layout.centerBg);
  check('top bar / sidebar surface is #F4F5F4', layout.topbarBg === 'rgb(244, 245, 244)' && layout.sidebarBg === 'rgb(244, 245, 244)', [layout.topbarBg, layout.sidebarBg]);
  await page.screenshot({ path: path.join(outDir, '01-empty.png') });

  /* upload → standardized original version */
  await page.locator('.file-input').setInputFiles(uploadPath);
  await page.waitForSelector('.stage-canvas:not(.stage-static) img', { timeout: 10000 });
  await page.waitForFunction(() => {
    const image = document.querySelector('.stage-canvas:not(.stage-static) img') as HTMLImageElement | null;
    const box = document.querySelector('.stage-canvas:not(.stage-static)') as HTMLElement | null;
    return image !== null && image.complete && image.naturalWidth === 1024 && Boolean(box && box.getBoundingClientRect().width > 100);
  });
  await page.waitForFunction(() => document.querySelectorAll('.version-list li').length === 1);
  check('upload created the original version', (await page.locator('.version-list li').count()) === 1);
  check('canvas shows the standardized 1024×768 version in status bar', (await page.locator('.canvas-status').innerText()).includes('1024 × 768'));
  check('example prompts appear only before the first message', (await page.locator('.example-chip').count()) > 0);

  layout = await readLayout();
  check('uploaded canvas fits inside the center pane', layout.stageCanvas !== null && layout.stageCanvas.width > 600 && layout.stageCanvas.height > 450 && layout.stageCanvas.x >= layout.center!.x && layout.stageCanvas.right <= layout.center!.right, layout.stageCanvas);
  check('canvas stage area keeps the main viewport share', layout.stageArea !== null && layout.stageArea.height > 600 && layout.center!.width >= 720, layout.stageArea);
  check('fixed right composer is inside the viewport', layout.composerArea !== null && layout.composerArea.bottom <= 900 && layout.composerArea.bottom >= 800, layout.composerArea);
  check('status bar is 28px tall', layout.statusBar !== null && Math.abs(layout.statusBar.height - 28) < 0.6, layout.statusBar);
  check('no outer scrollbars after upload', layout.scrollHeight <= 900 && layout.scrollWidth <= 1440, layout);
  check(
    'three panes abut without overlap (sidebar 220 | canvas 860 | right 360)',
    layout.sidebar?.right === 220 && layout.center?.x === 220 && layout.center?.right === 1080 && layout.right?.x === 1080 && layout.center?.width === 860,
  );

  /* top-bar children do not overlap or clip */
  const topbarChildren = await page.evaluate(() => {
    const bar = document.querySelector('.topbar')!.getBoundingClientRect();
    const items = [...document.querySelectorAll('.topbar-left > *, .topbar-center > *, .topbar-right > *')];
    return items
      .filter((el) => getComputedStyle(el).display !== 'none')
      .map((el) => {
        const box = el.getBoundingClientRect();
        return { tag: el.tagName, text: (el.textContent || '').trim().slice(0, 20), x: box.x, y: box.y, right: box.right, bottom: box.bottom, barX: bar.x, barRight: bar.right, barY: bar.y, barBottom: bar.bottom };
      });
  });
  check(
    'top-bar controls stay within the 44px bar without clipping',
    topbarChildren.every(
      (box) => box.x >= box.barX - 0.5 && box.right <= box.barRight + 0.5 && box.y >= box.barY - 0.5 && box.bottom <= box.barBottom + 0.5,
    ),
    topbarChildren,
  );
  await page.screenshot({ path: path.join(outDir, '02-uploaded.png') });

  /* generate via chat → draft auto view → action bar */
  await sendMessage('生成一张抽象风景图');
  await page.waitForSelector('.draft-action-bar', { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('.view-tab[data-view="draft"]')?.getAttribute('aria-selected') === 'true');
  check('example prompts collapse after the conversation starts', (await page.locator('.example-chip').count()) === 0);
  check('draft creation switches the main stage to 待采纳预览', (await page.locator('.view-tab[data-view="draft"]').getAttribute('aria-selected')) === 'true');
  check('old draft card is removed', (await page.locator('.draft-panel').count()) === 0);
  check('generate tool trace shows a status dot, tool name, duration and FIXTURE tag', await page.evaluate(() => {
    const card = [...document.querySelectorAll('.trace-card')].find((c) => (c.textContent || '').includes('generate_image'));
    return Boolean(
      card &&
        card.querySelector('.trace-dot.status-ok') &&
        card.querySelector('.trace-name')?.textContent === 'generate_image' &&
        card.querySelector('.trace-duration') &&
        [...card.querySelectorAll('.trace-tag')].some((t) => t.textContent === 'FIXTURE'),
    );
  }));
  check('trace card exposes a 44×44 clickable product thumbnail', await page.evaluate(() => {
    const thumb = document.querySelector('.trace-thumb') as HTMLElement | null;
    if (!thumb) return false;
    const box = thumb.getBoundingClientRect();
    return Math.round(box.width) === 44 && Math.round(box.height) === 44 && Boolean(thumb.querySelector('img'));
  }));
  const detailsSummary = await page.locator('.trace-details > summary').first().innerText();
  check('trace details are collapsed behind 详情', detailsSummary.trim() === '详情' && (await page.locator('.trace-details').first().getAttribute('open')) === null);
  await page.locator('.trace-details > summary').first().click();
  const detailsText = await page.locator('.trace-details').first().innerText();
  check(
    '详情 contains turn_id / req_id / rev / version_id plus raw args & result JSON',
    ['turn_id', 'req_id', 'rev', 'version_id', 'args', 'result', '"prompt"'].every((token) => detailsText.includes(token)),
    detailsText.slice(0, 300),
  );
  await page.locator('.trace-details > summary').first().click();
  check('preview requires explicit adoption (version tree still has 1 version)', (await page.locator('.version-list li').count()) === 1);
  check('draft action bar offers accept + discard with a primary black button', await page.evaluate(() => {
    const accept = document.querySelector('[data-action=accept-draft]') as HTMLElement | null;
    const discard = document.querySelector('[data-action=discard-draft]') as HTMLElement | null;
    return (
      Boolean(accept && discard) &&
      accept!.textContent?.trim() === '采纳为新版本' &&
      discard!.textContent?.trim() === '丢弃' &&
      getComputedStyle(accept!).backgroundColor === 'rgb(24, 24, 27)'
    );
  }));
  await page.waitForFunction(() => {
    const image = document.querySelector('.stage-static img') as HTMLImageElement | null;
    return image !== null && image.complete && image.naturalWidth === 1024;
  });
  await page.screenshot({ path: path.join(outDir, '03-generated-preview.png') });

  /* view tab switching + trace thumbnail focus */
  await page.locator('.view-tab[data-view="current"]').click();
  await page.waitForFunction(() => {
    const current = document.querySelector('.stage-canvas:not(.stage-static)') as HTMLElement | null;
    return current !== null && getComputedStyle(current).display !== 'none';
  });
  check('current-version tab switches the stage back to the editable canvas', await page.locator('.stage-canvas:not(.stage-static)').isVisible());
  await page.locator('.turn').last().locator('.trace-thumb').click();
  await page.waitForFunction(() => document.querySelector('.view-tab[data-view="draft"]')?.getAttribute('aria-selected') === 'true');
  check('clicking the trace thumbnail focuses the draft preview in the main canvas', await page.locator('.stage-static').isVisible());

  await acceptDraft();
  await page.waitForFunction(() => document.querySelectorAll('.version-list li').length === 2);
  await page.waitForFunction(() => document.querySelector('.view-tab[data-view="current"]')?.getAttribute('aria-selected') === 'true');
  check('adopting created version 2 and returned to the current view', (await page.locator('.version-list li').count()) === 2);

  /* draw a rectangle over the right cup, confirm selection */
  await page.locator('[data-action=tool-rect]').click();
  const canvas = page.locator('.stage-canvas:not(.stage-static) canvas.selection-overlay');
  const box = await canvas.boundingBox();
  if (!box) throw new Error('canvas has no layout box');
  const toX = (x: number) => box.x + (x / 1024) * box.width;
  const toY = (y: number) => box.y + (y / 768) * box.height;
  await page.mouse.move(toX(660), toY(280));
  await page.mouse.down();
  await page.mouse.move(toX(920), toY(520), { steps: 8 });
  await page.mouse.up();
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-action=confirm-selection]') as HTMLButtonElement | null;
    return button !== null && !button.disabled;
  });
  const overlayPixel = await page.evaluate(() => {
    const canvas = document.querySelector('.stage-canvas:not(.stage-static) canvas.selection-overlay') as HTMLCanvasElement;
    const context = canvas.getContext('2d')!;
    const center = context.getImageData(790, 400, 1, 1).data;
    const edge = context.getImageData(660, 400, 1, 1).data;
    return { center: [...center], edge: [...edge] };
  });
  check('selection overlay uses rgba(220,38,38,0.35) with a fine red edge', overlayPixel.center[0] >= 218 && overlayPixel.center[0] <= 222 && Math.abs(overlayPixel.center[3] - 89) <= 2 && overlayPixel.edge[3] > 150, overlayPixel);
  await page.screenshot({ path: path.join(outDir, '04-selection-drawn.png') });
  await page.locator('[data-action=confirm-selection]').click();
  await page.waitForFunction(() => /sel_[a-z0-9]+/.test(document.querySelector('.canvas-status')?.textContent ?? ''), undefined, { timeout: 10000 });
  const statusText = (await page.locator('.canvas-status').textContent()) ?? '';
  check('status bar shows dims · version_id · rev · selection state', /1024 × 768\s*·\s*v_[a-z0-9]+\s*·\s*rev \d+\s*·\s*sel_[a-z0-9]+/.test(statusText), statusText);
  await page.screenshot({ path: path.join(outDir, '05-selection-confirmed.png') });

  /* region edit via chat → accept */
  await sendMessage('把杯子的颜色改成红色');
  await page.waitForSelector('.draft-action-bar', { timeout: 15000 });
  check(
    'selected-turn trace is edit_region',
    (await page.locator('.turn').last().locator('.trace-name').allTextContents()).join(',') === 'edit_region',
  );
  check(
    'trace card tags the selection and the fixture result',
    await page.evaluate(() => {
      const turns = [...document.querySelectorAll('.turn')];
      const lastTurn = turns[turns.length - 1];
      const card = lastTurn ? lastTurn.querySelector('.trace-card') : null;
      const tags = card ? [...card.querySelectorAll('.trace-tag')].map((t) => t.textContent) : [];
      return tags.includes('选区') && tags.includes('FIXTURE');
    }),
  );
  await acceptDraft();
  await page.waitForFunction(() => document.querySelectorAll('.version-list li').length === 3);
  await page.waitForFunction(() => !(document.querySelector('.canvas-status')?.textContent ?? '').includes('sel_'));
  check('adopting a new version clears the old selection binding', (await page.locator('.status-selection').innerText()) === '无选区');

  await sendMessage('把背景换成浅灰色');
  await page.waitForSelector('.draft-action-bar', { timeout: 15000 });
  check(
    'cleared-selection turn uses edit_image',
    (await page.locator('.turn').last().locator('.trace-name').allTextContents()).join(',') === 'edit_image',
  );
  await acceptDraft();
  await page.waitForFunction(() => document.querySelectorAll('.version-list li').length === 4);

  /* compare slider via top-bar toggle */
  await page.locator('[data-action=toggle-compare]').click();
  await page.waitForSelector('.compare-frame');
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll('.compare-frame img')] as HTMLImageElement[];
    return imgs.length === 2 && imgs.every((i) => i.complete && i.naturalWidth > 0);
  });
  check('compare slider shows before/after images', (await page.locator('.compare-frame img').count()) === 2);
  check('top-bar 原图对比 reflects active state', (await page.locator('[data-action=toggle-compare]').getAttribute('aria-pressed')) === 'true');
  await page.locator('.compare-controls button', { hasText: '查看原图' }).click();
  check('compare split can show the original', (await page.locator('.compare-frame').getAttribute('class'))?.split(' ').includes('at-edge'));
  await page.locator('.compare-controls button', { hasText: '恢复对比' }).click();
  await page.screenshot({ path: path.join(outDir, '06-compare-slider.png') });
  await page.locator('[data-action=toggle-compare]').click();
  await page.waitForFunction(() => document.querySelector('.view-tab[data-view="current"]')?.getAttribute('aria-selected') === 'true');

  /* same-turn switch_version → edit_image */
  await sendMessage('切回上一版，再把背景换成浅黄色');
  await page.waitForSelector('.draft-action-bar', { timeout: 15000 });
  const lastTurnNames = await page.locator('.turn').last().locator('.trace-name').allTextContents();
  check('same turn ran switch_version then edit_image', lastTurnNames.join(',') === 'switch_version,edit_image');
  const lastTurnText = await page.locator('.turn').last().innerText();
  check('switch_version trace has no stale marker', !lastTurnText.includes('快照已变化'));
  check('draft preview view is active again', (await page.locator('.view-tab[data-view="draft"]').getAttribute('aria-selected')) === 'true');
  await page.screenshot({ path: path.join(outDir, '07-switch-turn-preview.png') });
  await acceptDraft();
  await page.waitForFunction(() => document.querySelectorAll('.version-list li').length === 5);
  check('switched-branch edit adopted as version 5', (await page.locator('.version-list li').count()) === 5);

  /* undo + redo through the top bar */
  const statusBeforeUndo = (await page.locator('.canvas-status').textContent()) ?? '';
  await page.locator('[data-action=undo]').click();
  await page.waitForFunction(
    (previous) => (document.querySelector('.canvas-status')?.textContent ?? '') !== previous,
    statusBeforeUndo,
  );
  const statusAfterUndo = (await page.locator('.canvas-status').textContent()) ?? '';
  await page.locator('[data-action=redo]').click();
  await page.waitForFunction(
    (undoText) => (document.querySelector('.canvas-status')?.textContent ?? '') !== undoText,
    statusAfterUndo,
  );
  const statusAfterRedo = (await page.locator('.canvas-status').textContent()) ?? '';
  check('UI undo and redo moved the current version', statusAfterUndo !== statusBeforeUndo && statusAfterRedo !== statusAfterUndo, { statusBeforeUndo, statusAfterUndo, statusAfterRedo });

  /* export download via top bar */
  check('top-bar export link points at the current PNG', (await page.locator('[data-action=export]').getAttribute('href'))?.endsWith('/export'));
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('[data-action=export]').click(),
  ]);
  const exportPath = path.join(outDir, '10-export-current.png');
  await download.saveAs(exportPath);
  const exportHead = fs.readFileSync(exportPath).subarray(0, 8).toString('hex');
  check('export download is a real PNG file', download.suggestedFilename().endsWith('.png') && exportHead === '89504e470d0a1a0a', download.suggestedFilename());

  /* trace thumbnail for an already-accepted preview focuses in the stage */
  await page.locator('.turn').last().locator('.trace-thumb').click();
  await page.waitForSelector('.trace-focus', { timeout: 5000 });
  await page.waitForFunction(() => {
    const image = document.querySelector('.trace-focus-body img') as HTMLImageElement | null;
    return image !== null && image.complete && image.naturalWidth > 0;
  });
  check('trace thumbnail can focus a non-current artifact in the main canvas', await page.locator('.trace-focus').isVisible());
  await page.screenshot({ path: path.join(outDir, '09-trace-focus.png') });
  await page.locator('[data-action=close-focus]').click();
  await page.waitForSelector('.trace-focus', { state: 'detached' });

  /* final layout + console assertions */
  layout = await readLayout();
  check('no outer scrollbars at final state', layout.scrollHeight <= 900 && layout.scrollWidth <= 1440 && layout.bodyScrollHeight <= 900, layout);
  check('center pane stays ≥ 50% wide at final state', layout.center !== null && layout.center.width >= 720 && layout.stageArea !== null && layout.stageArea.height > 600);
  check('top bar height stays 44px at final state', layout.topbar !== null && Math.abs(layout.topbar.height - 44) < 0.5);
  check('right panel internal scroll is the only growth direction', await page.evaluate(() => {
    const scroll = document.querySelector('.chat-scroll') as HTMLElement | null;
    if (!scroll) return false;
    return getComputedStyle(scroll).overflowY === 'auto' || getComputedStyle(scroll).overflowY === 'scroll';
  }));
  check('no uncaught page errors or console errors', pageErrors.length === 0, pageErrors);
  await page.screenshot({ path: path.join(outDir, '08-final.png') });

  fs.writeFileSync(
    path.join(outDir, 'summary.json'),
    JSON.stringify(
      {
        date: new Date().toISOString(),
        mode: 'fixture',
        viewport: VIEWPORT,
        checks,
        pageErrors,
        layout,
      },
      null,
      2,
    ),
  );
  console.log(`\n[ui] PASS — ${checks.length} DOM checks. Screenshots in ${outDir}`);
} catch (error) {
  console.error('[ui] FAILED:', error);
  if (pageErrors.length) console.error('page errors:', pageErrors);
  await page.screenshot({ path: path.join(outDir, 'failure.png') }).catch(() => undefined);
  fs.writeFileSync(
    path.join(outDir, 'summary.json'),
    JSON.stringify({ date: new Date().toISOString(), ok: false, error: String(error), checks, pageErrors }, null, 2),
  );
  process.exitCode = 1;
} finally {
  await browser.close();
  await bundle.app.close();
}
