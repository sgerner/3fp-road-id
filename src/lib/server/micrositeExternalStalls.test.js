import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const FAKE_SECURITY = 'virtual:fake-security';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (
			specifier === '#lib/server/security' &&
			context.parentURL?.endsWith('/src/lib/server/groupSites.js')
		) {
			return { url: FAKE_SECURITY, shortCircuit: true };
		}
		if (specifier === '$app/env/private' || specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = ""; export const TURNSTILE_ENABLED = ""; export const SUPABASE_SERVICE_ROLE_KEY = ""; export const TRUST_PROXY = ""; export const TRUST_PROXY_PLATFORM = "";'
			};
		}
		if (specifier === '$app/env') {
			return { shortCircuit: true, url: 'data:text/javascript,export const browser = false;' };
		}
		if (
			(specifier.startsWith('#lib/') || specifier.startsWith('./')) &&
			!/\.[a-z]+$/.test(specifier)
		) {
			return nextResolve(`${specifier}.js`, context);
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url === FAKE_SECURITY) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export const fetchPublicHttp = (...args) => globalThis.__fakeFetchPublicHttp(...args);
					export const readResponseBuffer = async () => null;
				`
			};
		}
		if (url.endsWith('.svelte')) {
			return { format: 'module', shortCircuit: true, source: 'export default {};' };
		}
		return nextLoad(url, context);
	}
});

const { clearMicrositePageCache, getMicrositePageCacheSize, loadGroupMicrosite } =
	await import('./groupSites.js');

function createClient(group, config = null) {
	return {
		from(table) {
			const builder = new Proxy(
				{},
				{
					get(_, method) {
						if (method === 'then') {
							const data = table === 'groups' ? [group] : [];
							return (resolve) => resolve({ data, count: data.length, error: null });
						}
						if (method === 'maybeSingle' || method === 'single') {
							const row =
								table === 'groups' ? group : table === 'group_site_configs' ? config : null;
							return async () => ({ data: row, error: null });
						}
						return () => builder;
					}
				}
			);
			return builder;
		}
	};
}

/** @param {string} slug @param {string} [path] @param {Record<string, any>} [overrides] @param {any} [config] */
function render(slug, path = '', overrides = {}, config = null) {
	const group = {
		id: `id-${slug}`,
		slug,
		name: 'Hanging Host Cycling Club',
		is_published: true,
		logo_url: `https://images.example.org/${slug}/logo.png`,
		cover_photo_url: `https://images.example.org/${slug}/cover.png`,
		...overrides
	};
	return loadGroupMicrosite({
		siteSlug: slug,
		url: new URL(`https://3fp.org/${slug}${path}`),
		fetch: async () => Response.json({ data: [] }),
		supabaseClient: createClient(group, config)
	});
}

test('a hanging image host delays a microsite render by about a second, not by each timeout', async () => {
	clearMicrositePageCache();
	let calls = 0;
	globalThis.__fakeFetchPublicHttp = () => {
		calls += 1;
		return new Promise(() => {});
	};

	const started = performance.now();
	const site = await render('hangingclub');
	const elapsed = performance.now() - started;

	assert.ok(site.theme.palette, 'renders with the fallback palette');
	assert.ok(elapsed >= 900 && elapsed < 3000, `took ${elapsed}ms`);
	assert.equal(calls, 1, 'only the first candidate is in flight');
});

test('failed palette fetches are remembered for an hour, then retried', async (t) => {
	clearMicrositePageCache();
	let calls = 0;
	globalThis.__fakeFetchPublicHttp = async () => {
		calls += 1;
		return null;
	};
	t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T00:00:00Z') });

	await render('deadclub');
	assert.equal(calls, 2, 'logo and cover');

	t.mock.timers.tick(10 * 60 * 1000);
	await render('deadclub');
	assert.equal(calls, 2, 'not retried while the failure is remembered');

	t.mock.timers.tick(60 * 60 * 1000);
	await render('deadclub');
	assert.equal(calls, 4, 'retried after expiry');
});

test('the microsite page cache is capped', async () => {
	clearMicrositePageCache();
	globalThis.__fakeFetchPublicHttp = async () => null;

	for (let index = 0; index < 120; index += 1) {
		await render('busyclub', `/page-${index}`);
	}
	assert.equal(getMicrositePageCacheSize(), 100);
});

test('a hanging Instagram host does not hold the gallery page', async () => {
	clearMicrositePageCache();
	const urls = [];
	globalThis.__fakeFetchPublicHttp = (url) => {
		urls.push(String(url));
		return String(url).includes('instagram.com') ? new Promise(() => {}) : Promise.resolve(null);
	};

	const started = performance.now();
	const site = await render(
		'galleryclub',
		'/moments',
		{ social_links: { instagram: 'https://www.instagram.com/galleryclub' } },
		{
			site_pages: [
				{ slug: 'home', title: 'Home', is_home: true, blocks: [] },
				{ slug: 'moments', title: 'Moments', blocks: [{ type: 'gallery' }] }
			]
		}
	);
	const elapsed = performance.now() - started;

	assert.ok(site);
	assert.ok(
		urls.some((url) => url.includes('instagram.com')),
		'the feed was requested'
	);
	assert.ok(elapsed < 3000, `took ${elapsed}ms`);
});
