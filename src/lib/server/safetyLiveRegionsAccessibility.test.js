import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseDocument } from 'htmlparser2';
import { findAll, textContent } from 'domutils';
import { createRawSnippet } from 'svelte';
import { compile, compileModule, parse } from 'svelte/compiler';
import { render } from 'svelte/server';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {{ url: URL; data: Record<string, any>; state: Record<string, any> }} */
const mockPageState = {
	url: new URL('https://3fp.org/learn'),
	data: {},
	state: {}
};

// Expose mutable page state so the virtual $app/state module can read updates across tests.
/** @type {any} */ (globalThis).__SAFETY_LIVE_REGIONS_MOCK_PAGE = mockPageState;

/** @type {Record<string, string>} */
const virtualModules = {
	'$app/state': `
		export const page = globalThis.__SAFETY_LIVE_REGIONS_MOCK_PAGE;
	`,
	'$app/environment': `
		export const browser = false;
		export const building = false;
		export const dev = false;
		export const version = 'test';
	`,
	'$app/navigation': `
		export async function goto() {}
		export async function invalidateAll() {}
		export function replaceState() {}
		export function pushState() {}
		export function afterNavigate() {}
		export function beforeNavigate() {}
		export function onNavigate() {}
		export async function refreshAll() {}
	`,
	'$app/forms': `
		export function enhance() {
			return { destroy() {} };
		}
	`,
	'$app/env/public': `
		export const env = {
			PUBLIC_SUPABASE_URL: 'https://ci-placeholder.supabase.co',
			PUBLIC_SUPABASE_ANON_KEY: 'ci-placeholder-anon-key',
			PUBLIC_TURNSTILE_SITE_KEY: '',
			PUBLIC_STRIPE_PUBLISHABLE_KEY: '',
			PUBLIC_URL_BASE: 'https://3fp.org'
		};
		export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
		export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder-anon-key';
		export const PUBLIC_TURNSTILE_SITE_KEY = '';
		export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
		export const PUBLIC_URL_BASE = 'https://3fp.org';
	`,
	'$env/dynamic/public': `
		export const env = {
			PUBLIC_SUPABASE_URL: 'https://ci-placeholder.supabase.co',
			PUBLIC_SUPABASE_ANON_KEY: 'ci-placeholder-anon-key',
			PUBLIC_TURNSTILE_SITE_KEY: '',
			PUBLIC_STRIPE_PUBLISHABLE_KEY: '',
			PUBLIC_URL_BASE: 'https://3fp.org'
		};
	`,
	'$env/static/public': `
		export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
		export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder-anon-key';
		export const PUBLIC_TURNSTILE_SITE_KEY = '';
		export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
		export const PUBLIC_URL_BASE = 'https://3fp.org';
	`
};

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (Object.hasOwn(virtualModules, specifier)) {
			return {
				url: `data:text/javascript,${encodeURIComponent(virtualModules[specifier])}`,
				shortCircuit: true
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			const relPath = specifier.slice('#lib/'.length);
			for (const ext of ['.js', '.ts', '.svelte', '/index.js', '/index.ts']) {
				const candidate = path.join(repoRoot, 'src/lib', `${relPath}${ext}`);
				if (fs.existsSync(candidate)) {
					return {
						url: pathToFileURL(candidate).href,
						shortCircuit: true
					};
				}
			}
		}
		if (
			(specifier.startsWith('./') || specifier.startsWith('../')) &&
			context.parentURL?.startsWith('file://')
		) {
			const parentDir = path.dirname(fileURLToPath(context.parentURL));
			if (!fs.existsSync(path.resolve(parentDir, specifier))) {
				for (const ext of ['.js', '.ts', '.svelte', '/index.js', '/index.ts']) {
					const candidate = path.resolve(parentDir, `${specifier}${ext}`);
					if (fs.existsSync(candidate)) {
						return {
							url: pathToFileURL(candidate).href,
							shortCircuit: true
						};
					}
				}
			}
		}
		return nextResolve(specifier, {
			...context,
			conditions: [...new Set([...(context.conditions || []), 'svelte'])]
		});
	},
	load(url, context, nextLoad) {
		if (url.endsWith('.json') && url.startsWith('file://')) {
			const filename = fileURLToPath(url);
			const raw = fs.readFileSync(filename, 'utf8');
			return { format: 'module', shortCircuit: true, source: `export default ${raw};` };
		}
		if (url.endsWith('.svelte.js')) {
			const filename = fileURLToPath(url);
			const source = fs.readFileSync(filename, 'utf8');
			const compiled = compileModule(source, { generate: 'server', filename });
			return { format: 'module', shortCircuit: true, source: compiled.js.code };
		}
		if (url.endsWith('.svelte')) {
			const filename = fileURLToPath(url);
			const source = fs.readFileSync(filename, 'utf8');
			const compiled = compile(source, { generate: 'server', filename });
			if (!filename.includes(`${path.sep}node_modules${path.sep}`)) {
				assert.equal(
					compiled.warnings.length,
					0,
					`unexpected compiler warnings in ${filename}: ${compiled.warnings.map((w) => w.code).join(', ')}`
				);
			}
			return { format: 'module', shortCircuit: true, source: compiled.js.code };
		}
		return nextLoad(url, context);
	}
});

