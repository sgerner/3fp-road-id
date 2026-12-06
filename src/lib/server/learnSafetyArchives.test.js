import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import {
	WIKI_ARCHIVE_ASSET_PATHS,
	WIKI_ARCHIVE_MIME_BY_EXT,
	decodeHtmlAttributeEntities,
	resolveWikiArchiveRelativePath,
	rewriteLearnWikiArchiveUrl,
	toWikiArchiveUrl
} from '../learn/wikiArchive.js';
import { renderLearnMarkdown } from '../learn/markdown.js';
import { groupGroupAssetsByBucket } from '../groups/assets.js';
import { buildLearnArticleView, enrichLearnArticleCards } from './learnCatalog.js';
import {
	isLearnMediaBucketAvailable,
	resetLearnMediaBucketCacheForTests
} from './learnMediaStorage.js';
import {
	listWikiArchiveEditorAssets,
	readLocalLearnMediaImageSource,
	readWikiArchiveAsset
} from './wikiArchive.js';
import {
	GET as getArchive,
	HEAD as headArchive
} from '../../routes/api/learn/archive/[...path]/+server.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const wikiRoot = path.join(repoRoot, 'docs', '3ftwiki');

async function createIsolatedSsrViteServer() {
	const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), '3fp-learn-archive-vite-'));
	/** @type {Record<string, string>} */
	const virtualEnvModules = {
		'$app/env':
			'export const browser = false; export const dev = false; export const building = false;',
		'$app/env/private': [
			`export const SUPABASE_URL = ${JSON.stringify(process.env.SUPABASE_URL || '')};`,
			`export const SUPABASE_SERVICE_ROLE_KEY = ${JSON.stringify(process.env.SUPABASE_SERVICE_ROLE_KEY || '')};`,
			`export const OPENAI_API_KEY = ${JSON.stringify(process.env.OPENAI_API_KEY || '')};`,
			`export const TURNSTILE_ENABLED = ${JSON.stringify(process.env.TURNSTILE_ENABLED || '')};`,
			`export const GOOGLE_AI_API_KEY = ${JSON.stringify(process.env.GOOGLE_AI_API_KEY || '')};`,
			`export const GEMINI_API_KEY = ${JSON.stringify(process.env.GEMINI_API_KEY || '')};`
		].join('\n'),
		'$app/env/public': [
			`export const PUBLIC_SUPABASE_URL = ${JSON.stringify(process.env.PUBLIC_SUPABASE_URL || '')};`,
			`export const PUBLIC_SUPABASE_ANON_KEY = ${JSON.stringify(process.env.PUBLIC_SUPABASE_ANON_KEY || '')};`,
			`export const PUBLIC_URL_BASE = ${JSON.stringify(process.env.PUBLIC_URL_BASE || 'https://3fp.org')};`,
			`export const PUBLIC_TURNSTILE_SITE_KEY = ${JSON.stringify(process.env.PUBLIC_TURNSTILE_SITE_KEY || '')};`,
			`export const PUBLIC_STRIPE_PUBLISHABLE_KEY = ${JSON.stringify(process.env.PUBLIC_STRIPE_PUBLISHABLE_KEY || '')};`
		].join('\n')
	};
	const vite = await createServer({
		root: repoRoot,
		configFile: false,
		cacheDir,
		logLevel: 'silent',
		optimizeDeps: { noDiscovery: true },
		resolve: {
			alias: [
				{ find: '$lib', replacement: path.join(repoRoot, 'src/lib') },
				{ find: '#lib', replacement: path.join(repoRoot, 'src/lib') }
			]
		},
		plugins: [
			{
				name: 'virtual-sveltekit-learn-archive-env',
				resolveId(id) {
					if (Object.hasOwn(virtualEnvModules, id)) return `\0${id}`;
					return null;
				},
				load(id) {
					if (id.startsWith('\0')) {
						const key = id.slice(1);
						if (Object.hasOwn(virtualEnvModules, key)) return virtualEnvModules[key];
					}
					return null;
				}
			}
		],
		server: { middlewareMode: true, hmr: false, ws: false, watch: null },
		appType: 'custom'
	});
	return {
		vite,
		async close() {
			await vite.close();
			fs.rmSync(cacheDir, { recursive: true, force: true });
		}
	};
}

/**
 * Walk `docs/3ftwiki` and collect relative paths with allowlisted archive extensions.
 * @param {string} dir
 * @param {string} [prefix]
 * @returns {string[]}
 */
function listAllowlistedDiskFiles(dir, prefix = '') {
	/** @type {string[]} */
	const results = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			results.push(...listAllowlistedDiskFiles(full, rel));
		} else if (entry.isFile()) {
			const ext = path.extname(entry.name).toLowerCase();
			if (Object.hasOwn(WIKI_ARCHIVE_MIME_BY_EXT, ext)) {
				results.push(rel);
			}
		}
	}
	return results.sort();
}

