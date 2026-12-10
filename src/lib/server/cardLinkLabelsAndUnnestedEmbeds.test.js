import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseDocument } from 'htmlparser2';
import { findAll, textContent } from 'domutils';
import { compile, compileModule } from 'svelte/compiler';
import { render } from 'svelte/server';
import {
	buildGroupActionLabel,
	buildInstagramPostLabel,
	buildInstagramPostLinkLabel,
	formatInstagramPostDate,
	resolveGroupActionName
} from '#lib/groups/cardLinkLabels.js';
import { buildDefaultGroupSiteConfig } from '#lib/microsites/config.js';
import { syncSiteConfigWithCoreGroup } from '#lib/groups/presenceStudio.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {{ url: URL, data: Record<string, any> }} */
const mockPageState = {
	url: new URL('https://3fp.org/groups/my'),
	data: { turnstileEnabled: false }
};

globalThis.__CARD_LINK_LABELS_TEST_PAGE_STATE__ = mockPageState;

const VIRTUAL_APP_STATE = 'virtual:card-link-labels-app-state';
const VIRTUAL_APP_FORMS = 'virtual:card-link-labels-app-forms';
const VIRTUAL_APP_NAVIGATION = 'virtual:card-link-labels-app-navigation';
const VIRTUAL_APP_ENV = 'virtual:card-link-labels-app-env';
const VIRTUAL_APP_ENV_PRIVATE = 'virtual:card-link-labels-app-env-private';
const VIRTUAL_APP_ENV_PUBLIC = 'virtual:card-link-labels-app-env-public';
const VIRTUAL_SUPABASE_PUBLIC = 'virtual:card-link-labels-supabase-public';
const VIRTUAL_LAZY_IMAGE = 'virtual:card-link-labels-lazy-image';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/state') {
			return { url: VIRTUAL_APP_STATE, shortCircuit: true };
		}
		if (specifier === '$app/forms') {
			return { url: VIRTUAL_APP_FORMS, shortCircuit: true };
		}
		if (specifier === '$app/navigation') {
			return { url: VIRTUAL_APP_NAVIGATION, shortCircuit: true };
		}
		if (specifier === '$app/environment' || specifier === '$app/env') {
			return { url: VIRTUAL_APP_ENV, shortCircuit: true };
		}
		if (specifier === '$app/env/private' || specifier === '$env/dynamic/private') {
			return { url: VIRTUAL_APP_ENV_PRIVATE, shortCircuit: true };
		}
		if (specifier === '$app/env/public' || specifier === '$env/dynamic/public') {
			return { url: VIRTUAL_APP_ENV_PUBLIC, shortCircuit: true };
		}
		if (specifier === '#lib/supabaseClient' || specifier === '#lib/supabaseClient.js') {
			return { url: VIRTUAL_SUPABASE_PUBLIC, shortCircuit: true };
		}
		if (specifier === '#lib/media/lazyImage' || specifier === '#lib/media/lazyImage.js') {
			return { url: VIRTUAL_LAZY_IMAGE, shortCircuit: true };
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
		if (url === VIRTUAL_APP_STATE) {
			return {
				format: 'module',
				shortCircuit: true,
				source: 'export const page = globalThis.__CARD_LINK_LABELS_TEST_PAGE_STATE__;'
			};
		}
		if (url === VIRTUAL_APP_FORMS) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export function enhance() {
						return { destroy() {} };
					}
					export async function applyAction() {}
					export function deserialize() {
						return {};
					}
				`
			};
		}
		if (url === VIRTUAL_APP_NAVIGATION) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export function beforeNavigate() {}
					export function afterNavigate() {}
					export async function goto() {}
					export async function invalidate() {}
					export async function invalidateAll() {}
					export async function refreshAll() {}
					export function pushState() {}
					export function replaceState() {}
				`
			};
		}
		if (url === VIRTUAL_APP_ENV) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export const browser = false;
					export const dev = false;
					export const building = false;
					export const version = 'test';
				`
			};
		}
		if (url === VIRTUAL_APP_ENV_PRIVATE) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export const PUBLIC_URL_BASE = 'https://3fp.org';
					export const env = { PUBLIC_URL_BASE: 'https://3fp.org' };
				`
			};
		}
		if (url === VIRTUAL_APP_ENV_PUBLIC) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
					export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
					export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
					export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
					export const PUBLIC_TURNSTILE_SITE_KEY = '';
					export const PUBLIC_URL_BASE = 'https://3fp.org';
					export const env = {
						PUBLIC_SUPABASE_URL: 'https://ci-placeholder.supabase.co',
						PUBLIC_SUPABASE_ANON_KEY: 'ci-placeholder',
						PUBLIC_URL_BASE: 'https://3fp.org'
					};
				`
			};
		}
		if (url === VIRTUAL_SUPABASE_PUBLIC) {
			return {
				format: 'module',
				shortCircuit: true,
				source: 'export const supabase = { from() { return {}; } };'
			};
		}
		if (url === VIRTUAL_LAZY_IMAGE) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export const LAZY_IMAGE_PLACEHOLDER = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
					export function lazyImage() {
						return { destroy() {} };
					}
				`
			};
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
				assert.equal(compiled.warnings.length, 0, `unexpected compiler warnings in ${filename}`);
			}
			return { format: 'module', shortCircuit: true, source: compiled.js.code };
		}
		return nextLoad(url, context);
	}
});