const { default: RoadIdPage } = await import('../../routes/roadid/[code]/+page.svelte');
const { default: LearnLayout } = await import('../../routes/learn/+layout.svelte');
const { default: SafetyReportPage } =
	await import('../../routes/learn/safer-cycling-better-messages/+page.svelte');
const { default: safetyReport } = await import('../content/safetyReport.json', {
	with: { type: 'json' }
});

/**
 * @param {any} el
 * @returns {boolean}
 */
function isLiveRegionElement(el) {
	if (!el || el.type !== 'tag') return false;
	const role = el.attribs?.role;
	const ariaLive = el.attribs?.['aria-live'];
	return role === 'status' || (typeof ariaLive === 'string' && ariaLive !== 'off');
}

/**
 * @param {ReturnType<typeof parseDocument>} doc
 * @param {string} label
 */
function assertNoInteractiveControlsInLiveRegions(doc, label) {
	const liveRegions = findAll((el) => isLiveRegionElement(el), doc.children);
	assert.ok(liveRegions.length > 0, `${label}: expected at least one live region`);
	for (const region of liveRegions) {
		const interactive = findAll(
			(el) => el.type === 'tag' && (el.name === 'button' || el.name === 'a'),
			region.children
		);
		assert.equal(
			interactive.length,
			0,
			`${label}: live region <${region.name}> must not wrap <button> or <a> elements, found ${interactive.map((el) => `<${el.name}>${textContent(el).trim()}</${el.name}>`).join(', ')}`
		);
	}
	return liveRegions;
}

/**
 * @param {any} node
 * @param {string} attrName
 * @returns {string | null}
 */
function getStaticAttrValue(node, attrName) {
	const attr = (node.attributes ?? []).find(
		(/** @type {any} */ item) => item.type === 'Attribute' && item.name === attrName
	);
	if (!attr) return null;
	if (attr.value === true) return '';
	if (Array.isArray(attr.value)) {
		return attr.value
			.map((/** @type {any} */ part) => (part.type === 'Text' ? part.data : ''))
			.join('');
	}
	if (attr.value?.type === 'Text') return attr.value.data;
	return '';
}

/**
 * @param {any} node
 * @returns {boolean}
 */
function isAstLiveRegion(node) {
	if (node?.type !== 'RegularElement') return false;
	const role = getStaticAttrValue(node, 'role');
	const ariaLive = getStaticAttrValue(node, 'aria-live');
	return role === 'status' || (ariaLive !== null && ariaLive !== 'off');
}

/**
 * @param {any} root
 * @param {(node: any, ancestors: any[]) => void} visitor
 * @param {any[]} [ancestors]
 */
function walkSvelteAst(root, visitor, ancestors = []) {
	if (!root || typeof root !== 'object') return;
	visitor(root, ancestors);
	const nextAncestors = [...ancestors, root];
	for (const [key, value] of Object.entries(root)) {
		if (key === 'start' || key === 'end' || key === 'loc') continue;
		if (Array.isArray(value)) {
			for (const item of value) {
				if (item && typeof item === 'object') {
					walkSvelteAst(item, visitor, nextAncestors);
				}
			}
		} else if (value && typeof value === 'object') {
			walkSvelteAst(value, visitor, nextAncestors);
		}
	}
}