test('WIKI_ARCHIVE_ASSET_PATHS matches every allowlisted asset in docs/3ftwiki including all 15 manuals, waivers, and CSVs', () => {
	const diskAssets = listAllowlistedDiskFiles(wikiRoot);
	assert.deepEqual([...WIKI_ARCHIVE_ASSET_PATHS].sort(), diskAssets);

	const downloadableDocs = diskAssets.filter(
		(relPath) => relPath.endsWith('.pdf') || relPath.endsWith('.csv')
	);
	assert.equal(
		downloadableDocs.length,
		15,
		'Expected all 15 PDFs and CSV templates in docs/3ftwiki'
	);
});

test('/api/learn/archive/[...path] serves all 15 safety manuals, waivers, and CSV templates plus graphics with immutable cache headers', async () => {
	const nyccManual = 'nycc.ride_.leader.training.manual.final_.jul12_3.pdf';
	const nyccRes = await getArchive(/** @type {any} */ ({ params: { path: nyccManual } }));
	assert.equal(nyccRes.status, 200);
	assert.equal(nyccRes.headers.get('content-type'), 'application/pdf');
	assert.equal(nyccRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
	const nyccBytes = Buffer.from(await nyccRes.arrayBuffer());
	assert.equal(nyccBytes.subarray(0, 5).toString('ascii'), '%PDF-');

	const headRes = await headArchive(/** @type {any} */ ({ params: { path: nyccManual } }));
	assert.equal(headRes.status, 200);
	assert.equal(headRes.headers.get('content-length'), String(nyccBytes.byteLength));

	const downloadableDocs = WIKI_ARCHIVE_ASSET_PATHS.filter(
		(relPath) => relPath.endsWith('.pdf') || relPath.endsWith('.csv')
	);
	assert.equal(downloadableDocs.length, 15);

	for (const relPath of WIKI_ARCHIVE_ASSET_PATHS) {
		const res = await getArchive(/** @type {any} */ ({ params: { path: relPath } }));
		assert.equal(res.status, 200, `Expected HTTP 200 for ${relPath}`);
		assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
		const body = Buffer.from(await res.arrayBuffer());
		assert.ok(body.byteLength > 0, `Expected non-empty payload for ${relPath}`);
	}
});

test('/api/learn/archive/[...path] blocks path traversal probes and unsupported extensions with HTTP 400 or 404', async () => {
	const rejectedProbes = [
		'../package.json',
		'../../package.json',
		'%2e%2e/package.json',
		'complete-streets/../../package.json',
		'..\\package.json',
		'nycc\0.pdf',
		'index.md',
		'education/ride-leadership.md',
		'home.html',
		'alt-text-manifest.json',
		'non-existent-safety-manual.pdf',
		''
	];

	for (const probe of rejectedProbes) {
		const direct = await readWikiArchiveAsset(probe);
		assert.ok(
			direct.status === 400 || direct.status === 404,
			`Expected 400 or 404 for "${probe}", got ${direct.status}`
		);

		const res = await getArchive(/** @type {any} */ ({ params: { path: probe } }));
		assert.ok(
			res.status === 400 || res.status === 404,
			`Expected HTTP 400 or 404 for "${probe}", got ${res.status}`
		);
	}
});

test('/api/media/image resolves learn-media/imports/* and learn-media/optimized/imports/*.webp from local docs/3ftwiki without remote fetches', async () => {
	process.env.PUBLIC_SUPABASE_URL = process.env.PUBLIC_SUPABASE_URL || 'https://supabase.3fp.org';
	process.env.PUBLIC_SUPABASE_ANON_KEY = process.env.PUBLIC_SUPABASE_ANON_KEY || 'anon-test-key';

	const ssrHarness = await createIsolatedSsrViteServer();
	const originalFetch = globalThis.fetch;
	let remoteFetchCalls = 0;

	try {
		const { GET: getMediaImage } = await ssrHarness.vite.ssrLoadModule(
			'/src/routes/api/media/image/+server.js'
		);

		globalThis.fetch = async () => {
			remoteFetchCalls += 1;
			throw new Error('Unexpected remote fetch for local docs/3ftwiki image');
		};

		const sources = [
			'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/learn-media/imports/education/crash_response.png',
			'https://supabase.3fp.org/storage/v1/object/public/learn-media/optimized/imports/education/alert_cyclists_safety.png.webp',
			'https://supabase.3fp.org/storage/v1/object/public/learn-media/imports/social-media/adult_ed_bike_safety_classes_%281080_x_1350_px%29.jpg'
		];

		for (const src of sources) {
			const url = new URL('https://3fp.org/api/media/image');
			url.searchParams.set('src', src);
			url.searchParams.set('width', '640');
			url.searchParams.set('quality', '68');

			const res = await getMediaImage(
				/** @type {any} */ ({
					url,
					getClientAddress: () => '198.51.100.77',
					request: new Request(url)
				})
			);
			assert.equal(res.status, 200, `Expected 200 for ${src}`);
			assert.equal(res.headers.get('content-type'), 'image/webp');
			assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
			const buf = Buffer.from(await res.arrayBuffer());
			assert.equal(buf.subarray(0, 4).toString('ascii'), 'RIFF');
			assert.equal(buf.subarray(8, 12).toString('ascii'), 'WEBP');
		}

		assert.equal(remoteFetchCalls, 0);
	} finally {
		globalThis.fetch = originalFetch;
		await ssrHarness.close();
	}
});

test('Learn runtime URL rewrites convert ride-leadership and crash-response legacy learn-media links and graphics to /api/learn/archive/... with zero DB writes', async () => {
	const rideLeadershipMd = fs.readFileSync(
		path.join(wikiRoot, 'community', 'ride-leadership.md'),
		'utf8'
	);
	const insuranceMd = fs.readFileSync(path.join(wikiRoot, 'community', 'insurance.md'), 'utf8');
	const crashResponseMd = fs.readFileSync(
		path.join(wikiRoot, 'education', 'crash-response.md'),
		'utf8'
	);
	const alertMd = fs.readFileSync(path.join(wikiRoot, 'education', 'ALERT.md'), 'utf8');

	// Simulate post-import legacy Supabase Storage URLs in stored markdown and article rows
	const importedRideLeadershipMd = rideLeadershipMd
		.replace(
			'/nycc.ride_.leader.training.manual.final_.jul12_3.pdf',
			'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/learn-media/imports/nycc.ride_.leader.training.manual.final_.jul12_3.pdf'
		)
		.replace(
			'/marshal-manual-edited-july-2018.pdf',
			'https://supabase.3fp.org/storage/v1/object/public/learn-media/imports/marshal-manual-edited-july-2018.pdf'
		);

	const importedInsuranceMd = insuranceMd
		.replace(
			'/single-line-waiver.pdf',
			'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/learn-media/imports/single-line-waiver.pdf'
		)
		.replace(
			'/multi-line-waiver.pdf',
			'https://supabase.3fp.org/storage/v1/object/public/learn-media/imports/multi-line-waiver.pdf'
		);

	const importedCrashResponseMd = crashResponseMd.replace(
		'/education/crash_response.png',
		'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/learn-media/optimized/imports/education/crash_response.png.webp'
	);

	const rideLeadershipView = await buildLearnArticleView(
		{
			id: 'art-ride-leadership',
			title: 'Ride Leadership',
			slug: 'ride-leadership',
			body_markdown: importedRideLeadershipMd,
			cover_image_url: null
		},
		{
			assets: [
				{
					id: 'asset-nycc',
					file_name: 'nycc.ride_.leader.training.manual.final_.jul12_3.pdf',
					mime_type: 'application/pdf',
					object_path: 'imports/nycc.ride_.leader.training.manual.final_.jul12_3.pdf',
					public_url:
						'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/learn-media/imports/nycc.ride_.leader.training.manual.final_.jul12_3.pdf'
				}
			]
		}
	);

	for (const expectedPdf of [
		'/api/learn/archive/nycc.ride_.leader.training.manual.final_.jul12_3.pdf',
		'/api/learn/archive/marshal-manual-edited-july-2018.pdf'
	]) {
		assert.ok(
			rideLeadershipView.bodyHtml.includes(`href="${expectedPdf}"`),
			`Expected ride-leadership HTML to link to ${expectedPdf}`
		);
	}
	assert.equal(
		rideLeadershipView.assets[0].public_url,
		'/api/learn/archive/nycc.ride_.leader.training.manual.final_.jul12_3.pdf'
	);

	const insuranceHtml = await renderLearnMarkdown(importedInsuranceMd);
	for (const expectedWaiver of [
		'/api/learn/archive/single-line-waiver.pdf',
		'/api/learn/archive/multi-line-waiver.pdf'
	]) {
		assert.ok(
			insuranceHtml.includes(`href="${expectedWaiver}"`),
			`Expected insurance HTML to link to ${expectedWaiver}`
		);
	}

	const alertHtml = await renderLearnMarkdown(alertMd);
	assert.ok(
		alertHtml.includes('src="/api/learn/archive/education/alert_cyclists_safety.png"'),
		'Expected ALERT.md (=300x syntax) to render /api/learn/archive/education/alert_cyclists_safety.png'
	);

	const crashResponseView = await buildLearnArticleView(
		{
			id: 'art-crash-response',
			title: 'Crash Response',
			slug: 'crash-response',
			body_markdown: importedCrashResponseMd,
			cover_image_url:
				'https://supabase.3fp.org/storage/v1/object/public/learn-media/imports/education/crash_response.png'
		},
		{
			assets: [
				{
					id: 'asset-crash-img',
					file_name: 'crash_response.png',
					mime_type: 'image/png',
					alt_text: 'Five-step crash response checklist graphic',
					public_url:
						'https://supabase.3fp.org/storage/v1/object/public/learn-media/imports/education/crash_response.png'
				}
			]
		}
	);

	assert.equal(
		crashResponseView.cover_image_url,
		'/api/learn/archive/education/crash_response.png'
	);
	assert.equal(crashResponseView.coverImageAlt, 'Five-step crash response checklist graphic');
	assert.ok(
		crashResponseView.bodyHtml.includes('src="/api/learn/archive/education/crash_response.png"'),
		'Expected crash-response inline graphic to rewrite to /api/learn/archive/education/crash_response.png'
	);

	// Manual alias check (/support_materials/volunteer-roles-signup-sheet.csv -> elections/volunteer-roles-signup-sheet.csv)
	const aliasHtml = await renderLearnMarkdown(
		'[Volunteer signup](/support_materials/volunteer-roles-signup-sheet.csv)'
	);
	assert.ok(
		aliasHtml.includes('href="/api/learn/archive/elections/volunteer-roles-signup-sheet.csv"')
	);

	// Synthetic non-wiki URLs remain untouched
	assert.equal(
		rewriteLearnWikiArchiveUrl(
			'https://example.supabase.co/storage/v1/object/public/learn-media/checklist.pdf'
		),
		null
	);

	// Card enrichment also rewrites cover_image_url without touching Supabase
	const enrichedCards = await enrichLearnArticleCards(null, [
		{
			id: 'card-1',
			title: 'Tips for Cyclists Safety',
			slug: 'tips-for-cyclists-safety',
			summary: 'Safety overview',
			cover_image_url:
				'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/learn-media/imports/education/alert_cyclists_safety.png'
		}
	]);
	assert.equal(
		enrichedCards[0].cover_image_url,
		toWikiArchiveUrl('education/alert_cyclists_safety.png')
	);
});

test('All 11 TBAG club PDFs in seed-tbag-site.mjs resolve to working metadata.source_url links instead of legacy group-assets storage', () => {
	const seedSource = fs.readFileSync(path.join(repoRoot, 'scripts', 'seed-tbag-site.mjs'), 'utf8');
	const sourceFilesBlockMatch = seedSource.match(/const SOURCE_FILES = \[([\s\S]*?)\n\];/);
	assert.ok(sourceFilesBlockMatch, 'Expected SOURCE_FILES block in scripts/seed-tbag-site.mjs');
	const pdfUrlMatches = Array.from(
		sourceFilesBlockMatch[1].matchAll(/`\$\{SOURCE_ORIGIN\}(\/[^`]+\.pdf)`/gi)
	).map((match) => `https://www.biketempe.org${match[1]}`);

	assert.equal(pdfUrlMatches.length, 11, 'Expected all 11 TBAG PDFs in scripts/seed-tbag-site.mjs');

	const simulatedDbRows = pdfUrlMatches.map((sourceUrl, idx) => ({
		id: `tbag-pdf-${idx + 1}`,
		title: `TBAG PDF ${idx + 1}`,
		asset_kind: 'file',
		bucket_id: 'group-assets',
		mime_type: 'application/pdf',
		file_name: path.basename(new URL(sourceUrl).pathname),
		file_url:
			idx % 2 === 0
				? `https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/group-assets/groups/tbag/files/doc-${idx + 1}.pdf`
				: `https://supabase.3fp.org/storage/v1/object/public/group-assets/groups/tbag/files/doc-${idx + 1}.pdf`,
		sort_order: idx,
		metadata: {
			bucket: 'files',
			source_url: sourceUrl
		}
	}));

	const buckets = groupGroupAssetsByBucket(simulatedDbRows);
	const filesBucket = buckets.find((bucket) => bucket.slug === 'files');
	assert.ok(filesBucket);
	assert.equal(filesBucket.document_assets.length, 11);

	filesBucket.document_assets.forEach((asset, idx) => {
		assert.equal(asset.href, pdfUrlMatches[idx]);
		assert.equal(asset.isUnavailable, false);
		assert.ok(!asset.href.includes('/storage/v1/object/'));
	});
});

test('POST /api/learn/assets maps missing learn-media storage bucket errors to HTTP 503 with an actionable message', async () => {
	const mockSupabase = http.createServer((req, res) => {
		req.resume();
		res.setHeader('content-type', 'application/json');
		if (req.url?.startsWith('/auth/v1/user')) {
			res.statusCode = 200;
			res.end(
				JSON.stringify({
					id: '11111111-1111-4111-8111-111111111111',
					email: 'editor@example.org',
					role: 'authenticated'
				})
			);
			return;
		}
		if (req.url?.startsWith('/storage/v1/object/learn-media/')) {
			res.statusCode = 404;
			res.end(
				JSON.stringify({
					statusCode: '404',
					error: 'Bucket not found',
					message: 'Bucket not found'
				})
			);
			return;
		}
		res.statusCode = 200;
		res.end('[]');
	});

	await new Promise((resolveListen) =>
		mockSupabase.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = mockSupabase.address();
	const mockOrigin =
		address && typeof address !== 'string' ? `http://127.0.0.1:${address.port}` : '';

	const prevPublicUrl = process.env.PUBLIC_SUPABASE_URL;
	const prevSupabaseUrl = process.env.SUPABASE_URL;
	const prevAnonKey = process.env.PUBLIC_SUPABASE_ANON_KEY;
	const prevServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

	process.env.PUBLIC_SUPABASE_URL = mockOrigin;
	process.env.SUPABASE_URL = mockOrigin;
	process.env.PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key';
	process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';

	const ssrHarness = await createIsolatedSsrViteServer();

	try {
		const { POST: postLearnAsset } = await ssrHarness.vite.ssrLoadModule(
			'/src/routes/api/learn/assets/+server.js'
		);

		const formData = new FormData();
		formData.append(
			'files',
			new File([Buffer.from('%PDF-1.4\n%test\n')], 'safety-waiver.pdf', {
				type: 'application/pdf'
			})
		);

		const req = new Request('https://3fp.org/api/learn/assets', {
			method: 'POST',
			headers: { origin: 'https://3fp.org' },
			body: formData
		});

		const res = await postLearnAsset(
			/** @type {any} */ ({
				request: req,
				url: new URL('https://3fp.org/api/learn/assets'),
				getClientAddress: () => '198.51.100.88',
				cookies: {
					get: (name) => (name === 'sb_session' ? JSON.stringify({ access_token: 'tok' }) : null),
					getAll: () => [{ name: 'sb_session', value: JSON.stringify({ access_token: 'tok' }) }],
					set: () => {},
					delete: () => {}
				}
			})
		);

		assert.equal(res.status, 503);
		const payload = await res.json();
		assert.match(payload.error, /learn-media storage bucket is not provisioned/i);
	} finally {
		await ssrHarness.close();
		await new Promise((resolveClose) => mockSupabase.close(() => resolveClose(undefined)));
		if (prevPublicUrl === undefined) delete process.env.PUBLIC_SUPABASE_URL;
		else process.env.PUBLIC_SUPABASE_URL = prevPublicUrl;
		if (prevSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
		else process.env.SUPABASE_URL = prevSupabaseUrl;
		if (prevAnonKey === undefined) delete process.env.PUBLIC_SUPABASE_ANON_KEY;
		else process.env.PUBLIC_SUPABASE_ANON_KEY = prevAnonKey;
		if (prevServiceKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
		else process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceKey;
	}
});

test('Public Svelte surfaces wire watchImageError and style unavailable file rows and collapsed Learn headers with 0px corners', () => {
	const watchImageTargets = [
		'src/routes/+page.svelte',
		'src/routes/ride/[slug]/+page.svelte',
		'src/routes/learn/[slug]/+page.svelte',
		'src/routes/learn/category/[slug]/+page.svelte',
		'src/routes/learn/+page.svelte',
		'src/routes/[siteSlug]/gallery/+page.svelte',
		'src/lib/components/microsites/MicrositeGalleryLightbox.svelte'
	];

	for (const relativeFile of watchImageTargets) {
		const source = fs.readFileSync(path.join(repoRoot, relativeFile), 'utf8');
		assert.match(source, /\bwatchImageError\b/, `Expected ${relativeFile} to wire watchImageError`);
	}

	const unavailableRowTargets = [
		'src/routes/[siteSlug]/assets/+page.svelte',
		'src/routes/groups/[slug]/assets/+page.svelte',
		'src/lib/components/groups/GroupAssetShowcase.svelte'
	];

	for (const relativeFile of unavailableRowTargets) {
		const source = fs.readFileSync(path.join(repoRoot, relativeFile), 'utf8');
		assert.match(
			source,
			/\basset\.isUnavailable\b/,
			`Expected ${relativeFile} to handle asset.isUnavailable`
		);
		assert.match(
			source,
			/aria-disabled="true"/,
			`Expected ${relativeFile} to mark unavailable file rows aria-disabled="true"`
		);
		assert.match(
			source,
			/\brounded-none\b|border-radius:\s*0\b/,
			`Expected ${relativeFile} to enforce 0px corners on unavailable rows`
		);
	}

	const learnSlugSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/learn/[slug]/+page.svelte'),
		'utf8'
	);
	assert.match(
		learnSlugSource,
		/grid-cols-\[minmax\(0,1fr\)_2\.5rem\]/,
		'Expected collapsed Learn article header to dock the 3FT ruler strip flush right'
	);
});

test("HTML entity decoding resolves kid's_bikes_donation_drive.jpg and ampersand archive paths across markdown, client, and server resolvers", async () => {
	assert.equal(
		decodeHtmlAttributeEntities(
			'kid&#39;s &amp; &#x27;friends&#x27; &quot;bike&quot; &lt;&gt; &apos;drive&apos;'
		),
		"kid's & 'friends' \"bike\" <> 'drive'"
	);
	assert.equal(
		decodeHtmlAttributeEntities('&amp;#39;single-pass&amp;apos;'),
		'&#39;single-pass&apos;',
		'Expected single-pass entity decoding without double-decoding escaped entities'
	);

	const entityUrls = [
		'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/learn-media/imports/social-media/kid&#39;s_bikes_donation_drive.jpg',
		'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/learn-media/imports/social-media/kid&#x27;s_bikes_donation_drive.jpg',
		'/social-media/kid&apos;s_bikes_donation_drive.jpg'
	];

	for (const encodedUrl of entityUrls) {
		assert.equal(
			resolveWikiArchiveRelativePath(encodedUrl),
			"social-media/kid's_bikes_donation_drive.jpg",
			`Expected ${encodedUrl} to resolve without fragment truncation`
		);
		assert.equal(
			rewriteLearnWikiArchiveUrl(encodedUrl),
			"/api/learn/archive/social-media/kid's_bikes_donation_drive.jpg".replace(
				"'",
				encodeURIComponent("'")
			)
		);
	}

	const localKidsPoster = await readLocalLearnMediaImageSource(
		'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/learn-media/imports/social-media/kid&#39;s_bikes_donation_drive.jpg'
	);
	assert.ok(localKidsPoster, 'Expected server readLocalLearnMediaImageSource to decode &#39;');
	assert.equal(localKidsPoster.contentType, 'image/jpeg');
	assert.equal(localKidsPoster.relativePath, "social-media/kid's_bikes_donation_drive.jpg");
	assert.ok(localKidsPoster.buffer.byteLength > 1000);

	const localAmpStory = await readLocalLearnMediaImageSource(
		'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/learn-media/imports/stories/10_&amp;_maple1.jpg'
	);
	assert.ok(localAmpStory, 'Expected server readLocalLearnMediaImageSource to decode &amp;');
	assert.equal(localAmpStory.relativePath, 'stories/10_&_maple1.jpg');

	const volunteersMarkdown = fs.readFileSync(
		path.join(wikiRoot, 'community', 'volunteers.md'),
		'utf8'
	);
	const volunteersHtml = await renderLearnMarkdown(volunteersMarkdown);
	const expectedKidsArchiveUrl = toWikiArchiveUrl("social-media/kid's_bikes_donation_drive.jpg");
	assert.equal(
		expectedKidsArchiveUrl,
		"/api/learn/archive/social-media/kid's_bikes_donation_drive.jpg"
	);
	assert.ok(
		volunteersHtml.includes(expectedKidsArchiveUrl),
		`Expected volunteers.md rendered HTML to contain ${expectedKidsArchiveUrl}`
	);
	assert.ok(
		!volunteersHtml.includes('/social-media/kid"'),
		'Expected zero truncated /social-media/kid image URLs'
	);

	const archiveResponse = await getArchive(
		/** @type {any} */ ({
			params: { path: "social-media/kid's_bikes_donation_drive.jpg" }
		})
	);
	assert.equal(archiveResponse.status, 200);
	assert.equal(archiveResponse.headers.get('content-type'), 'image/jpeg');
});

test('enrichLearnArticleCards and buildLearnArticleView cache learn-media availability and strip retired *.supabase.co or unprovisioned covers while keeping archive covers', async () => {
	resetLearnMediaBucketCacheForTests();
	let getBucketCalls = 0;
	let createBucketCalls = 0;
	let bucketActive = false;

	const mockStorageSupabase = {
		from() {
			return {
				select() {
					return {
						in: async () => ({ data: [], error: null })
					};
				}
			};
		},
		storage: {
			async getBucket(bucketId) {
				assert.equal(bucketId, 'learn-media');
				getBucketCalls += 1;
				if (bucketActive) {
					return { data: { id: 'learn-media', name: 'learn-media', public: true }, error: null };
				}
				return { data: null, error: { message: 'Bucket not found', statusCode: '404' } };
			},
			async createBucket() {
				createBucketCalls += 1;
				throw new Error('createBucket must never be called at runtime');
			}
		}
	};

	const deadSupabaseSlugs = [
		'advocacy-meeting',
		'volunteers',
		'family-outreach',
		'victim-resource'
	];

	const rawCards = [
		...deadSupabaseSlugs.map((slug, idx) => ({
			id: `dead-${idx + 1}`,
			slug,
			title: slug,
			summary: `Guide for ${slug}`,
			cover_image_url: `https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/learn-media/covers/${slug}.jpg`
		})),
		{
			id: 'unprovisioned-selfhosted',
			slug: 'selfhosted-cover',
			title: 'Self-hosted Cover Guide',
			summary: 'Uses self-hosted learn-media bucket.',
			cover_image_url:
				'https://supabase.3fp.org/storage/v1/object/public/learn-media/covers/selfhosted.jpg'
		},
		{
			id: 'archive-cover',
			slug: 'crash-response',
			title: 'Crash Response',
			summary: 'Archive-backed cover.',
			cover_image_url:
				'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/learn-media/imports/education/crash_response.png'
		}
	];

	const enrichedWhenMissing = await enrichLearnArticleCards(mockStorageSupabase, rawCards);
	assert.equal(getBucketCalls, 1, 'Expected getBucket probe on initial card enrichment');
	assert.equal(createBucketCalls, 0, 'Expected zero runtime createBucket calls');

	for (let i = 0; i < deadSupabaseSlugs.length; i += 1) {
		assert.equal(
			enrichedWhenMissing[i].cover_image_url,
			null,
			`Expected retired *.supabase.co cover for ${deadSupabaseSlugs[i]} to strip to null`
		);
	}
	assert.equal(
		enrichedWhenMissing[4].cover_image_url,
		null,
		'Expected unprovisioned learn-media cover on self-hosted storage to strip to null'
	);
	assert.equal(
		enrichedWhenMissing[5].cover_image_url,
		'/api/learn/archive/education/crash_response.png',
		'Expected valid docs/3ftwiki archive cover to remain intact'
	);

	// Subsequent article detail view within TTL reuses cached bucket availability without extra getBucket calls
	const detailWhenMissing = await buildLearnArticleView(
		{
			id: 'art-volunteers',
			slug: 'volunteers',
			title: 'Volunteers',
			summary: 'Recruiting and supporting bike event volunteers.',
			body_markdown: '## Volunteer Onboarding\n\nWelcome!',
			cover_image_url:
				'https://supabase.3fp.org/storage/v1/object/public/learn-media/covers/volunteers.jpg'
		},
		{
			supabase: mockStorageSupabase,
			revisions: [
				{
					id: 'rev-1',
					revision_number: 1,
					cover_image_url:
						'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/learn-media/covers/old.jpg',
					created_by_user_id: 'u-1'
				}
			]
		}
	);
	assert.equal(getBucketCalls, 1, 'Expected cached bucket availability to avoid duplicate probe');
	assert.equal(detailWhenMissing.cover_image_url, null);
	assert.equal(detailWhenMissing.revisions[0].cover_image_url, null);

	// Flip bucket to active and verify automatic restoration for self-hosted learn-media covers
	bucketActive = true;
	resetLearnMediaBucketCacheForTests();
	assert.equal(await isLearnMediaBucketAvailable({ supabase: mockStorageSupabase }), true);
	assert.equal(getBucketCalls, 2);

	const enrichedWhenActive = await enrichLearnArticleCards(mockStorageSupabase, rawCards);
	assert.equal(
		enrichedWhenActive[0].cover_image_url,
		null,
		'Retired *.supabase.co host covers must still strip to null even when self-hosted bucket is active'
	);
	assert.equal(
		enrichedWhenActive[4].cover_image_url,
		'https://supabase.3fp.org/storage/v1/object/public/learn-media/covers/selfhosted.jpg',
		'Active self-hosted learn-media cover must automatically restore once bucket exists'
	);
	assert.equal(
		enrichedWhenActive[5].cover_image_url,
		'/api/learn/archive/education/crash_response.png'
	);
	assert.equal(createBucketCalls, 0);
});

test('loadLearnEditorOptions returns learnMediaAvailable and archiveAssets, and POST /api/ai/generate-image returns HTTP 503 before synthesis when learn-media is absent', async () => {
	resetLearnMediaBucketCacheForTests();
	let bucketProvisioned = false;
	const recordedRequests = [];

	const mockSupabase = http.createServer((req, res) => {
		req.resume();
		recordedRequests.push(`${req.method} ${req.url}`);
		res.setHeader('content-type', 'application/json');

		if (req.url?.startsWith('/auth/v1/user')) {
			res.statusCode = 200;
			res.end(
				JSON.stringify({
					id: '22222222-2222-4222-8222-222222222222',
					email: 'author@example.org',
					role: 'authenticated'
				})
			);
			return;
		}
		if (req.url === '/storage/v1/bucket/learn-media') {
			if (!bucketProvisioned) {
				res.statusCode = 404;
				res.end(
					JSON.stringify({
						statusCode: '404',
						error: 'Bucket not found',
						message: 'Bucket not found'
					})
				);
				return;
			}
			res.statusCode = 200;
			res.end(JSON.stringify({ id: 'learn-media', name: 'learn-media', public: true }));
			return;
		}
		res.statusCode = 200;
		res.end('[]');
	});

	await new Promise((resolveListen) =>
		mockSupabase.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = mockSupabase.address();
	const mockOrigin =
		address && typeof address !== 'string' ? `http://127.0.0.1:${address.port}` : '';

	const prevPublicUrl = process.env.PUBLIC_SUPABASE_URL;
	const prevSupabaseUrl = process.env.SUPABASE_URL;
	const prevAnonKey = process.env.PUBLIC_SUPABASE_ANON_KEY;
	const prevServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
	const prevOpenAiKey = process.env.OPENAI_API_KEY;
	const prevGeminiKey = process.env.GEMINI_API_KEY;

	process.env.PUBLIC_SUPABASE_URL = mockOrigin;
	process.env.SUPABASE_URL = mockOrigin;
	process.env.PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key';
	process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
	process.env.OPENAI_API_KEY = 'test-openai-key';
	process.env.GEMINI_API_KEY = 'test-gemini-key';

	const origFetch = globalThis.fetch;
	/** @type {string[]} */
	const externalAiCalls = [];
	globalThis.fetch = async (input, init) => {
		const reqUrl =
			typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		if (!reqUrl.startsWith(mockOrigin)) {
			externalAiCalls.push(reqUrl);
			throw new Error(`Unexpected external AI call while learn-media is absent: ${reqUrl}`);
		}
		return origFetch(input, init);
	};

	const ssrHarness = await createIsolatedSsrViteServer();

	try {
		const { loadLearnEditorOptions } = await ssrHarness.vite.ssrLoadModule(
			'/src/lib/server/learnEditor.js'
		);
		const { resetLearnMediaBucketCacheForTests: resetSsrBucketCache } =
			await ssrHarness.vite.ssrLoadModule('/src/lib/server/learnMediaStorage.js');
		const { createRequestSupabaseClient } = await ssrHarness.vite.ssrLoadModule(
			'/src/lib/server/supabaseClient.js'
		);
		const { POST: postGenerateImage } = await ssrHarness.vite.ssrLoadModule(
			'/src/routes/api/ai/generate-image/+server.js'
		);

		const reqSupabase = createRequestSupabaseClient('tok');
		const optionsWhenMissing = await loadLearnEditorOptions(
			reqSupabase,
			'22222222-2222-4222-8222-222222222222'
		);
		assert.equal(optionsWhenMissing.learnMediaAvailable, false);
		assert.ok(Array.isArray(optionsWhenMissing.archiveAssets));
		assert.equal(optionsWhenMissing.archiveAssets.length, WIKI_ARCHIVE_ASSET_PATHS.length);
		const kidsPosterAsset = optionsWhenMissing.archiveAssets.find(
			(asset) => asset.source_path === "social-media/kid's_bikes_donation_drive.jpg"
		);
		assert.ok(kidsPosterAsset, "Expected kid's_bikes_donation_drive.jpg in archiveAssets");
		assert.equal(
			kidsPosterAsset.url,
			"/api/learn/archive/social-media/kid's_bikes_donation_drive.jpg"
		);
		assert.ok(
			kidsPosterAsset.altText.length > 10,
			'Expected reviewed alt text populated on archive image asset'
		);

		// Verify POST /api/ai/generate-image returns 503 for target='learn' BEFORE requireAiModel / synthesis
		const genReq = new Request('https://3fp.org/api/ai/generate-image', {
			method: 'POST',
			headers: {
				origin: 'https://3fp.org',
				'content-type': 'application/json'
			},
			body: JSON.stringify({
				target: 'learn',
				styleId: 'quiet_gouache',
				aspectRatio: '16:9',
				prompt: 'Cyclists riding together along a tree-lined street',
				context: { title: 'Volunteers' }
			})
		});

		const genRes = await postGenerateImage(
			/** @type {any} */ ({
				request: genReq,
				url: new URL('https://3fp.org/api/ai/generate-image'),
				locals: {},
				getClientAddress: () => '198.51.100.99',
				cookies: {
					get: (name) => (name === 'sb_session' ? JSON.stringify({ access_token: 'tok' }) : null),
					getAll: () => [{ name: 'sb_session', value: JSON.stringify({ access_token: 'tok' }) }],
					set: () => {},
					delete: () => {}
				}
			})
		);

		assert.equal(genRes.status, 503);
		const genPayload = await genRes.json();
		assert.match(genPayload.error, /Learn media storage is currently unprovisioned/i);
		assert.deepEqual(
			externalAiCalls,
			[],
			'Expected zero prompt optimization or image synthesis calls when learn-media is absent'
		);
		assert.ok(
			!recordedRequests.some((entry) => entry.startsWith('POST /storage/v1/bucket')),
			'Expected zero bucket creation requests'
		);

		// Provision bucket and verify loadLearnEditorOptions flips learnMediaAvailable to true
		bucketProvisioned = true;
		resetSsrBucketCache();
		const optionsWhenActive = await loadLearnEditorOptions(
			reqSupabase,
			'22222222-2222-4222-8222-222222222222'
		);
		assert.equal(optionsWhenActive.learnMediaAvailable, true);
		assert.equal(listWikiArchiveEditorAssets().length, WIKI_ARCHIVE_ASSET_PATHS.length);
	} finally {
		globalThis.fetch = origFetch;
		await ssrHarness.close();
		await new Promise((resolveClose) => mockSupabase.close(() => resolveClose(undefined)));
		if (prevPublicUrl === undefined) delete process.env.PUBLIC_SUPABASE_URL;
		else process.env.PUBLIC_SUPABASE_URL = prevPublicUrl;
		if (prevSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
		else process.env.SUPABASE_URL = prevSupabaseUrl;
		if (prevAnonKey === undefined) delete process.env.PUBLIC_SUPABASE_ANON_KEY;
		else process.env.PUBLIC_SUPABASE_ANON_KEY = prevAnonKey;
		if (prevServiceKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
		else process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceKey;
		if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
		else process.env.OPENAI_API_KEY = prevOpenAiKey;
		if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
		else process.env.GEMINI_API_KEY = prevGeminiKey;
	}
});
