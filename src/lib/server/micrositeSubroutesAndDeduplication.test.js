import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { createServer as createViteServer } from 'vite';
import { groupGroupAssetsByBucket } from '../groups/assets.js';
import {
	deriveMicrositeCapabilities,
	hasUsableMicrositeResources,
	scopeGroupAssetBuckets
} from '../microsites/capabilities.js';
import { normalizeGroupSiteConfig } from '../microsites/config.js';
import { buildTempeBicycleActionGroupSite } from '../microsites/tempeBicycleActionGroup.js';
import {
	buildThreeFeetPleaseSite,
	THREE_FEET_PLEASE_SITE_REVISION
} from '../microsites/threeFeetPlease.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

/** @type {import('vite').ViteDevServer | null} */
let vite = null;
/** @type {any} */
let renderSsr = null;
/** @type {string} */
let tempCacheDir = '';
let mockPageState = {
	url: new URL('https://3fp.org/restonbikeclubrestonva'),
	data: {}
};

before(async () => {
	tempCacheDir = mkdtempSync(join(tmpdir(), '3fp-microsite-dedupe-vite-'));
	const mockStatePlugin = {
		name: 'mock-sveltekit-app-modules-dedupe',
		resolveId(id) {
			if (
				id === '$app/state' ||
				id === '$app/navigation' ||
				id === '$app/environment' ||
				id === '$app/forms'
			) {
				return `\0${id}`;
			}
			return null;
		},
		load(id) {
			if (id === '\0$app/state') {
				return `export const page = new Proxy({}, {
					get(_target, prop) {
						return globalThis.__MICROSITE_DEDUPE_PAGE__?.[prop];
					}
				});`;
			}
			if (id === '\0$app/navigation') {
				return 'export const goto = async () => {};';
			}
			if (id === '\0$app/environment') {
				return 'export const browser = false; export const dev = false;';
			}
			if (id === '\0$app/forms') {
				return 'export const enhance = () => ({ destroy() {} });';
			}
			return null;
		}
	};

	vite = await createViteServer({
		root: ROOT_DIR,
		configFile: false,
		cacheDir: tempCacheDir,
		publicDir: false,
		logLevel: 'error',
		server: {
			middlewareMode: true,
			ws: false,
			watch: null
		},
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		plugins: [mockStatePlugin, svelte({ preprocess: vitePreprocess() })]
	});

	const svelteServer = await vite.ssrLoadModule('svelte/server');
	renderSsr = svelteServer.render;
	/** @type {any} */ (globalThis).__MICROSITE_DEDUPE_PAGE__ = mockPageState;
});

after(async () => {
	delete (/** @type {any} */ (globalThis).__MICROSITE_DEDUPE_PAGE__);
	if (vite) {
		await vite.close();
		vite = null;
	}
	if (tempCacheDir) {
		rmSync(tempCacheDir, { recursive: true, force: true });
	}
});

test('groupGroupAssetsByBucket computes usable_asset_count excluding unavailable storage rows while preserving owner document_assets', () => {
	const buckets = groupGroupAssetsByBucket([
		{
			id: 'broken-pdf',
			asset_kind: 'file',
			title: 'Cycling Safety Spoke Cards.pdf',
			file_name: 'Cycling Safety Spoke Cards.pdf',
			mime_type: 'application/pdf',
			bucket_id: 'group-assets',
			file_url: 'https://supabase.3fp.org/storage/v1/object/public/group-assets/spoke-cards.pdf'
		}
	]);

	assert.equal(buckets.length, 1);
	assert.equal(buckets[0].asset_count, 1);
	assert.equal(buckets[0].document_assets.length, 1);
	assert.equal(buckets[0].document_assets[0].isUnavailable, true);
	assert.equal(buckets[0].usable_asset_count, 0);
	assert.equal(hasUsableMicrositeResources(buckets), false);

	const publicScoped = scopeGroupAssetBuckets(buckets, { basePath: '/3feetplease' });
	assert.equal(publicScoped[0].asset_count, 0);
	assert.equal(publicScoped[0].usable_asset_count, 0);
	assert.equal(publicScoped[0].assets.length, 0);
	assert.equal(hasUsableMicrositeResources(publicScoped), false);

	const ownerScoped = scopeGroupAssetBuckets(buckets, {
		basePath: '/3feetplease',
		excludeUnavailable: false
	});
	assert.equal(ownerScoped[0].asset_count, 1);
	assert.equal(ownerScoped[0].usable_asset_count, 0);
	assert.equal(ownerScoped[0].document_assets.length, 1);
});

