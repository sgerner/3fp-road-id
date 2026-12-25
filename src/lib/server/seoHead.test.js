import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { parseDocument } from 'htmlparser2';
import { createServer as createViteServer } from 'vite';
import { resolveSeoImageUrl } from '../seo.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

const INDEX_ROBOTS = 'index,follow,max-image-preview:large,max-snippet:-1,max-video-preview:-1';
const NOINDEX_ROBOTS = 'noindex,follow,max-image-preview:large,max-snippet:-1,max-video-preview:-1';

/** @type {import('vite').ViteDevServer | null} */
let vite = null;
/** @type {string | null} */
let viteCacheDir = null;
/** @type {any} */
let render = null;
/** @type {any} */
let createRawSnippet = null;

function setTestUrl(url) {
	globalThis.__SEO_TEST_URL = url;
}

function ssrLoad(moduleId) {
	assert.ok(vite, 'expected Vite SSR server to be initialized');
	return vite.ssrLoadModule(moduleId);
}

function parseHeadElements(headHtml) {
	const doc = parseDocument(headHtml);
	/** @type {Array<{ name: string, attribs: Record<string, string>, text: string }>} */
	const elements = [];

	function visit(node) {
		if (!node) return;
		if (node.type === 'tag' || node.type === 'script') {
			const text = (node.children || [])
				.filter((child) => child.type === 'text')
				.map((child) => child.data || '')
				.join('');
			elements.push({
				name: node.name,
				attribs: { ...node.attribs },
				text
			});
			return;
		}
		for (const child of node.children || []) {
			visit(child);
		}
	}

	visit(doc);
	return elements;
}

function summarizeHeadTag(el) {
	if (el.name === 'title') return 'title';
	if (el.name === 'link') return `link[rel=${el.attribs.rel}]`;
	if (el.name === 'script') return `script[type=${el.attribs.type}]`;
	if (el.name === 'meta') {
		if (el.attribs.name) return `meta[name=${el.attribs.name}]`;
		if (el.attribs.property) return `meta[property=${el.attribs.property}]`;
	}
	return el.name;
}

function findTitle(elements) {
	return elements.find((el) => el.name === 'title')?.text;
}

function findMetaContent(elements, attrName, attrValue) {
	return elements.find((el) => el.name === 'meta' && el.attribs[attrName] === attrValue)?.attribs
		.content;
}

function parseJsonLd(elements) {
	const script = elements.find(
		(el) => el.name === 'script' && el.attribs.type === 'application/ld+json'
	);
	assert.ok(script, 'expected <script type="application/ld+json">');
	return {
		raw: script.text,
		parsed: JSON.parse(script.text)
	};
}

