import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { parseDocument } from 'htmlparser2';
import { createServer } from 'vite';
import { isSafeInternalPath } from '../security/navigation.js';

const PROJECT_ROOT = resolve(import.meta.dirname, '../../..');
const VITE_CACHE_DIR = resolve(PROJECT_ROOT, 'node_modules/.vite-learn-empty-states-test');

/**
 * @param {string} url
 */
function setTestUrl(url) {
	globalThis.__LEARN_EMPTY_STATES_TEST_URL = url;
}

/**
 * @param {any} node
 * @param {(el: any) => boolean} predicate
 * @param {any[]} [acc]
 * @returns {any[]}
 */
function findElements(node, predicate, acc = []) {
	if (!node) return acc;
	if ((node.type === 'tag' || node.type === 'script') && predicate(node)) {
		acc.push(node);
	}
	for (const child of node.children || []) {
		findElements(child, predicate, acc);
	}
	return acc;
}

/**
 * @param {any} node
 * @returns {string}
 */
function getElementText(node) {
	if (!node) return '';
	if (node.type === 'text') return node.data || '';
	if (node.type === 'root' || node.type === 'tag' || node.type === 'script') {
		if (node.attribs?.['aria-hidden'] === 'true') return '';
		return (node.children || []).map(getElementText).join('');
	}
	return '';
}

/**
 * @param {any} node
 * @returns {string}
 */
function normalizedText(node) {
	return getElementText(node).replace(/\s+/g, ' ').trim();
}

/**
 * @param {Record<string, any>} [overrides]
 */
function buildCategoryData(overrides = {}) {
	return {
		currentUser: null,
		canEdit: false,
		category: {
			slug: 'policies',
			name: 'Policies',
			description: 'Cycling safety policies and advocacy resources.'
		},
		subcategories: [],
		articles: [
			{
				id: 'policy-1',
				slug: 'complete-streets-guide',
				title: 'Complete Streets Policy Guide',
				summary: 'How to adopt a local Complete Streets ordinance.',
				category_slug: 'policies',
				category_name: 'Policies',
				subcategory_slug: null
			},
			{
				id: 'policy-2',
				slug: 'vision-zero-basics',
				title: 'Vision Zero Basics',
				summary: 'Building a safe systems action plan.',
				category_slug: 'policies',
				category_name: 'Policies',
				subcategory_slug: null
			}
		],
		initialQuery: '',
		initialSubcategory: 'all',
		initialSearchResults: null,
		...overrides
	};
}

/**
 * @param {Record<string, any>} [overrides]
 */
function buildArticleData(overrides = {}) {
	return {
		currentUser: null,
		canEdit: false,
		isProtectedCatalogArticle: false,
		viewingRevision: null,
		relatedArticles: [],
		article: {
			id: 'article-ride-leadership',
			slug: 'ride-leadership',
			title: 'Ride Leadership',
			summary: 'Practical guidance for leading safe, welcoming group rides.',
			category_slug: 'group-rides',
			category_name: 'Group Rides',
			cover_image_url: null,
			coverImageAlt: '',
			last_revision_number: 2,
			updated_at: '2026-03-15T12:00:00Z',
			estimatedReadMinutes: 5,
			authorProfile: { full_name: '3FP Editorial' },
			keyTakeaways: [],
			headings: [],
			bodyHtml: '<p>Group ride leadership essentials.</p>',
			revisions: [],
			comments: [],
			assets: []
		},
		...overrides
	};
}

/** @type {import('vite').ViteDevServer | null} */
let viteServer = null;
/** @type {any} */
let render = null;

/**
 * @param {string} moduleId
 */
function ssrLoad(moduleId) {
	assert.ok(viteServer, 'expected Vite SSR server to be initialized');
	return viteServer.ssrLoadModule(moduleId);
}