test('scopeGroupAssetBuckets rewrites TBAG /donate resource links to #contact when hasDonation is false', () => {
	const tbagConfig = buildTempeBicycleActionGroupSite({
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state_region: 'AZ'
	});
	const rawBuckets = groupGroupAssetsByBucket([
		{
			id: 'donate-link',
			asset_kind: 'link',
			title: 'Donate to TBAG',
			external_url: 'https://www.biketempe.org/donate/'
		}
	]);

	const noDonationSite = {
		group: {
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group',
			public_contact_email: 'info@biketempe.org'
		},
		siteConfig: tbagConfig,
		basePath: '/biketempe',
		trust: { isClaimed: true, ownerCount: 1 },
		donationEnabled: false
	};
	const noDonationCaps = deriveMicrositeCapabilities(noDonationSite);
	const scopedNoDonation = scopeGroupAssetBuckets(rawBuckets, {
		basePath: '/biketempe',
		internalizeTbag: true,
		capabilities: noDonationCaps,
		site: { ...noDonationSite, capabilities: noDonationCaps }
	});
	assert.equal(scopedNoDonation[0].link_assets[0].href, '/biketempe#contact');

	const withDonationCaps = deriveMicrositeCapabilities({
		...noDonationSite,
		donationEnabled: true
	});
	const scopedWithDonation = scopeGroupAssetBuckets(rawBuckets, {
		basePath: '/biketempe',
		internalizeTbag: true,
		capabilities: withDonationCaps,
		site: { ...noDonationSite, donationEnabled: true, capabilities: withDonationCaps }
	});
	assert.equal(scopedWithDonation[0].link_assets[0].href, '/biketempe/join#donate');
});

test('empty /assets, /gallery, and /join subroutes return HTTP 307 redirects to the microsite root', async () => {
	const assetsMod = await vite?.ssrLoadModule('/src/routes/[siteSlug]/assets/+page.server.js');
	const galleryMod = await vite?.ssrLoadModule('/src/routes/[siteSlug]/gallery/+page.server.js');
	const joinMod = await vite?.ssrLoadModule('/src/routes/[siteSlug]/join/+page.server.js');

	const emptyClubSite = {
		basePath: '/restonbikeclubrestonva',
		group: { slug: 'reston-bike-club-reston-va', name: 'Reston Bike Club' },
		siteConfig: {
			sections: { join: true, gallery: true, news: true },
			site_pages: [{ id: 'home', is_home: true, blocks: [{ type: 'hero' }] }]
		},
		trust: { isClaimed: false, ownerCount: 0 },
		assetBuckets: groupGroupAssetsByBucket([
			{
				id: 'photo-only',
				asset_kind: 'file',
				title: 'Ride Photo',
				mime_type: 'image/jpeg',
				file_url: 'https://example.org/ride.jpg'
			}
		]),
		photoBucket: { slug: 'photos', image_assets: [], asset_count: 0 }
	};

	await assert.rejects(
		() =>
			assetsMod?.load({
				parent: async () => ({ site: emptyClubSite }),
				url: new URL('https://3fp.org/restonbikeclubrestonva/assets')
			}),
		(thrown) => {
			assert.equal(/** @type {any} */ (thrown)?.status, 307);
			assert.equal(/** @type {any} */ (thrown)?.location, '/restonbikeclubrestonva');
			return true;
		}
	);

	await assert.rejects(
		() =>
			galleryMod?.load({
				parent: async () => ({ site: emptyClubSite })
			}),
		(thrown) => {
			assert.equal(/** @type {any} */ (thrown)?.status, 307);
			assert.equal(/** @type {any} */ (thrown)?.location, '/restonbikeclubrestonva');
			return true;
		}
	);

	await assert.rejects(
		() =>
			joinMod?.load({
				parent: async () => ({ site: emptyClubSite })
			}),
		(thrown) => {
			assert.equal(/** @type {any} */ (thrown)?.status, 307);
			assert.equal(/** @type {any} */ (thrown)?.location, '/restonbikeclubrestonva');
			return true;
		}
	);
});

