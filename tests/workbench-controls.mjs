// Optional browser regression. Use Playwright or set PLAYWRIGHT_MODULE to its entry file.
// ST_ENCODING_BROWSER can point to a local Edge/Chromium executable.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright');
const browser = await chromium.launch({ headless: true, executablePath: process.env.ST_ENCODING_BROWSER || undefined });
const origin = 'http://localhost';
const files = new Map([
    ['/', '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/style.css">'
        + '<div id="extensionsMenu"></div><div id="chat"><div class="mes" mesid="1"><div class="mes_block"></div></div></div>'],
    ['/extensions.js', 'export const getContext = () => ({ extensionSettings: {}, chat: [] });'],
]);
for (const path of ['style.css', 'workbench.css', 'feedback-library.js', 'src/workbench-ui.js', 'src/aux-api.js', 'src/rewriter-custom-routing.js',
    'src/diff-engine.js', 'src/ai-analyzer.js', 'src/ui-helpers.js', 'src/updater.js', 'src/critic-engine.js', 'src/rewriter-prompt.js']) {
    files.set('/' + path, await readFile(new URL('../' + path, import.meta.url)));
}

async function check(mobile) {
    const page = await browser.newPage({
        viewport: mobile ? { width: 360, height: 800 } : { width: 1280, height: 840 },
        isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block',
    });
    page.setDefaultTimeout(4000);
    const errors = [];
    const probes = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin === origin && url.pathname === '/api/backends/chat-completions/generate') {
            probes.push(route.request().postDataJSON());
            return route.fulfill({ json: { choices: [{ message: { content: 'OK' } }] } });
        }
        if (url.origin !== origin || !files.has(url.pathname)) return route.abort();
        const contentType = url.pathname === '/' ? 'text/html' : url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript';
        return route.fulfill({ contentType, body: files.get(url.pathname) });
    });
    await page.goto(origin);
    await page.evaluate(async mobile => {
        const { createWorkbenchUI } = await import('/src/workbench-ui.js');
        const cfg = window.cfg = {
            ui: { experienceMode: 'easy', theme: mobile ? 'ink' : 'ivory', autoCheckUpdate: false, showFloatingOrb: false },
            critic: {}, analyzer: {}, feedbackEntries: [], auto: true,
            rewriterApiPresetId: 'a', rewriterApiPresets: [
                { id: 'a', name: 'API', url: '', key: '', model: '' },
                { id: 'b', name: 'Backup', url: '', key: '', model: 'other' },
            ],
        };
        const patch = values => Object.assign(cfg, values);
        let models = [];
        const drafts = ['bar', 'history', 'easy'].map(id => ({ id, index: 1, page: 0, preview: '<img>初稿' }));
        window.restored = [];
        window.ui = createWorkbenchUI({
            getSettings: () => cfg, saveSettings() {}, getView: () => ({ reply: { index: 1 }, idle: true, deletedDraft: drafts[0] }),
            getDeletedDrafts: () => drafts,
            onRestoreDraft: async draft => {
                restored.push(draft.id);
                drafts.splice(drafts.indexOf(draft), 1);
                ui.refresh();
            },
            getRouting: () => ({ models }), onRoute: patch, onPresetRoute: patch,
            getRevisionHistory: () => [
                { floorIndex: 1, swipeId: 2, originalSwipe: null, versionLabel: 'Deleted source' },
                { floorIndex: 1, swipeId: 1, originalSwipe: 0, versionLabel: 'Kept source' },
            ],
            onRefreshModels: async () => { models = [{ id: 'a<&"b' }, { id: 'writer' }]; },
            getPresetRouting: () => ({ currentPreset: 'Main', presets: ['Main', 'Other'], selected: cfg.rewriterPreset }),
        });
        ui.install();
        ui.openWorkbench('models');
        // Simulate a beautifier using only event.target at document capture.
        window.triggers = [];
        document.addEventListener(mobile ? 'touchend' : 'mousedown', event => {
            if (!event.target.matches('select.rw-route-select')) return;
            event.preventDefault();
            triggers.push(event.target.id);
        }, { capture: true, passive: false });
    }, mobile);
    await page.waitForLoadState('networkidle');
    const model = page.locator('#rw_rewriter_model_list');
    const preset = page.locator('#rw_rewriter_preset');
    const input = page.locator('input[name="model"]');
    assert.equal(await input.getAttribute('list'), null);
    await page.locator('#rw_rewriter_refresh_btn').click();
    assert.equal(await model.locator('option').count(), 3);
    assert.equal(await input.inputValue(), '');
    for (const control of [model, preset]) {
        await control.scrollIntoViewIfNeeded();
        const { x, y, width, height } = await control.boundingBox();
        if (mobile) await page.touchscreen.tap(x + width - 22, y + height / 2);
        else await page.mouse.click(x + width - 22, y + height / 2);
    }
    assert.deepEqual(await page.evaluate(() => triggers), ['rw_rewriter_model_list', 'rw_rewriter_preset']);
    await model.selectOption('a<&"b');
    assert.equal(await input.inputValue(), 'a<&"b');
    assert.equal(await page.evaluate(() => cfg.rewriterApiPresets[0].model), 'a<&"b');
    await input.fill('custom');
    const api = page.locator('#rw_rewriter_api_preset');
    await api.selectOption('b'); // Programmatic selection does not blur the input.
    assert.equal(await input.inputValue(), 'other');
    await api.selectOption('a');
    assert.equal(await model.inputValue(), 'custom');
    await page.evaluate(() => {
        cfg.critic.customApi = { url: 'https://fixture.invalid', key: 'test-only' };
        cfg.ui.experienceMode = 'pro';
        ui.sync();
    });
    await page.locator('#rw_rewriter_copy_critic_btn').click();
    await page.locator('#rw_rewriter_api_reasoningEffort').selectOption('high');
    await page.locator('#rw_rewriter_test_btn').click();
    await page.waitForFunction(() => !document.querySelector('#starw-workbench-host').shadowRoot.querySelector('#rw_rewriter_test_btn').disabled);
    assert.equal(probes.length, 1);
    assert.equal(probes[0].custom_url, 'https://fixture.invalid/v1');
    assert.equal(probes[0].model, 'custom');
    assert.equal(probes[0].max_tokens, 1024);
    assert.equal(JSON.parse(probes[0].custom_include_body).reasoning_effort, 'high');
    await page.locator('#rw_rewriter_custom_key_vis').click();
    assert.equal(await page.locator('#rw_rewriter_api_key').getAttribute('type'), 'text');
    await api.selectOption('b');
    assert.equal(await page.locator('#rw_rewriter_api_key').getAttribute('type'), 'password');
    assert.equal(await page.locator('#rw_rewriter_api_key').inputValue(), '');
    assert.equal(await page.locator('#rw_rewriter_api_reasoningEffort').inputValue(), '');
    await api.selectOption('a');
    assert.equal(await page.locator('#rw_rewriter_api_reasoningEffort').inputValue(), 'high');
    await page.evaluate(() => { cfg.ui.experienceMode = 'easy'; ui.sync(); });
    await preset.selectOption('Other');
    assert.equal(await page.evaluate(() => cfg.rewriterPreset), 'Other');
    await preset.selectOption('');
    assert.equal(await page.evaluate(() => cfg.rewriterPreset), '');
    await api.selectOption('');
    await model.selectOption('writer');
    assert.deepEqual(await page.evaluate(() => [cfg.model, cfg.rewriterApiPresets[0].model]), ['writer', 'custom']);

    const bar = page.locator('.auto-rewrite-footer');
    const toggle = async id => page.locator('#' + id + ' + .rw-switch-track').click();
    await page.evaluate(() => ui.openWorkbench('overview'));
    await bar.waitFor({ state: 'attached' });
    const easy = page.locator('#rw_easy_drafts');
    await easy.locator('summary').click();
    await easy.locator('button').last().click();
    assert.equal(await easy.locator('img').count(), 0);
    assert.deepEqual(await page.evaluate(() => restored), ['easy']);
    await toggle('rw_easy_remove_manual_draft');
    await page.locator('#rw_easy_chat_bar_mode').selectOption('hidden');
    await page.locator('[data-exp-mode="pro"]').click();
    await page.evaluate(() => { ui.sync(); ui.refresh(); });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    assert.equal(await bar.count(), 0);
    assert.equal(await page.locator('#rw_remove_auto_draft').isChecked(), false);
    assert.equal(await page.locator('#rw_remove_manual_draft').isChecked(), true);
    assert.equal(await page.locator('#rw_show_message_bar').isChecked(), false);
    await toggle('rw_show_message_bar');
    await bar.waitFor({ state: 'attached' });
    assert.equal(await page.evaluate(() => cfg.auto), true);
    await page.evaluate(() => ui.openWorkbench('history'));
    const history = page.locator('#rw_hist_list');
    const backups = page.locator('#rw_hist_drafts');
    await backups.locator('summary').click();
    await backups.locator('button').last().click();
    assert.deepEqual(await page.evaluate(() => restored), ['easy', 'history']);
    assert.match(await history.innerText(), /原稿已删除/);
    assert.equal(await history.locator('[data-goto-diff]').count(), 1);
    assert.equal(await history.locator('[data-goto-diff]').getAttribute('data-orig'), '0');
    await page.evaluate(() => ui.closeWorkbench());
    await bar.locator('[data-bar-collapse]').click();
    await bar.locator('[data-bar-expand]').waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => cfg.ui.chatBarMode), 'collapsed');
    await bar.locator('[data-bar-expand]').click();
    await bar.locator('[data-restore-draft]').click();
    assert.deepEqual(await page.evaluate(() => restored), ['easy', 'history', 'bar']);
    await bar.locator('[data-restore-draft]').waitFor({ state: 'hidden' });
    await page.evaluate(() => ui.dispose());
    assert.equal(await page.locator('.auto-rewrite-footer, .rw-route-select').count(), 0);
    assert.deepEqual(errors, []);
    await page.close();
    console.log('PASS', mobile ? 'touch' : 'mouse', 'workbench controls');
}

try {
    await check(false);
    await check(true);
} finally {
    await browser.close();
}