const { default: MyGroupsPage } = await import('../../routes/groups/my/+page.svelte');
const { default: GroupProfilePage } = await import('../../routes/groups/[slug]/+page.svelte');
const { default: MicrositePage } = await import('../../routes/[siteSlug]/+page.svelte');

/**
 * Walk ancestors of a DOM node to check if any matches the given tag name.
 * @param {any} node
 * @param {string} tagName
 * @returns {boolean}
 */
function hasAncestorTag(node, tagName) {
	let current = node?.parent;
	while (current) {
		if (current.type === 'tag' && current.name === tagName) return true;
		current = current.parent;
	}
	return false;
}

test('cardLinkLabels helper builds unique, voice-control-friendly group and Instagram labels', () => {
	assert.equal(
		resolveGroupActionName({ name: '  Tempe   Bicycle Action Group  ' }),
		'Tempe Bicycle Action Group'
	);
	assert.equal(resolveGroupActionName({ name: '' }), 'Untitled group');
	assert.equal(
		buildGroupActionLabel('View', { name: 'Tempe Bicycle Action Group' }),
		'View Tempe Bicycle Action Group'
	);
	assert.equal(
		buildGroupActionLabel('Manage', { name: 'Tempe Bicycle Action Group' }),
		'Manage Tempe Bicycle Action Group'
	);
	assert.equal(
		buildGroupActionLabel('Republish Group', { name: 'Hidden Spokes' }),
		'Republish Group: Hidden Spokes'
	);

	assert.equal(formatInstagramPostDate({ timestamp: '2026-05-03T14:30:00Z' }), 'May 3, 2026');
	assert.equal(formatInstagramPostDate({ timestamp: 'not-a-date' }), '');
	assert.equal(formatInstagramPostDate({}), '');

	const captionedPost = {
		id: 'ig-1',
		caption: '  Saturday sunrise ride\nacross Tempe Town Lake bridge with coffee after!  ',
		timestamp: '2026-05-01T12:00:00Z'
	};
	const longCaptionPost = {
		id: 'ig-long',
		caption:
			'Rolling out from Papago Park at dawn with forty local cyclists heading east along the canal path toward Mesa for tacos and espresso.',
		timestamp: '2026-05-02T12:00:00Z'
	};
	const dateOnlyPostA = {
		id: 'ig-2',
		caption: '   ',
		timestamp: '2026-05-03T12:00:00Z'
	};
	const dateOnlyPostB = {
		id: 'ig-3',
		caption: 'Instagram post',
		timestamp: '2026-05-03T12:00:00Z'
	};
	const emptyPostA = { id: 'ig-4' };
	const emptyPostB = { id: 'ig-5' };

	const labels = [
		buildInstagramPostLabel(captionedPost, 0),
		buildInstagramPostLabel(longCaptionPost, 1),
		buildInstagramPostLabel(dateOnlyPostA, 2),
		buildInstagramPostLabel(dateOnlyPostB, 3),
		buildInstagramPostLabel(emptyPostA, 4),
		buildInstagramPostLabel(emptyPostB, 5)
	];

	assert.equal(
		labels[0],
		'Instagram post: Saturday sunrise ride across Tempe Town Lake bridge with coffee after!'
	);
	assert.ok(labels[1].startsWith('Instagram post: '));
	assert.ok(labels[1].endsWith('…'));
	assert.ok(labels[1].length <= 'Instagram post: '.length + 80);
	assert.equal(labels[2], 'Instagram post 3 from May 3, 2026');
	assert.equal(labels[3], 'Instagram post 4 from May 3, 2026');
	assert.equal(labels[4], 'Instagram post 5');
	assert.equal(labels[5], 'Instagram post 6');

	// Every label is non-empty and unique
	for (const label of labels) {
		assert.ok(label.trim().length > 0);
		assert.notEqual(label, 'Instagram post');
	}
	assert.equal(new Set(labels).size, labels.length);

	// Link labels begin with visible link text for voice-control compatibility
	const openCaptioned = buildInstagramPostLinkLabel('Open', captionedPost, 0);
	assert.ok(openCaptioned.startsWith('Open '));
	assert.match(openCaptioned, /Saturday sunrise ride/);

	const viewCaptioned = buildInstagramPostLinkLabel('View on Instagram', captionedPost, 0);
	assert.ok(viewCaptioned.startsWith('View on Instagram'));
	assert.match(viewCaptioned, /Saturday sunrise ride/);

	const openDateOnly = buildInstagramPostLinkLabel('Open', dateOnlyPostA, 2);
	assert.equal(openDateOnly, 'Open Instagram post 3 from May 3, 2026');

	const viewEmpty = buildInstagramPostLinkLabel('View on Instagram', emptyPostA, 4);
	assert.equal(viewEmpty, 'View on Instagram: post 5');
});