test('3 Feet Please flagship site routes Home Hero to /laws, hides Resources nav, and omits legacy 3feetplease.org contact link', () => {
	const config = buildThreeFeetPleaseSite({
		group: { slug: '3-feet-please', name: '3 Feet Please' }
	});
	const homeHero = config.site_pages[0].blocks.find((block) => block.type === 'hero');
	const firstCta = config.site_pages[0].blocks.find((block) => block.type === 'call_to_action');
	assert.ok(homeHero);
	assert.ok(firstCta);
	assert.equal(homeHero.button_url, '/laws');
	assert.equal(firstCta.button_url, '/safety-tips');
	assert.deepEqual(
		config.site_pages[0].navigation?.items.find((item) => item.id === 'special:resources'),
		{ id: 'special:resources', label: 'Resources', placement: 'hidden' }
	);

	const upgraded = normalizeGroupSiteConfig(
		{
			site_title: '3 Feet Please',
			site_pages: [
				{
					id: 'home',
					title: 'Home',
					is_home: true,
					source_revision: '2026-12-05-updates-nav-v1',
					blocks: [
						{
							type: 'hero',
							title: 'Making roads safer for cyclists',
							button_label: 'Explore safety resources',
							button_url: '/safety-tips'
						},
						{
							type: 'call_to_action',
							title: 'Legacy link',
							button_label: 'Check laws',
							button_url: 'https://3feetplease.org/laws'
						}
					]
				}
			]
		},
		{ group: { slug: '3-feet-please', name: '3 Feet Please' } }
	);
	assert.equal(upgraded.site_pages[0].source_revision, THREE_FEET_PLEASE_SITE_REVISION);
	assert.equal(upgraded.site_pages[0].blocks[0].button_url, '/laws');
	assert.equal(upgraded.site_pages[0].blocks[1].button_url, '/laws');
	assert.equal(
		upgraded.site_pages[0].navigation?.items.find((item) => item.id === 'special:resources')
			?.placement,
		'hidden'
	);

	const caps = deriveMicrositeCapabilities({
		group: {
			slug: '3-feet-please',
			name: '3 Feet Please',
			website_url: 'https://3feetplease.org/',
			public_contact_email: 'hi@3fp.org'
		},
		siteConfig: config,
		contactLinks: [
			{ key: 'website', href: 'https://3feetplease.org/', label: 'Website' },
			{ key: 'email', href: 'mailto:hi@3fp.org', label: 'hi@3fp.org', showText: true }
		]
	});
	assert.equal(caps.externalWebsiteUrl, '');
	assert.equal(
		caps.contactLinks.some((link) => link.href.includes('3feetplease.org')),
		false
	);
	assert.equal(
		caps.contactLinks.some((link) => link.href === 'mailto:hi@3fp.org'),
		true
	);
});

test('TBAG /take-action renders one #email-signup CTA, accurate single-list copy, and gates site-tbag-donate on hasDonation', async () => {
	const pageMod = await vite?.ssrLoadModule('/src/routes/[siteSlug]/+page.svelte');
	const tbagConfig = buildTempeBicycleActionGroupSite({
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state_region: 'AZ'
	});
	const takeActionPage = tbagConfig.site_pages.find((page) => page.slug === 'take-action');
	assert.ok(takeActionPage);

	mockPageState.url = new URL('https://3fp.org/biketempe/take-action');
	const baseSite = {
		basePath: '/biketempe',
		group: {
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group',
			city: 'Tempe',
			state_region: 'AZ',
			public_contact_email: 'info@biketempe.org'
		},
		siteConfig: tbagConfig,
		contactLinks: [
			{ key: 'email', href: 'mailto:info@biketempe.org', label: 'info@biketempe.org' }
		],
		trust: { isClaimed: true, ownerCount: 2 },
		donationEnabled: false,
		assetBuckets: [],
		newsPosts: [],
		rides: [],
		widgetRides: [],
		volunteerEvents: []
	};

	const renderedNoDonation = renderSsr(pageMod?.default, {
		props: { data: { site: baseSite, currentPage: takeActionPage } }
	});
	assert.equal((renderedNoDonation.body.match(/href="#email-signup"/g) || []).length, 1);
	assert.match(renderedNoDonation.body, /id="email-signup"/);
	assert.doesNotMatch(renderedNoDonation.body, /href="\/biketempe\/join"/);
	assert.doesNotMatch(renderedNoDonation.body, /Choose only the topics/);
	assert.doesNotMatch(renderedNoDonation.body, /data-site-block-id="site-tbag-donate"/);

	const renderedWithDonation = renderSsr(pageMod?.default, {
		props: {
			data: {
				site: { ...baseSite, donationEnabled: true },
				currentPage: takeActionPage
			}
		}
	});
	assert.match(renderedWithDonation.body, /data-site-block-id="site-tbag-donate"/);
	assert.match(renderedWithDonation.body, /href="\/biketempe\/join#donate"/);
});