before(async () => {
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__SEO_TEST_URL ?? 'https://3fp.org/');
				},
				state: {},
				params: {}
			};
		`,
		'$app/navigation': `
			export const goto = async () => {};
			export const refreshAll = async () => {};
			export const afterNavigate = () => {};
			export const replaceState = () => {};
		`,
		'$app/env': `
			export const browser = false;
			export const dev = false;
		`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/forms': `
			export const enhance = () => ({ destroy() {} });
		`
	};

	viteCacheDir = mkdtempSync(join(tmpdir(), 'vite-seo-head-'));
	vite = await createViteServer({
		root: ROOT_DIR,
		cacheDir: viteCacheDir,
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		plugins: [
			{
				name: 'seo-head-sveltekit-stubs',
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
			svelte({ preprocess: vitePreprocess() })
		],
		server: { middlewareMode: true, hmr: false, ws: false }
	});

	({ render } = await ssrLoad('svelte/server'));
	({ createRawSnippet } = await ssrLoad('svelte'));
});

after(async () => {
	delete globalThis.__SEO_TEST_URL;
	if (vite) {
		await vite.close();
		vite = null;
	}
	if (viteCacheDir) {
		rmSync(viteCacheDir, { recursive: true, force: true });
		viteCacheDir = null;
	}
});

test('resolveSeoImageUrl handles empty values, relative paths, absolute URLs, and invalid origins', () => {
	assert.equal(resolveSeoImageUrl('', 'https://3fp.org'), '');
	assert.equal(resolveSeoImageUrl('   ', 'https://3fp.org'), '');
	assert.equal(resolveSeoImageUrl(null, 'https://3fp.org'), '');
	assert.equal(resolveSeoImageUrl(undefined, 'https://3fp.org'), '');

	assert.equal(
		resolveSeoImageUrl('/images/cover.jpg', 'https://3fp.org'),
		'https://3fp.org/images/cover.jpg'
	);
	assert.equal(
		resolveSeoImageUrl('/3fp.png?v=2', 'https://3fp.org'),
		'https://3fp.org/3fp.png?v=2'
	);
	assert.equal(
		resolveSeoImageUrl('https://cdn.3fp.org/media/ride.webp', 'https://3fp.org'),
		'https://cdn.3fp.org/media/ride.webp'
	);

	assert.equal(resolveSeoImageUrl('/3fp.png?v=2', ''), '/3fp.png?v=2');
	assert.equal(resolveSeoImageUrl('/images/cover.jpg', 'not-a-valid-origin'), '/images/cover.jpg');
	assert.equal(
		resolveSeoImageUrl('https://cdn.3fp.org/media/ride.webp', 'not-a-valid-origin'),
		'https://cdn.3fp.org/media/ride.webp'
	);
});

test('SeoHead renders defaults, optional image/imageAlt, noindex, children snippet, and escaped JSON-LD', async () => {
	const { default: SeoHead } = await ssrLoad('/src/lib/components/seo/SeoHead.svelte');

	const minimal = render(SeoHead, {
		props: {
			title: 'Road Safety · Learn · 3 Feet Please',
			description: 'Browse Road Safety guides.',
			canonicalUrl: 'https://3fp.org/learn/category/road-safety',
			imageAlt: 'Ignored when image is empty',
			structuredData: { '@context': 'https://schema.org', '@type': 'CollectionPage' }
		}
	});
	const minimalTags = parseHeadElements(minimal.head);
	assert.deepEqual(minimalTags.map(summarizeHeadTag), [
		'meta[name=description]',
		'meta[name=robots]',
		'link[rel=canonical]',
		'meta[property=og:type]',
		'meta[property=og:site_name]',
		'meta[property=og:title]',
		'meta[property=og:description]',
		'meta[property=og:url]',
		'meta[name=twitter:card]',
		'meta[name=twitter:title]',
		'meta[name=twitter:description]',
		'script[type=application/ld+json]',
		'title'
	]);
	assert.equal(findTitle(minimalTags), 'Road Safety · Learn · 3 Feet Please');
	assert.equal(findMetaContent(minimalTags, 'name', 'robots'), INDEX_ROBOTS);
	assert.equal(findMetaContent(minimalTags, 'property', 'og:type'), 'website');
	assert.equal(findMetaContent(minimalTags, 'property', 'og:site_name'), '3 Feet Please');
	assert.equal(findMetaContent(minimalTags, 'property', 'og:image'), undefined);
	assert.equal(findMetaContent(minimalTags, 'property', 'og:image:alt'), undefined);
	assert.equal(findMetaContent(minimalTags, 'name', 'twitter:card'), 'summary');
	assert.equal(findMetaContent(minimalTags, 'name', 'twitter:image'), undefined);

	const preloadSnippet = createRawSnippet(() => ({
		render: () => '<link rel="preload" as="image" href="https://3fp.org/hero.webp" />'
	}));
	const full = render(SeoHead, {
		props: {
			title: 'Draft Event | Volunteer | 3 Feet Please',
			description: 'Volunteer shift details.',
			canonicalUrl: 'https://3fp.org/volunteer/bike-valet',
			image: 'https://3fp.org/valet.jpg',
			imageAlt: 'Bike valet tent',
			ogType: 'event',
			siteName: 'Custom Site Name',
			noindex: true,
			structuredData: {
				'@context': 'https://schema.org',
				'@type': 'Event',
				name: 'Unsafe </script><script>alert(1)</script>'
			},
			children: preloadSnippet
		}
	});
	const fullTags = parseHeadElements(full.head);
	assert.deepEqual(fullTags.map(summarizeHeadTag), [
		'meta[name=description]',
		'meta[name=robots]',
		'link[rel=canonical]',
		'link[rel=preload]',
		'meta[property=og:type]',
		'meta[property=og:site_name]',
		'meta[property=og:title]',
		'meta[property=og:description]',
		'meta[property=og:url]',
		'meta[property=og:image]',
		'meta[property=og:image:alt]',
		'meta[name=twitter:card]',
		'meta[name=twitter:title]',
		'meta[name=twitter:description]',
		'meta[name=twitter:image]',
		'script[type=application/ld+json]',
		'title'
	]);
	assert.equal(findMetaContent(fullTags, 'name', 'robots'), NOINDEX_ROBOTS);
	assert.equal(findMetaContent(fullTags, 'property', 'og:type'), 'event');
	assert.equal(findMetaContent(fullTags, 'property', 'og:site_name'), 'Custom Site Name');
	assert.equal(findMetaContent(fullTags, 'property', 'og:image'), 'https://3fp.org/valet.jpg');
	assert.equal(findMetaContent(fullTags, 'property', 'og:image:alt'), 'Bike valet tent');
	assert.equal(findMetaContent(fullTags, 'name', 'twitter:card'), 'summary_large_image');
	assert.equal(findMetaContent(fullTags, 'name', 'twitter:image'), 'https://3fp.org/valet.jpg');

	const jsonLd = parseJsonLd(fullTags);
	assert.ok(jsonLd.raw.includes('\\u003c/script>'));
	assert.equal(jsonLd.raw.includes('</script>'), false);
	assert.equal(jsonLd.parsed['@type'], 'Event');
});

test('SSR head parity on homepage (+page.svelte) with and without hero preload', async () => {
	const { default: HomePage } = await ssrLoad('/src/routes/+page.svelte');
	setTestUrl('https://3fp.org/');

	const withHero = render(HomePage, {
		props: {
			data: {
				siteOrigin: 'https://3fp.org',
				featuredGroups: [
					{
						slug: 'tempe-bike-action',
						name: 'Tempe Bicycle Action Group',
						city: 'Tempe',
						state_region: 'AZ',
						cover_photo_url: 'https://cdn.3fp.org/groups/tempe.jpg'
					}
				],
				localGroups: [],
				localRides: []
			}
		}
	});
	const tags = parseHeadElements(withHero.head);
	assert.deepEqual(tags.map(summarizeHeadTag), [
		'meta[name=description]',
		'meta[name=robots]',
		'link[rel=canonical]',
		'link[rel=preload]',
		'meta[property=og:type]',
		'meta[property=og:site_name]',
		'meta[property=og:title]',
		'meta[property=og:description]',
		'meta[property=og:url]',
		'meta[property=og:image]',
		'meta[property=og:image:alt]',
		'meta[name=twitter:card]',
		'meta[name=twitter:title]',
		'meta[name=twitter:description]',
		'meta[name=twitter:image]',
		'script[type=application/ld+json]',
		'title'
	]);
	assert.equal(findTitle(tags), '3 Feet Please | Find your cycling community');
	assert.equal(findMetaContent(tags, 'name', 'robots'), INDEX_ROBOTS);
	assert.equal(
		tags.find((el) => el.name === 'link' && el.attribs.rel === 'canonical')?.attribs.href,
		'https://3fp.org/'
	);
	const preload = tags.find((el) => el.name === 'link' && el.attribs.rel === 'preload');
	assert.ok(preload);
	assert.equal(preload.attribs.as, 'image');
	assert.equal(preload.attribs.fetchpriority, 'high');
	assert.equal(preload.attribs.imagesizes, '(min-width: 1024px) 50vw, 100vw');
	assert.match(preload.attribs.imagesrcset, /768w.*1200w/);
	assert.equal(findMetaContent(tags, 'property', 'og:type'), 'website');
	assert.equal(findMetaContent(tags, 'property', 'og:site_name'), '3 Feet Please');
	assert.equal(findMetaContent(tags, 'property', 'og:image'), 'https://3fp.org/3fp.png?v=2');
	assert.equal(findMetaContent(tags, 'property', 'og:image:alt'), '3 Feet Please logo');
	assert.equal(findMetaContent(tags, 'name', 'twitter:card'), 'summary_large_image');

	const jsonLd = parseJsonLd(tags).parsed;
	assert.equal(jsonLd['@type'], 'Organization');
	assert.equal(jsonLd.logo, 'https://3fp.org/logo.png?v=2');

	const withoutHero = render(HomePage, {
		props: {
			data: {
				siteOrigin: '',
				featuredGroups: [],
				localGroups: [],
				localRides: []
			}
		}
	});
	const noHeroTags = parseHeadElements(withoutHero.head);
	assert.equal(
		noHeroTags.some((el) => el.name === 'link' && el.attribs.rel === 'preload'),
		false
	);
	assert.equal(findMetaContent(noHeroTags, 'property', 'og:image'), '/3fp.png?v=2');
});

test('SSR head parity on groups/[slug] and groups/[slug]/news (including noindex open query)', async () => {
	const { default: GroupPage } = await ssrLoad('/src/routes/groups/[slug]/+page.svelte');
	const { default: GroupNewsPage } = await ssrLoad('/src/routes/groups/[slug]/news/+page.svelte');

	setTestUrl('https://3fp.org/groups/tempe-riders?auth=login&follow=success&ref=nav');
	const groupRendered = render(GroupPage, {
		props: {
			data: {
				group: {
					slug: 'tempe-riders',
					name: 'Tempe Riders',
					city: 'Tempe',
					state_region: 'AZ',
					description: 'Community rides across Tempe.',
					cover_photo_url: '/media/tempe-cover.jpg',
					logo_url: '/media/tempe-logo.png'
				}
			}
		}
	});
	const groupTags = parseHeadElements(groupRendered.head);
	assert.equal(findTitle(groupTags), 'Tempe Riders | 3 Feet Please');
	assert.equal(findMetaContent(groupTags, 'name', 'robots'), INDEX_ROBOTS);
	assert.equal(
		groupTags.find((el) => el.name === 'link' && el.attribs.rel === 'canonical')?.attribs.href,
		'https://3fp.org/groups/tempe-riders?ref=nav'
	);
	assert.equal(findMetaContent(groupTags, 'property', 'og:type'), 'website');
	assert.equal(findMetaContent(groupTags, 'property', 'og:site_name'), '3 Feet Please');
	assert.equal(
		findMetaContent(groupTags, 'property', 'og:image'),
		'https://3fp.org/media/tempe-cover.jpg'
	);
	assert.equal(findMetaContent(groupTags, 'property', 'og:image:alt'), undefined);
	assert.equal(findMetaContent(groupTags, 'name', 'twitter:card'), 'summary_large_image');
	const groupJsonLd = parseJsonLd(groupTags).parsed;
	assert.equal(groupJsonLd[0]['@type'], 'BreadcrumbList');
	assert.equal(groupJsonLd[1]['@type'], 'SportsOrganization');
	assert.equal(groupJsonLd[1].image, 'https://3fp.org/media/tempe-cover.jpg');

	setTestUrl('https://3fp.org/groups/tempe-riders/news');
	const newsIndex = render(GroupNewsPage, {
		props: {
			data: {
				group: {
					slug: 'tempe-riders',
					name: 'Tempe Riders',
					cover_photo_url: '',
					logo_url: '/media/tempe-logo.png'
				},
				posts: [
					{ id: 'p1', slug: 'spring-kickoff', title: 'Spring Kickoff', body: 'Hello riders' }
				],
				initialOpenSlug: ''
			}
		}
	});
	const newsIndexTags = parseHeadElements(newsIndex.head);
	assert.equal(findTitle(newsIndexTags), 'Tempe Riders Updates | 3 Feet Please');
	assert.equal(findMetaContent(newsIndexTags, 'name', 'robots'), INDEX_ROBOTS);
	assert.equal(
		findMetaContent(newsIndexTags, 'property', 'og:image'),
		'https://3fp.org/media/tempe-logo.png'
	);

	setTestUrl('https://3fp.org/groups/tempe-riders/news?open=spring-kickoff');
	const newsOpen = render(GroupNewsPage, {
		props: {
			data: {
				group: {
					slug: 'tempe-riders',
					name: 'Tempe Riders',
					cover_photo_url: '',
					logo_url: ''
				},
				posts: [
					{ id: 'p1', slug: 'spring-kickoff', title: 'Spring Kickoff', body: 'Hello riders' }
				],
				initialOpenSlug: 'spring-kickoff'
			}
		}
	});
	const newsOpenTags = parseHeadElements(newsOpen.head);
	assert.equal(findMetaContent(newsOpenTags, 'name', 'robots'), NOINDEX_ROBOTS);
	assert.equal(
		newsOpenTags.find((el) => el.name === 'link' && el.attribs.rel === 'canonical')?.attribs.href,
		'https://3fp.org/groups/tempe-riders/news'
	);
	assert.equal(findMetaContent(newsOpenTags, 'name', 'twitter:card'), 'summary');
	assert.equal(findMetaContent(newsOpenTags, 'property', 'og:image'), undefined);
	assert.equal(parseJsonLd(newsOpenTags).parsed[1]['@type'], 'CollectionPage');
});

test('SSR head parity on ride/[slug] and volunteer/[slug] event routes', async () => {
	const { default: RidePage } = await ssrLoad('/src/routes/ride/[slug]/+page.svelte');
	const { default: VolunteerPage } = await ssrLoad('/src/routes/volunteer/[slug]/+page.svelte');

	setTestUrl('https://3fp.org/ride/sunrise-loop');
	const rideRendered = render(RidePage, {
		props: {
			data: {
				ride: {
					activity: {
						id: 'act-1',
						slug: 'sunrise-loop',
						title: 'Sunrise Loop',
						summary: 'No-drop morning spin.',
						starts_at: '2026-06-01T13:00:00Z',
						ends_at: '2026-06-01T15:00:00Z',
						start_location_name: 'Tempe Beach Park'
					},
					rideDetails: {
						image_urls: ['https://cdn.3fp.org/rides/sunrise.jpg']
					},
					occurrences: []
				}
			}
		}
	});
	const rideTags = parseHeadElements(rideRendered.head);
	assert.equal(findTitle(rideTags), 'Sunrise Loop | 3 Feet Please');
	assert.equal(findMetaContent(rideTags, 'name', 'robots'), INDEX_ROBOTS);
	assert.equal(findMetaContent(rideTags, 'property', 'og:type'), 'event');
	assert.equal(findMetaContent(rideTags, 'property', 'og:site_name'), '3 Feet Please');
	assert.equal(findMetaContent(rideTags, 'name', 'twitter:card'), 'summary_large_image');
	assert.ok(findMetaContent(rideTags, 'property', 'og:image')?.startsWith('https://'));
	assert.equal(parseJsonLd(rideTags).parsed[1]['@type'], 'Event');

	setTestUrl('https://3fp.org/volunteer/crosswalk-paint?auth=prompt');
	const volunteerPublic = render(VolunteerPage, {
		props: {
			data: {
				event: {
					id: 'vol-1',
					slug: 'crosswalk-paint',
					title: 'Crosswalk Paint Day',
					summary: 'Help paint safe crosswalks.',
					event_start: '2026-06-10T15:00:00Z'
				},
				hostGroup: {
					slug: 'tempe-riders',
					name: 'Tempe Riders',
					cover_photo_url: '/media/volunteer-cover.jpg'
				},
				draftForbidden: false,
				authRequired: false
			}
		}
	});
	const volPublicTags = parseHeadElements(volunteerPublic.head);
	assert.equal(findTitle(volPublicTags), 'Crosswalk Paint Day | Volunteer | 3 Feet Please');
	assert.equal(findMetaContent(volPublicTags, 'name', 'robots'), INDEX_ROBOTS);
	assert.equal(findMetaContent(volPublicTags, 'property', 'og:type'), 'event');
	assert.equal(
		volPublicTags.find((el) => el.name === 'link' && el.attribs.rel === 'canonical')?.attribs.href,
		'https://3fp.org/volunteer/crosswalk-paint'
	);
	assert.equal(
		findMetaContent(volPublicTags, 'property', 'og:image'),
		'https://3fp.org/media/volunteer-cover.jpg'
	);
	assert.equal(parseJsonLd(volPublicTags).parsed[1]['@type'], 'Event');

	const volunteerDraft = render(VolunteerPage, {
		props: {
			data: {
				event: { id: 'vol-1', slug: 'crosswalk-paint', title: 'Crosswalk Paint Day' },
				draftForbidden: true,
				authRequired: false
			}
		}
	});
	assert.equal(
		findMetaContent(parseHeadElements(volunteerDraft.head), 'name', 'robots'),
		NOINDEX_ROBOTS
	);
});

test('SSR head parity on learn/[slug] and learn/category/[slug] routes', async () => {
	const { default: LearnArticlePage } = await ssrLoad('/src/routes/learn/[slug]/+page.svelte');
	const { default: LearnCategoryPage } = await ssrLoad(
		'/src/routes/learn/category/[slug]/+page.svelte'
	);

	const baseArticleData = {
		article: {
			id: 'art-1',
			slug: 'safe-passing-laws',
			title: 'Safe Passing Laws',
			summary: 'Understanding three-foot passing laws across states.',
			category_slug: 'advocacy',
			category_name: 'Advocacy',
			cover_image_url: '/learn/safe-passing.jpg',
			body_html: '<p>Give cyclists at least three feet.</p>',
			headings: [],
			assets: [],
			comments: [],
			revisions: [],
			created_at: '2026-01-15T00:00:00Z',
			updated_at: '2026-02-01T00:00:00Z'
		},
		relatedArticles: [],
		viewingRevision: null
	};

	setTestUrl('https://3fp.org/learn/safe-passing-laws?revision=old');
	const articlePublished = render(LearnArticlePage, { props: { data: baseArticleData } });
	const articleTags = parseHeadElements(articlePublished.head);
	assert.equal(findTitle(articleTags), 'Safe Passing Laws · Learn | 3 Feet Please');
	assert.equal(findMetaContent(articleTags, 'name', 'robots'), INDEX_ROBOTS);
	assert.equal(findMetaContent(articleTags, 'property', 'og:type'), 'article');
	assert.equal(findMetaContent(articleTags, 'property', 'og:site_name'), '3 Feet Please');
	assert.equal(
		articleTags.find((el) => el.name === 'link' && el.attribs.rel === 'canonical')?.attribs.href,
		'https://3fp.org/learn/safe-passing-laws'
	);
	assert.equal(
		findMetaContent(articleTags, 'property', 'og:image'),
		'https://3fp.org/learn/safe-passing.jpg'
	);
	assert.equal(findMetaContent(articleTags, 'name', 'twitter:card'), 'summary_large_image');
	assert.equal(parseJsonLd(articleTags).parsed[1]['@type'], 'Article');

	const articleRevision = render(LearnArticlePage, {
		props: {
			data: {
				...baseArticleData,
				viewingRevision: { id: 'rev-2', versionNumber: 2, createdAt: '2026-02-10T00:00:00Z' }
			}
		}
	});
	assert.equal(
		findMetaContent(parseHeadElements(articleRevision.head), 'name', 'robots'),
		NOINDEX_ROBOTS
	);

	setTestUrl('https://3fp.org/learn/category/advocacy');
	const categoryRendered = render(LearnCategoryPage, {
		props: {
			data: {
				category: {
					slug: 'advocacy',
					name: 'Advocacy',
					description: 'Policy, legislation, and safe-streets organizing guides.'
				},
				subcategories: [],
				articles: [{ id: 'art-1', slug: 'safe-passing-laws', title: 'Safe Passing Laws' }],
				categories: [],
				canEdit: false
			}
		}
	});
	const categoryTags = parseHeadElements(categoryRendered.head);
	assert.equal(findTitle(categoryTags), 'Advocacy · Learn · 3 Feet Please');
	assert.equal(findMetaContent(categoryTags, 'name', 'robots'), INDEX_ROBOTS);
	assert.equal(findMetaContent(categoryTags, 'property', 'og:type'), 'website');
	assert.equal(findMetaContent(categoryTags, 'property', 'og:site_name'), '3 Feet Please');
	assert.equal(findMetaContent(categoryTags, 'property', 'og:image'), undefined);
	assert.equal(findMetaContent(categoryTags, 'name', 'twitter:card'), 'summary');
	assert.equal(findMetaContent(categoryTags, 'name', 'twitter:image'), undefined);
	assert.equal(parseJsonLd(categoryTags).parsed[1]['@type'], 'CollectionPage');
});