before(async () => {
	process.env.PUBLIC_SUPABASE_URL =
		process.env.PUBLIC_SUPABASE_URL || 'https://ci-placeholder.supabase.co';
	process.env.PUBLIC_SUPABASE_ANON_KEY = process.env.PUBLIC_SUPABASE_ANON_KEY || 'ci-placeholder';

	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__LEARN_EMPTY_STATES_TEST_URL ?? 'https://3fp.org/learn');
				},
				state: {},
				params: {}
			};
		`,
		'$app/navigation': `
			export const goto = async () => {};
			export const refreshAll = async () => {};
			export const afterNavigate = () => {};
			export const beforeNavigate = () => {};
			export const replaceState = () => {};
		`,
		'$app/env': `
			export const browser = false;
			export const dev = false;
			export const building = false;
			export const version = 'test';
		`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
			export const env = {
				PUBLIC_SUPABASE_URL: 'https://ci-placeholder.supabase.co',
				PUBLIC_SUPABASE_ANON_KEY: 'ci-placeholder',
				PUBLIC_URL_BASE: 'https://3fp.org'
			};
		`,
		'$env/static/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$env/dynamic/public': `
			export const env = {
				PUBLIC_SUPABASE_URL: 'https://ci-placeholder.supabase.co',
				PUBLIC_SUPABASE_ANON_KEY: 'ci-placeholder',
				PUBLIC_URL_BASE: 'https://3fp.org'
			};
		`,
		'$app/forms': `
			export const enhance = () => ({ destroy() {} });
		`
	};

	viteServer = await createServer({
		root: PROJECT_ROOT,
		cacheDir: VITE_CACHE_DIR,
		configFile: false,
		logLevel: 'error',
		appType: 'custom',
		resolve: {
			alias: {
				'#lib': resolve(PROJECT_ROOT, 'src/lib')
			}
		},
		optimizeDeps: {
			noDiscovery: true
		},
		plugins: [
			{
				name: 'learn-empty-states-ssr-stubs',
				enforce: 'pre',
				resolveId(id) {
					if (id in virtualModules) return `\0virtual:${id}`;
					return null;
				},
				load(id) {
					if (id.startsWith('\0virtual:')) {
						const key = id.slice('\0virtual:'.length);
						return virtualModules[key] ?? null;
					}
					return null;
				}
			},
			svelte({
				configFile: false,
				preprocess: vitePreprocess(),
				compilerOptions: {
					css: 'injected'
				}
			})
		],
		server: {
			middlewareMode: true,
			hmr: false,
			ws: false,
			watch: null
		}
	});

	({ render } = await ssrLoad('svelte/server'));
});

after(async () => {
	delete globalThis.__LEARN_EMPTY_STATES_TEST_URL;
	if (viteServer) {
		await viteServer.close();
		viteServer = null;
	}
});