test('SSR /groups/my gives every View, Manage, and Republish Group control a unique group-scoped name and hides decorative icons', () => {
	mockPageState.url = new URL('https://3fp.org/groups/my');
	const ownedGroups = [
		{
			id: 'g-1',
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group',
			city: 'Tempe',
			state_region: 'AZ',
			country: 'US',
			is_published: true,
			is_owner: true,
			social_links: {}
		},
		{
			id: 'g-2',
			slug: 'sonoran-gravel-collective',
			name: 'Sonoran Gravel Collective',
			city: 'Tucson',
			state_region: 'AZ',
			country: 'US',
			is_published: true,
			is_owner: true,
			social_links: {}
		},
		{
			id: 'g-3',
			slug: 'hidden-spokes',
			name: 'Hidden Spokes',
			city: 'Flagstaff',
			state_region: 'AZ',
			country: 'US',
			is_published: false,
			is_owner: true,
			social_links: {}
		}
	];

	const html = render(MyGroupsPage, {
		props: /** @type {any} */ ({
			data: {
				currentUser: { id: 'owner-1' },
				isAdmin: false,
				ownedGroups
			}
		})
	}).body;

	const doc = parseDocument(html);
	const viewLinks = findAll(
		(el) =>
			el.type === 'tag' &&
			el.name === 'a' &&
			typeof el.attribs?.href === 'string' &&
			/^\/groups\/(tempe-bicycle-action-group|sonoran-gravel-collective)$/.test(el.attribs.href),
		doc.children
	);
	const manageLinks = findAll(
		(el) =>
			el.type === 'tag' &&
			el.name === 'a' &&
			typeof el.attribs?.href === 'string' &&
			el.attribs.href.endsWith('/manage'),
		doc.children
	);
	const republishButtons = findAll(
		(el) =>
			el.type === 'tag' &&
			el.name === 'button' &&
			textContent(el).trim().includes('Republish Group'),
		doc.children
	);

	assert.equal(viewLinks.length, 2);
	assert.deepEqual(
		viewLinks.map((el) => el.attribs['aria-label']),
		['View Tempe Bicycle Action Group', 'View Sonoran Gravel Collective']
	);

	assert.equal(manageLinks.length, 3);
	assert.deepEqual(
		manageLinks.map((el) => el.attribs['aria-label']),
		[
			'Manage Tempe Bicycle Action Group',
			'Manage Sonoran Gravel Collective',
			'Manage Hidden Spokes'
		]
	);

	assert.equal(republishButtons.length, 1);
	assert.equal(republishButtons[0].attribs['aria-label'], 'Republish Group: Hidden Spokes');

	// Every decorative SVG inside card View, Manage, and Republish controls has aria-hidden="true"
	for (const control of [...viewLinks, ...manageLinks, ...republishButtons]) {
		const svgs = findAll((el) => el.type === 'tag' && el.name === 'svg', control.children);
		assert.ok(svgs.length > 0, 'expected decorative icon SVG inside card action control');
		for (const svg of svgs) {
			assert.equal(svg.attribs['aria-hidden'], 'true');
		}
	}
});

