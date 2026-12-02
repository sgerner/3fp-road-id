import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { parseDocument } from 'htmlparser2';
import { chromium } from 'playwright';
import { compile } from 'svelte/compiler';
import { createServer as createViteServer } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const LEARN_EDITOR_SOURCE_PATH = resolve(ROOT_DIR, 'src/lib/components/learn/LearnEditor.svelte');

/**
 * @param {any} node
 * @param {(el: any) => boolean} predicate
 * @param {any[]} [acc]
 */
function findElements(node, predicate, acc = []) {
	if (!node) return acc;
	if (node.type === 'tag' && predicate(node)) {
		acc.push(node);
	}
	if (Array.isArray(node.children)) {
		for (const child of node.children) {
			findElements(child, predicate, acc);
		}
	}
	return acc;
}

/**
 * @param {any} node
 * @returns {string}
 */
function getTextContent(node) {
	if (!node) return '';
	if (node.type === 'text') return node.data || '';
	if (Array.isArray(node.children)) {
		return node.children.map(getTextContent).join('');
	}
	return '';
}

/**
 * @param {any} t
 */
async function launchChromiumOrSkip(t) {
	const launchArgs = [
		'--no-sandbox',
		'--disable-gpu',
		'--disable-setuid-sandbox',
		'--disable-dev-shm-usage',
		'--disable-webgl',
		'--disable-webgl2'
	];
	try {
		return await chromium.launch({
			headless: true,
			args: launchArgs
		});
	} catch {
		const candidates = [
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright rendering test');
			return null;
		}
		return chromium.launch({
			headless: true,
			executablePath,
			args: launchArgs
		});
	}
}

/** @type {any} */
let sharedHarness = null;