test('SSR /roadid/[code] lookup error scopes role="status" aria-live="polite" aria-atomic="true" to message text only', () => {
	const scenarios = [
		{
			label: 'unavailable lookup',
			data: { code: 'AZ-42', lookupStatus: 'unavailable', retryAfterSeconds: null },
			expectedSnippet: 'We could not load the emergency profile for code AZ-42 right now.'
		},
		{
			label: 'rate-limited lookup with retry countdown',
			data: { code: 'AZ-42', lookupStatus: 'rate_limited', retryAfterSeconds: 30 },
			expectedSnippet: 'Try again in about 30 seconds, or open Crash Response steps below.'
		},
		{
			label: 'rate-limited lookup without countdown',
			data: { code: '', lookupStatus: 'rate_limited', retryAfterSeconds: null },
			expectedSnippet: 'Too many lookup requests right now. Try again in a few seconds'
		}
	];

	for (const scenario of scenarios) {
		const html = render(RoadIdPage, { props: { data: scenario.data } }).body;
		const doc = parseDocument(html);

		const liveRegions = assertNoInteractiveControlsInLiveRegions(doc, scenario.label);
		const statusDiv = liveRegions.find(
			(el) =>
				el.name === 'div' &&
				el.attribs?.role === 'status' &&
				el.attribs?.['aria-live'] === 'polite' &&
				el.attribs?.['aria-atomic'] === 'true'
		);
		assert.ok(statusDiv, `${scenario.label}: expected text-only status <div> with aria-atomic`);
		const statusText = textContent(statusDiv).replace(/\s+/g, ' ').trim();
		assert.ok(
			statusText.includes(scenario.expectedSnippet),
			`${scenario.label}: expected status text "${statusText}" to include "${scenario.expectedSnippet}"`
		);

		const outerSection = findAll(
			(el) =>
				el.type === 'tag' &&
				el.name === 'section' &&
				textContent(el).includes('Temporarily Unavailable'),
			doc.children
		)[0];
		assert.ok(outerSection, `${scenario.label}: expected outer lookup error <section>`);
		assert.equal(outerSection.attribs?.role, undefined);
		assert.equal(outerSection.attribs?.['aria-live'], undefined);

		const heading = findAll(
			(el) => el.type === 'tag' && el.name === 'h2',
			outerSection.children
		)[0];
		assert.ok(heading);
		assert.equal(textContent(heading).trim(), 'Temporarily Unavailable');

		const buttonLabels = findAll(
			(el) => el.type === 'tag' && el.name === 'button',
			outerSection.children
		).map((btn) => textContent(btn).replace(/\s+/g, ' ').trim());
		assert.deepEqual(buttonLabels, ['Retry Lookup', 'Open Crash Response']);

		const links = findAll((el) => el.type === 'tag' && el.name === 'a', outerSection.children);
		assert.equal(links.length, 1);
		assert.equal(links[0].attribs?.href, '/roadid');
		assert.equal(textContent(links[0]).trim(), 'About Ride Tag');
	}
});

test('SSR /learn layout revision banner scopes role="status" aria-live="polite" to revision text and keeps return link outside', () => {
	mockPageState.url = new URL('https://3fp.org/learn/safe-passing-guide');
	mockPageState.data = {
		article: { slug: 'safe-passing-guide', title: 'Safe Passing Guide' },
		viewingRevision: { revisionNumber: 4, createdAt: '2026-06-15T12:00:00Z' }
	};

	const children = createRawSnippet(() => ({
		render: () => '<article>Guide content</article>'
	}));

	const html = render(LearnLayout, {
		props: { data: { user: null }, children }
	}).body;
	const doc = parseDocument(html);

	const liveRegions = assertNoInteractiveControlsInLiveRegions(doc, 'Learn revision banner');
	const revisionSpan = liveRegions.find(
		(el) =>
			el.name === 'span' &&
			el.attribs?.role === 'status' &&
			el.attribs?.['aria-live'] === 'polite' &&
			textContent(el).includes('Viewing revision 4')
	);
	assert.ok(
		revisionSpan,
		'expected text-only revision <span> with role="status" aria-live="polite"'
	);

	const bannerDiv = /** @type {any} */ (revisionSpan.parent);
	assert.ok(bannerDiv && bannerDiv.type === 'tag' && bannerDiv.name === 'div');
	assert.equal(bannerDiv.attribs?.role, undefined, 'outer banner <div> must not set role="status"');
	assert.equal(
		bannerDiv.attribs?.['aria-live'],
		undefined,
		'outer banner <div> must not set aria-live'
	);

	const returnLinks = findAll(
		(el) =>
			el.type === 'tag' && el.name === 'a' && el.attribs?.href === '/learn/safe-passing-guide',
		bannerDiv.children
	);
	assert.equal(returnLinks.length, 1, 'expected Return to current version link inside banner');
	assert.equal(
		textContent(returnLinks[0]).replace(/\s+/g, ' ').trim(),
		'Return to current version'
	);
});