describe('Learn category empty states and article Discussion sign-in', () => {
	test('zero-match category search shows accurate copy, encoded full-library link, and Clear search', async () => {
		const CategoryPage = (await ssrLoad('/src/routes/learn/category/[slug]/+page.svelte')).default;

		const query = 'safe passing & 3ft?';
		const encodedQuery = encodeURIComponent(query);
		setTestUrl(`https://3fp.org/learn/category/policies?q=${encodedQuery}`);

		const html = render(CategoryPage, {
			props: {
				data: buildCategoryData({
					initialQuery: query,
					initialSearchResults: []
				})
			}
		}).body;
		const doc = parseDocument(html);
		const pageText = normalizedText(doc);

		assert.match(pageText, /No matches in Policies for “safe passing & 3ft\?”/i);
		assert.match(
			pageText,
			/No guides in Policies match “safe passing & 3ft\?”\. Clear your search to browse all 2 Policies guides, or search all Learn guides\./i
		);
		assert.doesNotMatch(pageText, /Create article/i);
		assert.doesNotMatch(pageText, /navigation bar above/i);

		const links = findElements(doc, (el) => el.name === 'a');
		const searchAllLink = links.find((a) => /Search all Learn guides/i.test(normalizedText(a)));
		assert.ok(searchAllLink, 'renders "Search all Learn guides" link');
		assert.equal(searchAllLink.attribs?.href, `/learn?q=${encodedQuery}`);
		assert.equal(isSafeInternalPath(searchAllLink.attribs?.href), true);

		const buttons = findElements(doc, (el) => el.name === 'button');
		const clearSearchButton = buttons.find((btn) => /^Clear search$/i.test(normalizedText(btn)));
		assert.ok(clearSearchButton, 'renders "Clear search" button');
	});

	test('signed-out truly empty category hides Create article nav instructions and offers sign-in + browse links', async () => {
		const CategoryPage = (await ssrLoad('/src/routes/learn/category/[slug]/+page.svelte')).default;
		setTestUrl('https://3fp.org/learn/category/policies');

		const html = render(CategoryPage, {
			props: {
				data: buildCategoryData({
					canEdit: false,
					currentUser: null,
					articles: []
				})
			}
		}).body;
		const doc = parseDocument(html);

		assert.match(html, /No guides have been published in Policies yet\./i);
		assert.doesNotMatch(html, /Create article/i);
		assert.doesNotMatch(html, /navigation bar above/i);

		const links = findElements(doc, (el) => el.name === 'a');
		const browseAllLink = links.find((a) => /^Browse all Learn guides$/i.test(normalizedText(a)));
		assert.ok(browseAllLink, 'renders "Browse all Learn guides" link');
		assert.equal(browseAllLink.attribs?.href, '/learn');

		const buttons = findElements(doc, (el) => el.name === 'button');
		const signInButton = buttons.find((btn) =>
			/^Sign in to create a guide$/i.test(normalizedText(btn))
		);
		assert.ok(signInButton, 'renders "Sign in to create a guide" button');

		const categorySource = readFileSync(
			resolve(PROJECT_ROOT, 'src/routes/learn/category/[slug]/+page.svelte'),
			'utf8'
		);
		assert.match(categorySource, /function openCreateGuideSignIn\(event\)/);
		assert.match(categorySource, /event\.stopPropagation\(\)/);
		assert.match(categorySource, /new CustomEvent\('open-login'/);
		assert.equal(isSafeInternalPath('/learn/new?category=policies'), true);
	});

	test('signed-in truly empty category renders Create article link and Browse all Learn guides link', async () => {
		const CategoryPage = (await ssrLoad('/src/routes/learn/category/[slug]/+page.svelte')).default;
		setTestUrl('https://3fp.org/learn/category/policies');

		const html = render(CategoryPage, {
			props: {
				data: buildCategoryData({
					canEdit: true,
					currentUser: { id: 'editor-1' },
					articles: []
				})
			}
		}).body;
		const doc = parseDocument(html);

		assert.match(html, /No guides have been published in Policies yet\./i);
		assert.doesNotMatch(html, /navigation bar above/i);

		const links = findElements(doc, (el) => el.name === 'a');
		const createLink = links.find((a) => /^Create article$/i.test(normalizedText(a)));
		assert.ok(createLink, 'renders "Create article" link for signed-in editors');
		assert.equal(createLink.attribs?.href, '/learn/new?category=policies');

		const browseAllLink = links.find((a) => /^Browse all Learn guides$/i.test(normalizedText(a)));
		assert.ok(browseAllLink, 'renders "Browse all Learn guides" link for signed-in editors');
		assert.equal(browseAllLink.attribs?.href, '/learn');

		const buttons = findElements(doc, (el) => el.name === 'button');
		assert.equal(
			buttons.some((btn) => /Sign in to create a guide/i.test(normalizedText(btn))),
			false
		);
	});

	test('signed-out Discussion panel renders id="discussion", notice, and inline Sign in button', async () => {
		const ArticlePage = (await ssrLoad('/src/routes/learn/[slug]/+page.svelte')).default;
		setTestUrl('https://3fp.org/learn/ride-leadership');

		const html = render(ArticlePage, {
			props: {
				data: buildArticleData({
					currentUser: null,
					isProtectedCatalogArticle: false
				})
			}
		}).body;
		const doc = parseDocument(html);

		const discussionDetails = findElements(
			doc,
			(el) => el.name === 'details' && el.attribs?.id === 'discussion'
		)[0];
		assert.ok(discussionDetails, 'renders <details id="discussion">');

		const discussionText = normalizedText(discussionDetails);
		assert.match(
			discussionText,
			/Sign in with a registered account to comment or edit the article\./i
		);

		const signInButton = findElements(discussionDetails, (el) => el.name === 'button').find((btn) =>
			/^Sign in$/i.test(normalizedText(btn))
		);
		assert.ok(signInButton, 'renders inline "Sign in" button inside Discussion');

		const articleSource = readFileSync(
			resolve(PROJECT_ROOT, 'src/routes/learn/[slug]/+page.svelte'),
			'utf8'
		);
		assert.match(articleSource, /function openDiscussionSignIn\(event\)/);
		assert.match(articleSource, /event\.stopPropagation\(\)/);
		assert.match(articleSource, /new CustomEvent\('open-login'/);
		assert.match(articleSource, /returnTo:\s*`\/learn\/\$\{data\.article\.slug\}#discussion`/);
		assert.equal(isSafeInternalPath('/learn/ride-leadership#discussion'), true);
	});

	test('signed-out Discussion panel on protected catalog article omits editing promise', async () => {
		const ArticlePage = (await ssrLoad('/src/routes/learn/[slug]/+page.svelte')).default;
		setTestUrl('https://3fp.org/learn/ride-leadership');

		const html = render(ArticlePage, {
			props: {
				data: buildArticleData({
					currentUser: null,
					isProtectedCatalogArticle: true
				})
			}
		}).body;
		const doc = parseDocument(html);

		const discussionDetails = findElements(
			doc,
			(el) => el.name === 'details' && el.attribs?.id === 'discussion'
		)[0];
		assert.ok(discussionDetails, 'renders <details id="discussion">');

		const noticeParagraph = findElements(discussionDetails, (el) => el.name === 'p').find((p) =>
			/Sign in with a registered account/i.test(normalizedText(p))
		);
		assert.ok(noticeParagraph, 'renders sign-in notice paragraph');
		const noticeText = normalizedText(noticeParagraph);
		assert.match(noticeText, /comment/i);
		assert.doesNotMatch(noticeText, /\bedit\b/i);

		const signInButton = findElements(discussionDetails, (el) => el.name === 'button').find((btn) =>
			/^Sign in$/i.test(normalizedText(btn))
		);
		assert.ok(signInButton, 'renders inline "Sign in" button on protected article');
	});

	test('signed-in Discussion panel renders comment form instead of sign-in prompt', async () => {
		const ArticlePage = (await ssrLoad('/src/routes/learn/[slug]/+page.svelte')).default;
		setTestUrl('https://3fp.org/learn/ride-leadership');

		const html = render(ArticlePage, {
			props: {
				data: buildArticleData({
					currentUser: { id: 'user-1', email: 'rider@3fp.org' },
					canEdit: true
				})
			}
		}).body;
		const doc = parseDocument(html);

		const discussionDetails = findElements(
			doc,
			(el) => el.name === 'details' && el.attribs?.id === 'discussion'
		)[0];
		assert.ok(discussionDetails, 'renders <details id="discussion">');

		const commentForm = findElements(
			discussionDetails,
			(el) => el.name === 'form' && el.attribs?.action === '?/comment'
		)[0];
		assert.ok(commentForm, 'renders ?/comment form when signed in');
		assert.doesNotMatch(normalizedText(discussionDetails), /Sign in with a registered account/i);
		assert.equal(
			Object.hasOwn(discussionDetails.attribs, 'open'),
			false,
			'Discussion stays closed by default without form feedback or #discussion hash'
		);

		const commentLabel = findElements(
			commentForm,
			(el) => el.name === 'label' && el.attribs?.for === 'learn-comment-body'
		)[0];
		assert.ok(commentLabel, 'renders explicit <label for="learn-comment-body">');
		assert.match(normalizedText(commentLabel), /comment/i);

		const commentTextarea = findElements(
			commentForm,
			(el) => el.name === 'textarea' && el.attribs?.name === 'bodyMarkdown'
		)[0];
		assert.ok(commentTextarea, 'renders bodyMarkdown textarea');
		assert.equal(commentTextarea.attribs?.id, 'learn-comment-body');
		assert.equal(
			Object.hasOwn(commentTextarea.attribs, 'aria-invalid'),
			false,
			'omits aria-invalid when form?.commentError is falsy'
		);
		assert.equal(
			Object.hasOwn(commentTextarea.attribs, 'aria-describedby'),
			false,
			'omits aria-describedby when form?.commentError is falsy'
		);
	});

	test('Discussion panel opens on SSR form feedback, rotates chevron, attaches use:enhance, and labels revision links accurately', async () => {
		const ArticlePage = (await ssrLoad('/src/routes/learn/[slug]/+page.svelte')).default;
		const signedInData = buildArticleData({
			currentUser: { id: 'user-1', email: 'rider@3fp.org' },
			canEdit: true
		});

		setTestUrl('https://3fp.org/learn/ride-leadership');
		const errorHtml = render(ArticlePage, {
			props: {
				data: signedInData,
				form: { commentError: 'Comment text is required.' }
			}
		}).body;
		const errorDoc = parseDocument(errorHtml);
		const errorDetails = findElements(
			errorDoc,
			(el) => el.name === 'details' && el.attribs?.id === 'discussion'
		)[0];
		assert.ok(errorDetails, 'renders <details id="discussion"> on commentError');
		assert.equal(
			Object.hasOwn(errorDetails.attribs, 'open'),
			true,
			'opens <details id="discussion"> on commentError'
		);
		assert.match(errorDetails.attribs?.class ?? '', /\bgroup\b/);
		assert.match(normalizedText(errorDetails), /Comment text is required\./);

		const errorTextarea = findElements(
			errorDetails,
			(el) => el.name === 'textarea' && el.attribs?.name === 'bodyMarkdown'
		)[0];
		assert.ok(errorTextarea, 'renders bodyMarkdown textarea on commentError');
		assert.equal(errorTextarea.attribs?.id, 'learn-comment-body');
		assert.equal(errorTextarea.attribs?.['aria-invalid'], 'true');
		assert.equal(errorTextarea.attribs?.['aria-describedby'], 'learn-comment-error');

		const errorBanner = findElements(
			errorDetails,
			(el) => el.name === 'p' && el.attribs?.id === 'learn-comment-error'
		)[0];
		assert.ok(errorBanner, 'renders error paragraph with id="learn-comment-error"');
		assert.equal(errorBanner.attribs?.role, 'alert');
		assert.match(normalizedText(errorBanner), /Comment text is required\./);

		const summaryEl = findElements(errorDetails, (el) => el.name === 'summary')[0];
		assert.ok(summaryEl, 'renders Discussion <summary>');
		const summarySvgs = findElements(summaryEl, (el) => el.name === 'svg');
		const chevronSvg = summarySvgs[summarySvgs.length - 1];
		assert.ok(chevronSvg, 'renders chevron SVG inside Discussion summary');
		assert.match(chevronSvg.attribs?.class ?? '', /transition-transform/);
		assert.match(chevronSvg.attribs?.class ?? '', /duration-200/);
		assert.match(chevronSvg.attribs?.class ?? '', /group-open:rotate-180/);

		const successHtml = render(ArticlePage, {
			props: {
				data: signedInData,
				form: { commentSuccess: true }
			}
		}).body;
		const successDoc = parseDocument(successHtml);
		const successDetails = findElements(
			successDoc,
			(el) => el.name === 'details' && el.attribs?.id === 'discussion'
		)[0];
		assert.ok(successDetails, 'renders <details id="discussion"> on commentSuccess');
		assert.equal(
			Object.hasOwn(successDetails.attribs, 'open'),
			true,
			'opens <details id="discussion"> on commentSuccess'
		);
		assert.match(normalizedText(successDetails), /Comment added\./);

		const successTextarea = findElements(
			successDetails,
			(el) => el.name === 'textarea' && el.attribs?.name === 'bodyMarkdown'
		)[0];
		assert.ok(successTextarea, 'renders bodyMarkdown textarea on commentSuccess');
		assert.equal(
			Object.hasOwn(successTextarea.attribs, 'aria-invalid'),
			false,
			'omits aria-invalid on commentSuccess'
		);
		assert.equal(
			Object.hasOwn(successTextarea.attribs, 'aria-describedby'),
			false,
			'omits aria-describedby on commentSuccess'
		);

		const successBanner = findElements(
			successDetails,
			(el) => el.name === 'p' && /Comment added\./.test(normalizedText(el))
		)[0];
		assert.ok(successBanner, 'renders success paragraph on commentSuccess');
		assert.equal(successBanner.attribs?.role, 'status');
		assert.equal(successBanner.attribs?.['aria-live'], 'polite');

		setTestUrl('https://3fp.org/learn/ride-leadership#discussion');
		const hashHtml = render(ArticlePage, {
			props: {
				data: signedInData
			}
		}).body;
		const hashDoc = parseDocument(hashHtml);
		const hashDetails = findElements(
			hashDoc,
			(el) => el.name === 'details' && el.attribs?.id === 'discussion'
		)[0];
		assert.ok(hashDetails, 'renders <details id="discussion"> on #discussion hash');
		assert.equal(
			Object.hasOwn(hashDetails.attribs, 'open'),
			true,
			'opens <details id="discussion"> when URL hash is #discussion'
		);

		const articleSource = readFileSync(
			resolve(PROJECT_ROOT, 'src/routes/learn/[slug]/+page.svelte'),
			'utf8'
		);
		assert.match(articleSource, /import\s*\{\s*enhance\s*\}\s*from\s*'\$app\/forms'/);
		assert.match(articleSource, /bind:open=\{discussionOpen\}/);
		assert.match(articleSource, /action="\?\/comment"[\s\S]*?use:enhance=/);
		assert.match(articleSource, /decodedId\s*===\s*'discussion'/);
		assert.match(articleSource, /Preview this revision/);
		assert.doesNotMatch(articleSource, /Restore from edit screen/);
		assert.match(
			articleSource,
			/href=\{`\/learn\/\$\{data\.article\.slug\}\/edit\?fromRevision=\$\{revision\.id\}`\}[\s\S]*?Open this revision in editor/
		);
	});

	test('category subcategory form renders role="alert" on form?.error without binding aria-invalid to name input', async () => {
		const CategoryPage = (await ssrLoad('/src/routes/learn/category/[slug]/+page.svelte')).default;
		setTestUrl('https://3fp.org/learn/category/policies');

		const html = render(CategoryPage, {
			props: {
				data: buildCategoryData({
					canEdit: true,
					currentUser: { id: 'editor-1' }
				}),
				form: { error: 'Subcategory name is required.' }
			}
		}).body;
		const doc = parseDocument(html);

		const subcategoryForm = findElements(
			doc,
			(el) => el.name === 'form' && el.attribs?.action === '?/createSubcategory'
		)[0];
		assert.ok(subcategoryForm, 'renders ?/createSubcategory form for editors');

		const nameInput = findElements(
			subcategoryForm,
			(el) => el.name === 'input' && el.attribs?.name === 'name'
		)[0];
		assert.ok(nameInput, 'renders subcategory name input');
		assert.equal(nameInput.attribs?.['aria-label'], 'New subcategory name');
		assert.equal(
			Object.hasOwn(nameInput.attribs, 'aria-invalid'),
			false,
			'does not bind aria-invalid on shared category form?.error'
		);

		const subcategoryDetails = findElements(
			doc,
			(el) =>
				el.name === 'details' &&
				findElements(
					el,
					(child) => child.name === 'form' && child.attribs?.action === '?/createSubcategory'
				).length > 0
		)[0];
		assert.ok(subcategoryDetails, 'renders Add subcategory <details>');
		assert.equal(
			Object.hasOwn(subcategoryDetails.attribs, 'open'),
			true,
			'opens Add subcategory <details> when form?.error is present'
		);

		const errorBanner = findElements(
			subcategoryDetails,
			(el) => el.name === 'p' && /Subcategory name is required\./.test(normalizedText(el))
		)[0];
		assert.ok(errorBanner, 'renders category form?.error banner');
		assert.equal(errorBanner.attribs?.role, 'alert');
	});
});