before(async () => {
	/** @type {Record<string, string>} */
	const virtualModules = {
		'virtual:LearnEditorHarness.svelte': `
			<script>
				import LearnEditor from '/src/lib/components/learn/LearnEditor.svelte';
				let {
					label = 'Article body',
					ariaLabel = '',
					value = '',
					mode = 'wysiwyg',
					placeholder = 'Write something useful.'
				} = $props();
			</script>
			<form id="editor-test-form">
				<LearnEditor
					{label}
					{ariaLabel}
					{value}
					{mode}
					{placeholder}
					onReady={(api) => {
						if (typeof window !== 'undefined') {
							window.__EDITOR_API = api;
						}
					}}
					onChange={(markdown) => {
						if (typeof window !== 'undefined') {
							window.__CHANGE_LOG = window.__CHANGE_LOG || [];
							window.__CHANGE_LOG.push(markdown);
						}
					}}
				/>
			</form>
		`,
		'virtual:learn-editor-client': `
			import { hydrate, mount } from 'svelte';
			import '/src/app.css';
			import LearnEditorHarness from 'virtual:LearnEditorHarness.svelte';
			window.__CHANGE_LOG = [];
			window.__EDITOR_API = null;
			const target = document.getElementById('app');
			if (window.__SSR_HYDRATE) {
				hydrate(LearnEditorHarness, {
					target,
					props: window.__FIXTURE_PROPS
				});
			} else {
				mount(LearnEditorHarness, {
					target,
					props: window.__FIXTURE_PROPS
				});
			}
			window.__MOUNTED = true;
		`
	};

	/** @type {(req: http.IncomingMessage, res: http.ServerResponse) => void} */
	let handleRequest = (_req, res) => {
		res.statusCode = 503;
		res.end('Starting');
	};
	const server = http.createServer((req, res) => handleRequest(req, res));
	await new Promise((resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = server.address();
	if (!address || typeof address === 'string') {
		throw new Error('Expected TCP server address');
	}

	const tempCacheDir = mkdtempSync(join(tmpdir(), 'vite-learn-editor-test-'));
	const vite = await createViteServer({
		root: ROOT_DIR,
		cacheDir: tempCacheDir,
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		optimizeDeps: {
			entries: ['src/lib/components/learn/LearnEditor.svelte']
		},
		plugins: [
			{
				name: 'learn-editor-test-virtual-entries',
				resolveId(id) {
					if (id in virtualModules) return `\0${id}`;
					return null;
				},
				load(id) {
					if (id.startsWith('\0')) {
						const key = id.slice(1);
						if (key in virtualModules) return virtualModules[key];
					}
					return null;
				}
			},
			svelte({ preprocess: vitePreprocess() }),
			tailwindcss()
		],
		server: { middlewareMode: true, hmr: { server } }
	});

	const fixtures = new Map();
	let nextFixtureId = 1;
	/** @param {Record<string, any>} payload */
	const registerFixture = (payload) => {
		const id = String(nextFixtureId++);
		fixtures.set(id, payload);
		return id;
	};

	handleRequest = async (req, res) => {
		try {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (url.pathname === '/__test/learn-editor') {
				const id = url.searchParams.get('id') || '';
				const ssrHydrate = url.searchParams.get('ssr') === '1';
				const props = fixtures.get(id) || {};
				let ssrBody = '';
				if (ssrHydrate) {
					const { render } = await vite.ssrLoadModule('svelte/server');
					const { default: LearnEditorHarness } = await vite.ssrLoadModule(
						'virtual:LearnEditorHarness.svelte'
					);
					ssrBody = render(LearnEditorHarness, { props }).body;
				}
				const serializedProps = JSON.stringify(props).replace(/</g, '\\u003c');
				const rawHtml = `<!doctype html>
<html lang="en" class="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body style="margin:0;padding:16px">
	<main id="main-content">
		<div id="app">${ssrBody}</div>
	</main>
	<script>
		window.__FIXTURE_PROPS = ${serializedProps};
		window.__SSR_HYDRATE = ${ssrHydrate ? 'true' : 'false'};
	</script>
	<script type="module" src="/@id/__x00__virtual:learn-editor-client"></script>
</body>
</html>`;
				const html = await vite.transformIndexHtml(url.pathname, rawHtml);
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(html);
				return;
			}
			vite.middlewares(req, res);
		} catch (err) {
			res.statusCode = 500;
			res.end(String(err?.stack || err));
		}
	};

	sharedHarness = {
		vite,
		origin: `http://127.0.0.1:${address.port}`,
		registerFixture,
		async close() {
			await vite.close();
			await new Promise((resolveClose) => server.close(resolveClose));
			rmSync(tempCacheDir, { recursive: true, force: true });
		}
	};
});

after(async () => {
	if (sharedHarness) {
		await sharedHarness.close();
		sharedHarness = null;
	}
});

test('LearnEditor preserves square Lane Lines styling and renders accessible pre-hydration fallback markup', async () => {
	const source = readFileSync(LEARN_EDITOR_SOURCE_PATH, 'utf8');

	assert.ok(compile(source, { filename: 'LearnEditor.svelte', generate: 'server' }).js.code.length);
	assert.ok(compile(source, { filename: 'LearnEditor.svelte', generate: 'client' }).js.code.length);

	assert.doesNotMatch(source, /\brounded-/, 'LearnEditor must not use rounded-* classes');
	assert.match(source, /border-surface-500\/30 bg-surface-900 inline-flex border-2 p-1/);
	assert.match(source, /learn-editor border-surface-500\/30 overflow-hidden border-2/);
	assert.match(source, /border-radius:\s*0\s*!important/);

	const { render } = await sharedHarness.vite.ssrLoadModule('svelte/server');
	const { default: LearnEditor } = await sharedHarness.vite.ssrLoadModule(
		'/src/lib/components/learn/LearnEditor.svelte'
	);

	// 1. Visible label mode (LearnAuthoringForm)
	const labeledHtml = render(LearnEditor, {
		props: {
			label: 'Article body',
			name: 'bodyMarkdown',
			modeName: 'editorMode',
			value: '## Pre-ride briefing\n\nBring front and rear lights.',
			mode: 'wysiwyg'
		}
	}).body;

	const labeledDoc = parseDocument(labeledHtml);
	assert.equal(
		findElements(
			labeledDoc,
			(el) => el.name === 'div' && el.attribs?.['aria-label'] === 'Editor format'
		).length,
		0,
		'Interactive format toggle stays hidden before client hydration'
	);

	const fallbackLabels = findElements(labeledDoc, (el) => el.name === 'label');
	assert.equal(fallbackLabels.length, 1);
	assert.equal(getTextContent(fallbackLabels[0]).trim(), 'Article body');

	const editorContainers = findElements(
		labeledDoc,
		(el) => el.name === 'div' && (el.attribs?.class || '').includes('learn-editor ')
	);
	assert.equal(editorContainers.length, 1);
	assert.ok('hidden' in editorContainers[0].attribs, '.learn-editor is hidden before hydration');

	const textareas = findElements(labeledDoc, (el) => el.name === 'textarea');
	assert.equal(textareas.length, 1);
	assert.equal(textareas[0].attribs.name, 'bodyMarkdown');
	assert.equal(textareas[0].attribs.id, fallbackLabels[0].attribs.for);
	assert.equal(textareas[0].attribs['aria-labelledby'], fallbackLabels[0].attribs.id);
	assert.equal('hidden' in textareas[0].attribs, false);
	assert.equal('readonly' in textareas[0].attribs, false);
	assert.equal(
		getTextContent(textareas[0]),
		'## Pre-ride briefing\n\nBring front and rear lights.'
	);

	const hiddenInputs = findElements(
		labeledDoc,
		(el) => el.name === 'input' && el.attribs?.type === 'hidden'
	);
	assert.equal(hiddenInputs.length, 1);
	assert.equal(hiddenInputs[0].attribs.name, 'editorMode');
	assert.equal(hiddenInputs[0].attribs.value, 'wysiwyg');

	// 2. Aria-label-only mode (GroupNewsEditorForm)
	const unlabeledHtml = render(LearnEditor, {
		props: {
			label: '',
			ariaLabel: 'Update body',
			value: 'Saturday rollout starts at 8 AM.'
		}
	}).body;
	const unlabeledDoc = parseDocument(unlabeledHtml);
	assert.equal(findElements(unlabeledDoc, (el) => el.name === 'label').length, 0);
	const unlabeledTextarea = findElements(unlabeledDoc, (el) => el.name === 'textarea')[0];
	assert.equal(unlabeledTextarea.attribs['aria-label'], 'Update body');
	assert.equal(unlabeledTextarea.attribs['aria-labelledby'], undefined);
});

test('Playwright verifies no-JS fallback editing and hydrated LearnEditor toolbar, accessibility, onChange, and insertMedia behavior', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	const SVG_PIXEL =
		'data:image/svg+xml;utf8,' +
		encodeURIComponent(
			'<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#d7f205"/></svg>'
		);

	try {
		// 1. JavaScript-disabled progressive enhancement fallback
		const noJsFixtureId = sharedHarness.registerFixture({
			label: 'Article body',
			value: 'Initial fallback body.'
		});
		const noJsContext = await browser.newContext({ javaScriptEnabled: false });
		const noJsPage = await noJsContext.newPage();
		await noJsPage.goto(`${sharedHarness.origin}/__test/learn-editor?id=${noJsFixtureId}&ssr=1`, {
			waitUntil: 'load'
		});
		const fallbackTextarea = noJsPage.locator('textarea[name="bodyMarkdown"]');
		await assert.doesNotReject(() => fallbackTextarea.waitFor({ state: 'visible' }));
		assert.equal(await fallbackTextarea.inputValue(), 'Initial fallback body.');
		assert.equal(await noJsPage.locator('.learn-editor').isHidden(), true);
		assert.equal(await noJsPage.locator('[aria-label="Editor format"]').count(), 0);
		await fallbackTextarea.fill('Edited without JavaScript.');
		assert.equal(await fallbackTextarea.inputValue(), 'Edited without JavaScript.');
		await noJsContext.close();

		// 2. Hydrated editor with visible label + media insertion + mode switching + onChange
		const hydratedFixtureId = sharedHarness.registerFixture({
			label: 'Article body',
			value: 'Initial ride notes.',
			mode: 'wysiwyg'
		});
		const context = await browser.newContext({ viewport: { width: 1024, height: 768 } });
		await context.route(/^https?:\/\/cdn\.example\.org\//, (route) =>
			route.fulfill({
				status: 200,
				contentType: 'image/svg+xml',
				body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#d7f205"/></svg>'
			})
		);
		await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost|cdn\.example\.org)/, (route) =>
			route.abort()
		);

		const page = await context.newPage();
		/**
		 * @param {import('playwright').Page} targetPage
		 * @param {string} url
		 */
		const gotoHydratedEditor = async (targetPage, url) => {
			/** @type {string[]} */
			const pageErrors = [];
			let sawOutdatedOptimizeDep = false;
			targetPage.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
			targetPage.on('response', (res) => {
				if (res.status() === 504) {
					sawOutdatedOptimizeDep = true;
				}
			});

			for (let attempt = 0; attempt < 4; attempt++) {
				sawOutdatedOptimizeDep = false;
				pageErrors.length = 0;
				try {
					await targetPage.goto(url, { waitUntil: 'load' });
				} catch (navError) {
					const message = String(navError?.message || navError || '');
					if (attempt < 3 && message.includes('ERR_ABORTED')) {
						await sharedHarness.vite.waitForRequestsIdle?.();
						continue;
					}
					throw navError;
				}
				if (sawOutdatedOptimizeDep) {
					await sharedHarness.vite.waitForRequestsIdle?.();
					continue;
				}
				try {
					await targetPage.waitForFunction(
						() => Boolean(/** @type {any} */ (window).__EDITOR_API),
						null,
						{ timeout: 15_000 }
					);
				} catch (waitErr) {
					if (attempt < 3) {
						await sharedHarness.vite.waitForRequestsIdle?.();
						continue;
					}
					throw waitErr;
				}
				assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
				return;
			}
			await targetPage.waitForFunction(
				() => Boolean(/** @type {any} */ (window).__EDITOR_API),
				null,
				{ timeout: 15_000 }
			);
			assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
		};

		await gotoHydratedEditor(
			page,
			`${sharedHarness.origin}/__test/learn-editor?id=${hydratedFixtureId}&ssr=1`
		);

		const hydratedSnapshot = await page.evaluate(() => {
			const group = document.querySelector('[role="group"][aria-label="Editor format"]');
			const buttons = group ? [...group.querySelectorAll('button')] : [];
			const editorWrapper = document.querySelector('.learn-editor');
			const textarea = /** @type {HTMLTextAreaElement | null} */ (
				document.querySelector('textarea[name="bodyMarkdown"]')
			);
			const modeInput = /** @type {HTMLInputElement | null} */ (
				document.querySelector('input[name="editorMode"]')
			);
			const labelEl = document.querySelector('.learn-editor-shell p.label');
			const wwTextbox = document.querySelector('.toastui-editor.ww-mode .ProseMirror');
			const toolbarBtn = document.querySelector('.toastui-editor-toolbar button');

			return {
				hasGroup: Boolean(group),
				groupBorderRadius: group ? getComputedStyle(group).borderRadius : null,
				buttonStates: buttons.map((btn) => ({
					text: (btn.textContent || '').trim(),
					ariaPressed: btn.getAttribute('aria-pressed'),
					borderRadius: getComputedStyle(btn).borderRadius
				})),
				editorHidden: editorWrapper ? /** @type {HTMLElement} */ (editorWrapper).hidden : null,
				editorBorderRadius: editorWrapper ? getComputedStyle(editorWrapper).borderRadius : null,
				toolbarBtnBorderRadius: toolbarBtn ? getComputedStyle(toolbarBtn).borderRadius : null,
				textareaHidden: textarea?.hidden ?? null,
				textareaReadOnly: textarea?.readOnly ?? null,
				textareaValue: textarea?.value ?? null,
				modeValue: modeInput?.value ?? null,
				labelId: labelEl?.id ?? null,
				wwRole: wwTextbox?.getAttribute('role') ?? null,
				wwLabelledBy: wwTextbox?.getAttribute('aria-labelledby') ?? null,
				apiKeys: Object.keys(/** @type {any} */ (window).__EDITOR_API || {}).sort()
			};
		});

		assert.equal(hydratedSnapshot.hasGroup, true);
		assert.equal(hydratedSnapshot.groupBorderRadius, '0px');
		assert.deepEqual(hydratedSnapshot.buttonStates, [
			{ text: 'Rich text', ariaPressed: 'true', borderRadius: '0px' },
			{ text: 'Markdown', ariaPressed: 'false', borderRadius: '0px' }
		]);
		assert.equal(hydratedSnapshot.editorHidden, false);
		assert.equal(hydratedSnapshot.editorBorderRadius, '0px');
		assert.equal(hydratedSnapshot.toolbarBtnBorderRadius, '0px');
		assert.equal(hydratedSnapshot.textareaHidden, true);
		assert.equal(hydratedSnapshot.textareaReadOnly, true);
		assert.equal(hydratedSnapshot.textareaValue?.trim(), 'Initial ride notes.');
		assert.equal(hydratedSnapshot.modeValue, 'wysiwyg');
		assert.ok(hydratedSnapshot.labelId, 'Visible label element has id after hydration');
		assert.equal(hydratedSnapshot.wwRole, 'textbox');
		assert.equal(hydratedSnapshot.wwLabelledBy, hydratedSnapshot.labelId);
		assert.deepEqual(hydratedSnapshot.apiKeys, [
			'focus',
			'getMarkdown',
			'insertMedia',
			'insertSnippet',
			'setMarkdown'
		]);

		// Exercise insertMedia (image, decorative image, document link) and insertSnippet in WYSIWYG mode
		const wysiwygMediaResult = await page.evaluate((svgUrl) => {
			const api = /** @type {any} */ (window).__EDITOR_API;
			const changeLog = /** @type {string[]} */ (/** @type {any} */ (window).__CHANGE_LOG);
			const initialCount = changeLog.length;

			const insertedImage = api.insertMedia({
				isImage: true,
				url: 'https://cdn.example.org/lane.svg',
				altText: 'Protected bike lane diagram'
			});
			const afterImageCount = changeLog.length;

			const insertedDecorative = api.insertMedia({
				isImage: true,
				url: svgUrl,
				altText: 'Ignored decorative caption',
				isDecorative: true
			});
			const afterDecorativeCount = changeLog.length;

			const insertedDoc = api.insertMedia({
				isImage: false,
				url: 'https://cdn.example.org/waiver.pdf',
				fileName: 'Ride Waiver PDF'
			});
			const afterDocCount = changeLog.length;

			const insertedSnippetImage = api.insertSnippet(
				'![Route Overview](https://cdn.example.org/route-map.svg)'
			);
			const afterSnippetCount = changeLog.length;

			const textarea = /** @type {HTMLTextAreaElement} */ (
				document.querySelector('textarea[name="bodyMarkdown"]')
			);
			return {
				insertedImage,
				insertedDecorative,
				insertedDoc,
				insertedSnippetImage,
				countsAdvanced:
					afterImageCount > initialCount &&
					afterDecorativeCount > afterImageCount &&
					afterDocCount > afterDecorativeCount &&
					afterSnippetCount > afterDocCount,
				markdown: api.getMarkdown(),
				textareaValue: textarea.value,
				latestChange: changeLog.at(-1)
			};
		}, SVG_PIXEL);

		assert.equal(wysiwygMediaResult.insertedImage, true);
		assert.equal(wysiwygMediaResult.insertedDecorative, true);
		assert.equal(wysiwygMediaResult.insertedDoc, true);
		assert.equal(wysiwygMediaResult.insertedSnippetImage, true);
		assert.equal(wysiwygMediaResult.countsAdvanced, true);
		assert.equal(wysiwygMediaResult.textareaValue, wysiwygMediaResult.markdown);
		assert.equal(wysiwygMediaResult.latestChange, wysiwygMediaResult.markdown);
		assert.match(
			wysiwygMediaResult.markdown,
			/!\[Protected bike lane diagram\]\(https:\/\/cdn\.example\.org\/lane\.svg\)/
		);
		assert.doesNotMatch(wysiwygMediaResult.markdown, /Ignored decorative caption/);
		assert.match(
			wysiwygMediaResult.markdown,
			/\[Ride Waiver PDF\]\(https:\/\/cdn\.example\.org\/waiver\.pdf\)/
		);
		assert.match(
			wysiwygMediaResult.markdown,
			/!\[Route Overview\]\(https:\/\/cdn\.example\.org\/route-map\.svg\)/
		);

		// Switch to Markdown mode via toolbar button and verify insertMedia + setMarkdown + onChange
		await page
			.locator('[role="group"][aria-label="Editor format"] button', { hasText: 'Markdown' })
			.click();

		const markdownModeResult = await page.evaluate(() => {
			const api = /** @type {any} */ (window).__EDITOR_API;
			const changeLog = /** @type {string[]} */ (/** @type {any} */ (window).__CHANGE_LOG);
			const modeInput = /** @type {HTMLInputElement} */ (
				document.querySelector('input[name="editorMode"]')
			);
			const mdButton = [
				...document.querySelectorAll('[role="group"][aria-label="Editor format"] button')
			].find((btn) => (btn.textContent || '').trim() === 'Markdown');

			const countBeforeInsert = changeLog.length;
			const insertedMarkdownMedia = api.insertMedia({
				isImage: false,
				url: 'https://cdn.example.org/cue-sheet.pdf',
				markdown: '\n\n[Turn-by-Turn Cue Sheet](https://cdn.example.org/cue-sheet.pdf)'
			});
			const markdownAfterInsert = api.getMarkdown();
			const countAfterInsert = changeLog.length;

			const setResult = api.setMarkdown('## Fresh Bulletin\n\nRoll out moved to **7:30 AM**.');
			const textarea = /** @type {HTMLTextAreaElement} */ (
				document.querySelector('textarea[name="bodyMarkdown"]')
			);

			return {
				modeValue: modeInput.value,
				mdAriaPressed: mdButton?.getAttribute('aria-pressed') ?? null,
				insertedMarkdownMedia,
				markdownAfterInsert,
				insertTriggeredOnChange: countAfterInsert > countBeforeInsert,
				setResult,
				finalMarkdown: api.getMarkdown(),
				textareaValue: textarea.value,
				latestChange: changeLog.at(-1)
			};
		});

		assert.equal(markdownModeResult.modeValue, 'markdown');
		assert.equal(markdownModeResult.mdAriaPressed, 'true');
		assert.equal(markdownModeResult.insertedMarkdownMedia, true);
		assert.equal(markdownModeResult.insertTriggeredOnChange, true);
		assert.match(
			markdownModeResult.markdownAfterInsert,
			/\[Turn-by-Turn Cue Sheet\]\(https:\/\/cdn\.example\.org\/cue-sheet\.pdf\)/
		);
		assert.equal(markdownModeResult.setResult, true);
		assert.equal(markdownModeResult.textareaValue, markdownModeResult.finalMarkdown);
		assert.equal(markdownModeResult.latestChange, markdownModeResult.finalMarkdown);
		assert.match(markdownModeResult.finalMarkdown, /Roll out moved to \*\*7:30 AM\*\*\./);

		await page.close();

		// 3. Hydrated GroupNewsEditorForm mode (empty visual label -> aria-label fallback on ProseMirror)
		const newsModeFixtureId = sharedHarness.registerFixture({
			label: '',
			ariaLabel: 'Update body',
			value: 'Evening social ride update.'
		});
		const newsModePage = await context.newPage();
		await gotoHydratedEditor(
			newsModePage,
			`${sharedHarness.origin}/__test/learn-editor?id=${newsModeFixtureId}&ssr=1`
		);

		const newsModeA11y = await newsModePage.evaluate(() => {
			const wwTextbox = document.querySelector('.toastui-editor.ww-mode .ProseMirror');
			return {
				ariaLabel: wwTextbox?.getAttribute('aria-label') ?? null,
				ariaLabelledBy: wwTextbox?.getAttribute('aria-labelledby') ?? null,
				hasVisibleLabelEl: Boolean(document.querySelector('.learn-editor-shell p.label'))
			};
		});
		assert.equal(newsModeA11y.hasVisibleLabelEl, false);
		assert.equal(newsModeA11y.ariaLabel, 'Update body');
		assert.equal(newsModeA11y.ariaLabelledBy, null);

		await newsModePage.close();
		await context.close();
	} finally {
		await browser.close();
	}
});
