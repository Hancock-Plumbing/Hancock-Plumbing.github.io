import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join, resolve, sep } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium, expect } from '@playwright/test';

const require = createRequire(import.meta.url);
const site = resolve('_site');
const mime = { '.html': 'text/html', '.css': 'text/css', '.xml': 'application/xml',
  '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2' };
const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const file = resolve(site, '.' + pathname, ...(pathname.endsWith('/') ? ['index.html'] : []));
  if (!file.startsWith(site + sep)) { res.writeHead(403).end(); return; }
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': mime[extname(file)] || 'application/octet-stream' }).end(data);
  } catch {
    res.writeHead(404).end();
  }
});
let browser, origin;
before(async () => {
  await new Promise((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done));
  origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || undefined });
});
after(async () => {
  await browser?.close();
  server.close();
});

async function visit(path, width = 1440) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  assert.equal((await page.goto(origin + path)).status(), 200, path);
  await page.evaluate(() => document.fonts.ready.then(() => true));
  return page;
}
async function axe(page, name) {
  await page.addScriptTag({ path: process.env.AXE_CORE_PATH || require.resolve('axe-core/axe.min.js') });
  const violations = await page.evaluate(async () => (await window.axe.run({
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] }
  })).violations.map(v => ({ id: v.id, nodes: v.nodes.map(n => [n.target, n.failureSummary]) })));
  assert.deepEqual(violations, [], name);
}
const luma = (rgb) => rgb.map(x => x / 255).map(x => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4)
  .reduce((sum, x, i) => sum + x * [.2126, .7152, .0722][i], 0);
const ratio = (a, b) => (Math.max(luma(a), luma(b)) + .05) / (Math.min(luma(a), luma(b)) + .05);
const rgb = (str) => str.match(/[\d.]+/g).slice(0, 3).map(Number);

test('all sitemap pages clear axe at desktop and 320px, with visible policy and compliant audited colors', { timeout: 120000 }, async () => {
  const xml = await readFile(join(site, 'sitemap.xml'), 'utf8');
  const paths = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => new URL(m[1]).pathname);
  assert.equal(paths.length, 12);
  const failures = [];
  for (const width of [1440, 320]) {
    for (const path of paths) {
      const page = await visit(path, width);
      try {
        await axe(page, width + ' ' + path);
        const footer = page.locator('footer');
        await expect(footer.getByRole('link', { name: 'Privacy & Cookies Policy' })).toBeVisible();
        await expect(footer.getByText(/Florida plumbing license: CFC 1430630/)).toBeVisible();
        const measures = await page.evaluate(() => {
          const val = (selector, attr) => {
            const el = document.querySelector(selector);
            return el ? getComputedStyle(el)[attr] : null;
          };
          return {
            header: val('.topbar__header a.btn', 'color'),
            topbar: val('.topbar__header .header_fixed-background', 'backgroundColor'),
            heading: val('.contact__heading .text-brand', 'color'),
            contact: val('.contact__inner', 'backgroundColor'),
            rating: val('.testimonial-card__rating', 'color'),
            ratingBg: val('.testimonials', 'backgroundColor'),
            border: val('#contact-email', 'borderTopColor'),
            field: val('#contact-email', 'backgroundColor'),
            heroOpacity: val('.hero .section__bg--dim', 'opacity'),
            heroBackdrop: val('.hero', 'backgroundColor'),
            heroText: val('.hero__title', 'color'),
            bodyLinks: [...document.querySelectorAll('main p a:not(.btn),main li a:not(.btn)')]
              .map(el => getComputedStyle(el).textDecorationLine),
            overflow: document.documentElement.scrollWidth - window.innerWidth
          };
        });
        if (width === 1440) assert.ok(ratio(rgb(measures.header), rgb(measures.topbar)) >= 4.5);
        if (measures.heading) assert.ok(ratio(rgb(measures.heading), rgb(measures.contact)) >= 3);
        if (measures.rating) assert.ok(ratio(rgb(measures.rating), rgb(measures.ratingBg)) >= 4.5);
        if (measures.border) assert.ok(ratio(rgb(measures.border), rgb(measures.field)) >= 3);
        if (measures.heroOpacity) {
          assert.deepEqual(rgb(measures.heroBackdrop), [0, 0, 0]);
          // Even an all-white image pixel is no lighter than this at the rendered opacity.
          assert.ok(ratio(rgb(measures.heroText), [1, 1, 1].map(() => +measures.heroOpacity * 255)) >= 4.5);
        }
        assert.ok(measures.bodyLinks.every(line => line.includes('underline')));
        assert.ok(measures.overflow <= 1, 'horizontal overflow: ' + measures.overflow);
      } catch (error) {
        failures.push({ width, path, error: String(error) });
      } finally {
        await page.close();
      }
    }
  }
  assert.deepEqual(failures, []);
});