test('unclaimed club microsite hides lone desktop Home nav and renders Website, Email, and Phone once each', async () => {
	const layoutMod = await vite?.ssrLoadModule('/src/routes/[siteSlug]/+layout.svelte');
	const pageMod = await vite?.ssrLoadModule('/src/routes/[siteSlug]/+page.svelte');

	const clubGroup = {
		slug: 'reston-bike-club-reston-va',
		name: 'Reston Bike Club',
		city: 'Reston',
		state_region: 'VA',
		description: 'One of Northern Virginia’s largest cycling clubs with over 1,200 members.',
		activity_frequency: 'Weekly leveled group rides',
		typical_skill_level: 'All paces welcome',
		website_url: 'https://www.restonbikeclub.org/',
		public_contact_email: 'admin@restonbikeclub.org',
		public_phone_number: '703-555-0194',
		social_links: { instagram: 'https://instagram.com/restonbikeclub' }
	};
	const siteConfig = normalizeGroupSiteConfig(
		{
			site_title: 'Reston Bike Club',
			site_tagline: 'Promoting cycling, safety, and community in Northern Virginia.',
			sections: { join: true, news: true, gallery: true, contact: true }
		},
		{ group: clubGroup }
	);
	const site = {
		basePath: '/restonbikeclubrestonva',
		siteUrl: 'https://3fp.org/restonbikeclubrestonva',
		group: clubGroup,
		siteConfig,
		theme: { dataTheme: '3fp', style: '' },
		actions: [{ label: 'Website', href: 'https://www.restonbikeclub.org/', external: true }],
		contactLinks: [
			{ key: 'website', href: 'https://www.restonbikeclub.org/', label: 'Website' },
			{
				key: 'email',
				href: 'mailto:admin@restonbikeclub.org',
				label: 'admin@restonbikeclub.org',
				showText: true
			},
			{ key: 'phone', href: 'tel:703-555-0194', label: '703-555-0194', showText: true },
			{ key: 'instagram', href: 'https://instagram.com/restonbikeclub' }
		],
		trust: { isClaimed: false, ownerCount: 0 },
		storyParagraphs: [clubGroup.description],
		assetBuckets: [],
		photoBucket: null,
		newsPosts: [],
		rides: [],
		widgetRides: [],
		volunteerEvents: [],
		taxonomy: { audiences: ['Road and recreational cyclists'], disciplines: [], skills: [] }
	};

	mockPageState.url = new URL('https://3fp.org/restonbikeclubrestonva');
	const renderedLayout = renderSsr(layoutMod?.default, {
		props: { data: { site }, children: () => {} }
	});
	assert.doesNotMatch(renderedLayout.body, /<nav aria-label="Primary"/);

	const renderedPage = renderSsr(pageMod?.default, {
		props: { data: { site, currentPage: siteConfig.site_pages[0] } }
	});
	assert.equal(
		(renderedPage.body.match(/href="https:\/\/www\.restonbikeclub\.org\/"/g) || []).length,
		1
	);
	assert.equal(
		(renderedPage.body.match(/href="mailto:admin@restonbikeclub\.org"/g) || []).length,
		1
	);
	assert.equal((renderedPage.body.match(/href="tel:703-555-0194"/g) || []).length, 1);
	assert.equal(
		(renderedPage.body.match(/href="https:\/\/instagram\.com\/restonbikeclub"/g) || []).length,
		1
	);
});