test('SSR /groups/[slug] unnests Instagram iframes from anchors and assigns unique accessible names to iframes and links', () => {
	mockPageState.url = new URL('https://3fp.org/groups/tempe-bicycle-action-group');
	const group = {
		id: 'group-tbag',
		slug: 'tempe-bicycle-action-group',
		name: 'Tempe Bicycle Action Group',
		tagline: 'Advocating for safer streets in Tempe.',
		description: 'Community cycling advocacy and social rides.',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US',
		is_published: true,
		cover_photo_url: 'https://cdn.example.org/tbag-cover.webp',
		logo_url: '',
		social_links: {
			instagram: 'https://www.instagram.com/tempebicycleactiongroup'
		}
	};

	const instagramPosts = [
		{
			id: 'ig-inline-1',
			permalink: 'https://www.instagram.com/p/INLINE1/',
			media_url: 'https://cdn.example.org/ig-1.jpg',
			caption: 'Bike to Work Day breakfast at Mill Avenue!',
			timestamp: '2026-05-01T15:00:00Z'
		},
		{
			id: 'ig-embed-2',
			permalink: 'https://www.instagram.com/p/EMBED2/',
			embed_url: 'https://www.instagram.com/p/EMBED2/embed/',
			caption: '',
			timestamp: '2026-05-04T15:00:00Z'
		},
		{
			id: 'ig-fallback-3',
			permalink: 'https://www.instagram.com/p/FALLBACK3/',
			caption: '',
			timestamp: ''
		}
	];

	const html = render(GroupProfilePage, {
		props: /** @type {any} */ ({
			data: {
				group,
				group_types: [],
				audience_focuses: [],
				riding_disciplines: [],
				skill_levels: [],
				group_news_posts: [],
				volunteer_events: [],
				rides: [],
				is_claimed: true,
				is_owner: false,
				can_edit: false,
				instagramFeed: {
					instagramPosts,
					instagramPostsSource: 'manual',
					connectedInstagram: {
						username: 'tempebicycleactiongroup',
						profile_url: 'https://www.instagram.com/tempebicycleactiongroup'
					}
				}
			}
		})
	}).body;

	const doc = parseDocument(html);
	const igSection = findAll(
		(el) =>
			el.type === 'tag' &&
			el.name === 'section' &&
			el.attribs?.['aria-labelledby'] === 'instagram-heading',
		doc.children
	)[0];
	assert.ok(igSection, 'expected Instagram section to render');

	// 1. No <iframe> may be a descendant of an <a> element
	const iframes = findAll((el) => el.type === 'tag' && el.name === 'iframe', igSection.children);
	assert.equal(iframes.length, 1);
	for (const iframe of iframes) {
		assert.equal(
			hasAncestorTag(iframe, 'a'),
			false,
			'iframe must not be nested inside an <a> element'
		);
		assert.equal(iframe.attribs.title, 'Instagram post 2 from May 4, 2026');
		assert.notEqual(iframe.attribs.title, 'Instagram post');
	}

	// 2. Check all post links inside <article> cards
	const articles = findAll((el) => el.type === 'tag' && el.name === 'article', igSection.children);
	assert.equal(articles.length, 3);

	const mediaLinks = findAll(
		(el) =>
			el.type === 'tag' &&
			el.name === 'a' &&
			typeof el.attribs?.class === 'string' &&
			el.attribs.class.includes('group/media'),
		igSection.children
	);
	assert.equal(mediaLinks.length, 2, 'only inline-media and fallback cards render a media link');
	assert.deepEqual(
		mediaLinks.map((el) => el.attribs['aria-label']),
		['View on Instagram: Bike to Work Day breakfast at Mill Avenue!', 'View on Instagram: post 3']
	);

	// Linked inline image uses empty alt="" and hover overlay + decorative icons have aria-hidden="true"
	const inlineImg = findAll(
		(el) => el.type === 'tag' && el.name === 'img',
		mediaLinks[0].children
	)[0];
	assert.ok(inlineImg, 'expected inline image inside first media link');
	assert.equal(inlineImg.attribs.alt, '');

	for (const mediaLink of mediaLinks) {
		const overlaySpan = findAll(
			(el) => el.type === 'tag' && el.name === 'span',
			mediaLink.children
		)[0];
		assert.ok(overlaySpan, 'expected View on Instagram overlay span');
		assert.equal(overlaySpan.attribs['aria-hidden'], 'true');
		const svgs = findAll((el) => el.type === 'tag' && el.name === 'svg', mediaLink.children);
		for (const svg of svgs) {
			assert.equal(svg.attribs['aria-hidden'], 'true');
		}
	}

	// 3. Footer Open links all start with "Open" and are unique and post-specific
	const openLinks = findAll(
		(el) => el.type === 'tag' && el.name === 'a' && textContent(el).trim() === 'Open',
		igSection.children
	);
	assert.equal(openLinks.length, 3);
	const openLabels = openLinks.map((el) => el.attribs['aria-label']);
	assert.deepEqual(openLabels, [
		'Open Instagram post: Bike to Work Day breakfast at Mill Avenue!',
		'Open Instagram post 2 from May 4, 2026',
		'Open Instagram post 3'
	]);
	assert.equal(new Set(openLabels).size, 3);
	for (const link of openLinks) {
		const svgs = findAll((el) => el.type === 'tag' && el.name === 'svg', link.children);
		assert.ok(svgs.length > 0);
		for (const svg of svgs) {
			assert.equal(svg.attribs['aria-hidden'], 'true');
		}
	}
});