test('mobile dialog has Emergency, traps Tab both ways, hides background, restores focus and handles desktop resize', async () => {
  const page = await visit('/contact/', 320);
  const burger = page.getByRole('button', { name: 'Open menu' });
  await burger.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Site menu' });
  const close = dialog.getByRole('button', { name: 'Close menu' });
  await expect(close).toBeFocused();
  await expect(dialog.getByRole('link', { name: 'Emergency' })).toHaveAttribute('href', '/emergency-plumbing/');
  assert.equal(await page.locator('main').evaluate(el => el.inert), true);
  const cdp = await page.context().newCDPSession(page);
  const tree = await cdp.send('Accessibility.getFullAXTree');
  assert.ok(tree.nodes.some(node => !node.ignored && node.role?.value === 'dialog'));
  assert.ok(!tree.nodes.some(node => !node.ignored && node.role?.value === 'main'));
  await page.keyboard.press('Shift+Tab');
  await expect(dialog.getByRole('link', { name: 'Facebook' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  const current = dialog.getByRole('link', { name: 'Contact', exact: true });
  await expect(current).toHaveAttribute('aria-current', 'page');
  const selected = await current.evaluate(el => {
    const style = getComputedStyle(el);
    return { color: style.color, fill: style.backgroundColor,
      backdrop: getComputedStyle(el.closest('dialog')).backgroundColor };
  });
  const fill = selected.fill === 'rgba(0, 0, 0, 0)' ? selected.backdrop : selected.fill;
  assert.ok(ratio(rgb(selected.color), rgb(fill)) >= 4.5, 'current mobile link contrast');
  await axe(page, 'mobile menu open');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(burger).toBeFocused();
  await expect(burger).toHaveAttribute('aria-expanded', 'false');
  await burger.click();
  await close.click();
  await expect(burger).toBeFocused();
  await burger.click();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.nav__link').first()).toBeFocused();
  await page.close();
});

test('mobile menu enters from the right unless reduced motion is requested', async () => {
  for (const reducedMotion of ['no-preference', 'reduce']) {
    const page = await visit('/contact/', 390);
    await page.emulateMedia({ reducedMotion });
    try {
      const frames = await page.evaluate(() => {
        document.getElementById('burger__box').click();
        const dialog = document.getElementById('mobile-nav');
        return dialog.getAnimations().flatMap(animation => animation.effect.getKeyframes())
          .map(frame => frame.transform);
      });
      if (reducedMotion === 'reduce') {
        assert.deepEqual(frames, []);
      } else {
        assert.equal(frames.length, 2);
        assert.match(frames[0], /^translateX?\(100%(?:, ?0px)?\)$/);
        assert.match(frames[1], /^translateX?\(0(?:px)?(?:, ?0px)?\)$/);
      }
      await expect(page.getByRole('button', { name: 'Close menu' })).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('button', { name: 'Open menu' })).toBeFocused();
    } finally {
      await page.close();
    }
  }
});

test('Escape dismisses desktop Services under pointer and from submenu focus', async () => {
  const page = await visit('/contact/');
  const parent = page.locator('.nav__item_has-child').first();
  const entry = parent.locator('.nav__link');
  const first = parent.locator('.sub-menu__link').first();
  await entry.hover();
  await expect(first).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(first).not.toBeVisible();
  await page.getByRole('heading', { level: 1 }).hover();
  await entry.hover();
  await expect(first).toBeVisible();
  await page.getByRole('heading', { level: 1 }).hover();
  await entry.focus();
  await page.keyboard.press('Tab');
  await expect(first).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(entry).toBeFocused();
  await expect(first).not.toBeVisible();
  await page.close();
});

test('contact form retains visible labels, validates required fields, and announces mock error, network error and success', async () => {
  const page = await visit('/contact/', 320);
  const form = page.locator('form.form');
  let result = 'error', requests = 0;
  await page.route('https://api.web3forms.com/submit', route => {
    assert.equal(route.request().method(), 'POST');
    requests++;
    if (result === 'network') return route.abort();
    return route.fulfill({ status: result === 'success' ? 200 : 400,
      json: { success: result === 'success' } });
  });
  const button = form.getByRole('button', { name: 'Send message' });
  await button.click();
  assert.equal(requests, 0);
  await expect(form.getByLabel('Name', { exact: true })).toBeFocused();
  for (const [label, value] of [['Name', 'Test Person'], ['Email', 'example@example.test'], ['Your message', 'Mock only']]) {
    await form.getByLabel(label, { exact: true }).fill(value);
    const id = await form.getByLabel(label, { exact: true }).getAttribute('id');
    await expect(form.locator('label[for="' + id + '"]')).toBeVisible();
  }
  await expect(form.getByLabel('Phone (optional)', { exact: true })).not.toHaveAttribute('required', '');
  await expect(form.getByRole('link', { name: 'Privacy & Cookies Policy' })).toBeVisible();
  await button.click();
  await expect(form.getByRole('status')).toContainText('could not be sent');
  await expect(form.getByLabel('Your message')).toHaveValue('Mock only');
  result = 'network';
  await button.click();
  await expect(form.getByRole('status')).toContainText('Network error');
  result = 'success';
  await button.click();
  await expect(form.getByRole('status')).toContainText('your message has been sent');
  await expect(form.getByLabel('Your message')).toHaveValue('');
  assert.equal(requests, 3);
  await page.close();
});

test('primary flows reflow under WCAG text-spacing overrides at 320px', { timeout: 45000 }, async () => {
  const failures = [];
  for (const path of ['/', '/services/', '/emergency-plumbing/', '/contact/', '/privacy-and-cookies-policy/']) {
    const page = await visit(path, 320);
    try {
      await page.addStyleTag({ content: '* {line-height:1.5 !important; letter-spacing:.12em !important; word-spacing:.16em !important;} p {margin-bottom:2em !important;}' });
      const result = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth, hasMain: !!document.querySelector('main h1') }));
      const discountDoesNotClip = await page.locator('.sloganCollapsed__wrapper .slogan__container span').evaluate(el =>
        el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1);
      if (!discountDoesNotClip) failures.push({ path, issue: 'mobile discount banner clips' });
      if (result.scrollWidth > result.width + 1 || !result.hasMain) failures.push({ path, ...result });
    } finally {
      await page.close();
    }
  }
  assert.deepEqual(failures, []);
});


test('slow form submission announces progress, retains focus, and prevents duplicate sending', async () => {
  const page = await visit('/contact/', 320);
  const form = page.locator('form.form');
  const button = form.getByRole('button', { name: 'Send message' });
  const status = form.getByRole('status');
  let release;
  let requests = 0;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route('https://api.web3forms.com/submit', async route => {
    assert.equal(route.request().method(), 'POST');
    requests++;
    await pending;
    await route.fulfill({ status: 400, json: { success: false } });
  });
  try {
    for (const [label, value] of [['Name', 'Test Person'], ['Email', 'example@example.test'], ['Your message', 'Mock only']]) {
      await form.getByLabel(label, { exact: true }).fill(value);
    }
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(status).toHaveText('Sending your message…');
    await expect(button).toHaveAttribute('aria-disabled', 'true');
    await expect(button).toBeFocused();
    await page.keyboard.press('Enter');
    release();
    await expect(status).toContainText('could not be sent');
    await expect(button).not.toHaveAttribute('aria-disabled', 'true');
    await expect(button).toBeFocused();
    await expect(form.getByLabel('Your message')).toHaveValue('Mock only');
    assert.equal(requests, 1);
  } finally {
    release();
    await page.close();
  }
});