test('SSR /learn/safer-cycling-better-messages mounts persistent visually hidden status region and keeps search controls outside live regions', () => {
	mockPageState.url = new URL('https://3fp.org/learn/safer-cycling-better-messages');
	mockPageState.data = {};

	const html = render(SafetyReportPage, {
		props: { data: { report: safetyReport } }
	}).body;
	const doc = parseDocument(html);

	const liveRegions = assertNoInteractiveControlsInLiveRegions(doc, 'Safety Report page');
	const persistentStatus = liveRegions.find(
		(el) =>
			el.name === 'p' &&
			(el.attribs?.class ?? '').split(/\s+/).includes('sr-only') &&
			el.attribs?.role === 'status' &&
			el.attribs?.['aria-live'] === 'polite' &&
			el.attribs?.['aria-atomic'] === 'true'
	);
	assert.ok(
		persistentStatus,
		'expected persistent sr-only <p role="status" aria-live="polite" aria-atomic="true">'
	);
	assert.equal(
		textContent(persistentStatus).trim(),
		'',
		'expected search status live region to start empty when search is closed'
	);
});

test('Svelte template AST across all three safety views keeps every button and link outside live regions and isolates Safety Report search results', () => {
	const files = [
		'src/routes/roadid/[code]/+page.svelte',
		'src/routes/learn/+layout.svelte',
		'src/routes/learn/safer-cycling-better-messages/+page.svelte'
	];

	for (const relPath of files) {
		const source = fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
		const ast = parse(source, { modern: true });
		walkSvelteAst(ast.fragment, (node, ancestors) => {
			if (node.type === 'RegularElement' && (node.name === 'button' || node.name === 'a')) {
				const liveAncestor = ancestors.find((ancestor) => isAstLiveRegion(ancestor));
				assert.equal(
					liveAncestor,
					undefined,
					`${relPath}: <${node.name}> must not be nested inside a live region`
				);
			}
		});
	}

	const reportSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/learn/safer-cycling-better-messages/+page.svelte'),
		'utf8'
	);
	const reportAst = parse(reportSource, { modern: true });

	/** @type {any} */
	let searchResultsEl = null;
	/** @type {any} */
	let searchResultsBarParagraph = null;
	/** @type {any} */
	let persistentLiveEl = null;
	let persistentLiveInsideIfBlock = false;

	walkSvelteAst(reportAst.fragment, (node, ancestors) => {
		if (node.type !== 'RegularElement') return;
		const cls = getStaticAttrValue(node, 'class') ?? '';
		const classNames = cls.split(/\s+/).filter(Boolean);
		if (classNames.includes('search-results')) {
			searchResultsEl = node;
		}
		if (
			node.name === 'p' &&
			ancestors.some(
				(ancestor) =>
					ancestor.type === 'RegularElement' &&
					(getStaticAttrValue(ancestor, 'class') ?? '').split(/\s+/).includes('search-results-bar')
			)
		) {
			searchResultsBarParagraph = node;
		}
		if (
			node.name === 'p' &&
			classNames.includes('sr-only') &&
			getStaticAttrValue(node, 'role') === 'status' &&
			getStaticAttrValue(node, 'aria-live') === 'polite' &&
			getStaticAttrValue(node, 'aria-atomic') === 'true'
		) {
			persistentLiveEl = node;
			persistentLiveInsideIfBlock = ancestors.some((ancestor) => ancestor.type === 'IfBlock');
		}
	});

	assert.ok(searchResultsEl, 'expected .search-results container in Safety Report template');
	assert.equal(
		getStaticAttrValue(searchResultsEl, 'aria-live'),
		null,
		'.search-results must not declare aria-live'
	);
	assert.equal(
		getStaticAttrValue(searchResultsEl, 'role'),
		null,
		'.search-results must not declare role="status"'
	);
	assert.ok(
		persistentLiveEl,
		'expected persistent sr-only status element in Safety Report template'
	);
	assert.equal(
		persistentLiveInsideIfBlock,
		false,
		'persistent search status live region must remain mounted outside conditional {#if} blocks'
	);

	/**
	 * @param {any} el
	 * @returns {string | null}
	 */
	const firstExpressionIdentifier = (el) => {
		const tag = (el?.fragment?.nodes ?? []).find(
			(/** @type {any} */ n) => n.type === 'ExpressionTag'
		);
		return tag?.expression?.type === 'Identifier' ? tag.expression.name : null;
	};
	assert.equal(
		firstExpressionIdentifier(persistentLiveEl),
		'searchStatusMessage',
		'persistent search status live region should render searchStatusMessage'
	);
	assert.equal(
		firstExpressionIdentifier(searchResultsBarParagraph),
		'searchStatusMessage',
		'.search-results-bar <p> should render the same searchStatusMessage'
	);
});