test('SSR /[siteSlug] gives every .instagram-preview-item link a unique accessible name with and without media_url', () => {
	mockPageState.url = new URL('https://3fp.org/tempebike');
	const group = {
		id: 'group-micro-1',
		slug: 'tempe-bicycle-action-group',
		microsite_slug: 'tempebike',
		name: 'Tempe Bicycle Action Group',
		tagline: 'Safer streets for everyone on two wheels.',
		description: 'Advocacy and social rides in Tempe.',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US',
		is_published: true,
		cover_photo_url: 'https://cdn.example.org/tbag-cover.webp',
		logo_url: '',
		social_links: {
			instagram: 'https://www.instagram.com/tempebicycleactiongroup'
		}
	};

	const baseConfig = syncSiteConfigWithCoreGroup(buildDefaultGroupSiteConfig(group), group);
	const siteConfig = {
		...baseConfig,
		sections: {
			...(baseConfig.sections || {}),
			gallery: true
		},
		home_page_blocks: [
			{
				id: 'gallery-block-1',
				type: 'gallery',
				visible: true,
				eyebrow: 'Community',
				heading: 'Photos & Social',
				body: ''
			}
		]
	};

	const instagramPosts = [
		{
			id: 'ms-ig-1',
			permalink: 'https://www.instagram.com/p/MS1/',
			media_url: 'https://cdn.example.org/ms-ig-1.jpg',
			caption: 'Evening lights ride down Rural Road',
			timestamp: '2026-05-05T18:00:00Z'
		},
		{
			id: 'ms-ig-2',
			permalink: 'https://www.instagram.com/p/MS2/',
			media_url: '',
			caption: '',
			timestamp: '2026-05-06T18:00:00Z'
		},
		{
			id: 'ms-ig-3',
			permalink: 'https://www.instagram.com/p/MS3/',
			media_url: null,
			caption: '',
			timestamp: ''
		}
	];

	const site = {
		group,
		siteConfig,
		micrositeSlug: 'tempebike',
		basePath: '/tempebike',
		isHostMounted: false,
		canonicalUrl: 'https://3fp.org/tempebike',
		sitePages: [],
		currentPage: {
			id: 'home',
			slug: '',
			title: group.name,
			nav_label: 'Home',
			is_home: true,
			blocks: siteConfig.home_page_blocks
		},
		groupTypes: [],
		audienceFocuses: [],
		ridingDisciplines: [],
		skillLevels: [],
		taxonomy: {
			groupTypes: [],
			audienceFocuses: [],
			ridingDisciplines: [],
			skillLevels: []
		},
		actions: [],
		announcementIsActive: false,
		photoBucket: null,
		storyParagraphs: [],
		newsPosts: [],
		assetBuckets: [],
		rides: [],
		volunteerEvents: [],
		instagramPosts,
		connectedInstagram: null
	};

	const html = render(MicrositePage, {
		props: /** @type {any} */ ({
			data: { site }
		})
	}).body;

	const doc = parseDocument(html);
	const previewLinks = findAll(
		(el) =>
			el.type === 'tag' &&
			el.name === 'a' &&
			typeof el.attribs?.class === 'string' &&
			el.attribs.class.split(/\s+/).includes('instagram-preview-item'),
		doc.children
	);

	assert.equal(previewLinks.length, 3);
	const previewLabels = previewLinks.map((el) => el.attribs['aria-label']);
	assert.deepEqual(previewLabels, [
		'Instagram post: Evening lights ride down Rural Road',
		'Instagram post 2 from May 6, 2026',
		'Instagram post 3'
	]);
	assert.equal(new Set(previewLabels).size, 3);

	// First link has media_url -> img alt="" and overlay aria-hidden="true"
	const firstImgs = findAll(
		(el) => el.type === 'tag' && el.name === 'img',
		previewLinks[0].children
	);
	assert.ok(firstImgs.length >= 1);
	for (const img of firstImgs) {
		assert.equal(img.attribs.alt, '');
	}

	// Second and third links have no media_url -> still have valid non-empty aria-label
	assert.equal(
		findAll((el) => el.type === 'tag' && el.name === 'img', previewLinks[1].children).length,
		0
	);
	assert.equal(
		findAll((el) => el.type === 'tag' && el.name === 'img', previewLinks[2].children).length,
		0
	);
});
