import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env/private' || specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const SUPABASE_SERVICE_ROLE_KEY = "service-role-key"; export const META_APP_ID = "meta-app-id"; export const META_APP_SECRET = "meta-app-secret"; export const META_INSTAGRAM_APP_ID = "ig-app-id"; export const META_INSTAGRAM_APP_SECRET = "ig-app-secret"; export const META_GRAPH_API_VERSION = "v25.0"; export const META_OAUTH_VERSION = "v21.0";'
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			return nextResolve(
				pathToFileURL(path.resolve('src/lib', `${specifier.slice(5)}.js`)).href,
				context
			);
		}
		return nextResolve(specifier, context);
	}
});

const {
	cleanSocialText,
	isSocialPublishDebugEnabled,
	logSocialPublishDebug,
	SOCIAL_SCHEDULING_INTERVAL_MINUTES
} = await import('./social/types.js');
const {
	GROUP_SOCIAL_ALLOWED_MIME_TYPES,
	GROUP_SOCIAL_MAX_FILE_BYTES,
	GROUP_SOCIAL_MAX_FILES,
	GROUP_SOCIAL_MEDIA_BUCKET,
	extractMediaUrls,
	isManagedSocialMediaUrl,
	normalizeMediaList,
	uploadGroupSocialMediaFiles
} = await import('./social/media.js');
const { deriveSourcePostFromComment, hydrateGroupSocialComments } =
	await import('./social/comments.js');
const { extractFacebookPostImage } = await import('./social/meta/normalize.js');
const { callMetaApi, parseMetaJsonResponse, resolveFacebookPageAccessToken } =
	await import('./social/meta/client.js');
const { fetchFacebookComments, replyToConnectedComment } =
	await import('./social/meta/comments.js');
const { publishGroupSocialPostToPlatform } = await import('./social/meta/publish.js');
const { exchangeForLongLivedMetaToken, exchangeMetaCodeForToken, refreshLongLivedInstagramToken } =
	await import('./social/meta/oauth.js');
const { publishSingleGroupSocialPost } = await import('./social/publish.js');

const socialDashboardRoute = await import('../../routes/api/groups/[slug]/social/+server.js');
const socialAssetsRoute = await import('../../routes/api/groups/[slug]/social/assets/+server.js');
const socialLibraryRoute = await import('../../routes/api/groups/[slug]/social/library/+server.js');
const socialLibraryItemRoute =
	await import('../../routes/api/groups/[slug]/social/library/[itemId]/+server.js');
const socialCommentsRoute =
	await import('../../routes/api/groups/[slug]/social/comments/+server.js');
const socialPostsRoute = await import('../../routes/api/groups/[slug]/social/posts/+server.js');

const TINY_JPEG_BYTES = await sharp({
	create: {
		width: 2,
		height: 2,
		channels: 3,
		background: { r: 30, g: 120, b: 200 }
	}
})
	.jpeg()
	.toBuffer();

/**
 * @param {any} payload
 * @param {number} [status]
 * @param {Record<string, string>} [extraHeaders]
 */
function jsonFetchResponse(payload, status = 200, extraHeaders = {}) {
	return new Response(JSON.stringify(payload), {
		status,
		headers: {
			'content-type': 'application/json',
			...extraHeaders
		}
	});
}

function notFoundObjectResponse() {
	return jsonFetchResponse(
		{
			code: 'PGRST116',
			details: 'The result contains 0 rows',
			hint: null,
			message: 'JSON object requested, multiple (or no) rows returned'
		},
		406
	);
}

/**
 * @param {string} [jwt]
 */
function createAuthCookies(jwt = 'valid-jwt') {
	return {
		get(/** @type {string} */ name) {
			return name === 'sb_session' ? JSON.stringify({ access_token: jwt }) : null;
		}
	};
}

function createUnauthCookies() {
	return {
		get() {
			return null;
		}
	};
}

test('cleanSocialText, isSocialPublishDebugEnabled, and logSocialPublishDebug handle trimming, truncation, and env flags', (t) => {
	assert.equal(cleanSocialText(null), '');
	assert.equal(cleanSocialText(undefined), '');
	assert.equal(cleanSocialText('  hello world  '), 'hello world');
	assert.equal(cleanSocialText('  abcdef  ', 4), 'abcd');
	assert.equal(cleanSocialText(42), '42');

	for (const enabledVal of ['1', 'true', 'TRUE', ' yes ', 'On']) {
		assert.equal(isSocialPublishDebugEnabled({ SOCIAL_PUBLISH_DEBUG: enabledVal }), true);
	}
	for (const disabledVal of ['', '0', 'false', 'no', 'off', undefined]) {
		assert.equal(isSocialPublishDebugEnabled({ SOCIAL_PUBLISH_DEBUG: disabledVal }), false);
	}

	/** @type {any[][]} */
	const customLogged = [];
	logSocialPublishDebug(
		'debug_disabled',
		{ ok: false },
		{
			env: { SOCIAL_PUBLISH_DEBUG: '0' },
			logger: (...args) => customLogged.push(args)
		}
	);
	assert.equal(customLogged.length, 0);

	logSocialPublishDebug(
		'debug_enabled',
		{ step: 1 },
		{
			env: { SOCIAL_PUBLISH_DEBUG: 'true' },
			logger: (...args) => customLogged.push(args)
		}
	);
	assert.deepEqual(customLogged, [['debug_enabled', { step: 1 }]]);

	const prevDebug = process.env.SOCIAL_PUBLISH_DEBUG;
	/** @type {any[][]} */
	const consoleLogged = [];
	t.mock.method(console, 'info', (...args) => {
		consoleLogged.push(args);
	});
	try {
		process.env.SOCIAL_PUBLISH_DEBUG = '1';
		logSocialPublishDebug('process_env_event', { platform: 'instagram' });
		assert.deepEqual(consoleLogged, [['process_env_event', { platform: 'instagram' }]]);

		delete process.env.SOCIAL_PUBLISH_DEBUG;
		logSocialPublishDebug('process_env_silent', { platform: 'facebook' });
		assert.equal(consoleLogged.length, 1);
	} finally {
		if (prevDebug === undefined) delete process.env.SOCIAL_PUBLISH_DEBUG;
		else process.env.SOCIAL_PUBLISH_DEBUG = prevDebug;
	}
});

test('uploadGroupSocialMediaFiles enforces option validation, 400 responses vs thrown errors, canonical filenames, and content_hash', async () => {
	assert.equal(GROUP_SOCIAL_MEDIA_BUCKET, 'group-social-media');
	assert.equal(GROUP_SOCIAL_MAX_FILES, 8);
	assert.equal(GROUP_SOCIAL_MAX_FILE_BYTES, 15 * 1024 * 1024);
	assert.deepEqual(Array.from(GROUP_SOCIAL_ALLOWED_MIME_TYPES), [
		'image/jpeg',
		'image/png',
		'image/webp',
		'image/gif'
	]);

	await assert.rejects(
		() =>
			uploadGroupSocialMediaFiles({}, [], {
				errorMode: /** @type {any} */ ('invalid')
			}),
		/errorMode/
	);
	await assert.rejects(
		() =>
			uploadGroupSocialMediaFiles({}, [], {
				allowEmpty: /** @type {any} */ ('yes')
			}),
		/allowEmpty/
	);

	// Empty files: response mode vs allowEmpty vs throw mode
	{
		const emptyResResult = await uploadGroupSocialMediaFiles({}, [], {
			allowEmpty: false,
			errorMode: 'response'
		});
		assert.equal(emptyResResult.ok, false);
		assert.equal(emptyResResult.response?.status, 400);
		assert.deepEqual(await emptyResResult.response?.json(), {
			error: 'No images were provided.'
		});

		const allowedEmpty = await uploadGroupSocialMediaFiles({}, ['not-a-file'], {
			allowEmpty: true,
			errorMode: 'throw'
		});
		assert.deepEqual(allowedEmpty, { ok: true, files: [], response: null });

		await assert.rejects(
			() =>
				uploadGroupSocialMediaFiles({}, [], {
					allowEmpty: false,
					errorMode: 'throw'
				}),
			/No images were provided\./
		);
	}

	// Too many files (> 8): response mode vs throw mode
	{
		const nineFiles = Array.from(
			{ length: 9 },
			(_, idx) => new File(['img'], `photo-${idx}.jpg`, { type: 'image/jpeg' })
		);
		const resMode = await uploadGroupSocialMediaFiles({}, nineFiles, {
			errorMode: 'response'
		});
		assert.equal(resMode.ok, false);
		assert.equal(resMode.response?.status, 400);
		assert.deepEqual(await resMode.response?.json(), {
			error: 'You can upload up to 8 files at once.'
		});

		await assert.rejects(
			() => uploadGroupSocialMediaFiles({}, nineFiles, { errorMode: 'throw' }),
			/You can upload up to 8 files at once\./
		);
	}

	// Unsupported MIME type and > 15 MB size
	{
		const pdfFile = new File(['%PDF'], 'flyer.pdf', { type: 'application/pdf' });
		const badTypeRes = await uploadGroupSocialMediaFiles({}, [pdfFile], { errorMode: 'response' });
		assert.equal(badTypeRes.ok, false);
		assert.equal(badTypeRes.response?.status, 400);
		assert.deepEqual(await badTypeRes.response?.json(), {
			error: 'Unsupported file type: application/pdf'
		});
		await assert.rejects(
			() => uploadGroupSocialMediaFiles({}, [pdfFile], { errorMode: 'throw' }),
			/Unsupported file type: application\/pdf/
		);

		const oversizeFile = new File([new Uint8Array(GROUP_SOCIAL_MAX_FILE_BYTES + 1)], 'huge.png', {
			type: 'image/png'
		});
		const bigRes = await uploadGroupSocialMediaFiles({}, [oversizeFile], { errorMode: 'response' });
		assert.equal(bigRes.ok, false);
		assert.equal(bigRes.response?.status, 400);
		assert.deepEqual(await bigRes.response?.json(), {
			error: 'huge.png exceeds the 15 MB upload limit.'
		});
		await assert.rejects(
			() => uploadGroupSocialMediaFiles({}, [oversizeFile], { errorMode: 'throw' }),
			/huge\.png exceeds the 15 MB upload limit\./
		);
	}

	// Canonical filename + content_hash vs original filename without content_hash + missing URL filtering
	{
		const f1 = new File(['alpha'], 'local-1.jpg', { type: 'image/jpeg' });
		const f2 = new File(['beta'], 'local-2.webp', { type: 'image/webp' });

		const assetsStyle = await uploadGroupSocialMediaFiles(
			{ mock: true },
			[f1, f2],
			{
				allowEmpty: false,
				errorMode: 'response',
				useCanonicalFileName: true,
				includeContentHash: true
			},
			{
				async uploadCanonicalMediaAsset({ fileName }) {
					if (fileName === 'local-2.webp') {
						return { url: '' };
					}
					return {
						url: 'https://example.supabase.co/storage/v1/object/public/group-social-media/canonical/social/ab/hash1.jpg',
						file_name: 'canonical-ride.jpg',
						mime_type: 'image/jpeg',
						size_bytes: 1234,
						object_path: 'canonical/social/ab/hash1.jpg',
						content_hash: 'hash1'
					};
				}
			}
		);
		assert.equal(assetsStyle.ok, true);
		assert.deepEqual(assetsStyle.files, [
			{
				url: 'https://example.supabase.co/storage/v1/object/public/group-social-media/canonical/social/ab/hash1.jpg',
				file_name: 'canonical-ride.jpg',
				mime_type: 'image/jpeg',
				size_bytes: 1234,
				object_path: 'canonical/social/ab/hash1.jpg',
				bucket: 'group-social-media',
				content_hash: 'hash1'
			}
		]);

		const libraryStyle = await uploadGroupSocialMediaFiles(
			{ mock: true },
			[f1],
			{
				allowEmpty: true,
				errorMode: 'throw',
				useCanonicalFileName: false,
				includeContentHash: false
			},
			{
				async uploadCanonicalMediaAsset() {
					return {
						url: 'https://example.supabase.co/storage/v1/object/public/group-social-media/canonical/social/ab/hash1.jpg',
						file_name: 'canonical-ride.jpg',
						mime_type: 'image/jpeg',
						size_bytes: 1234,
						object_path: 'canonical/social/ab/hash1.jpg',
						content_hash: 'hash1'
					};
				}
			}
		);
		assert.equal(libraryStyle.ok, true);
		assert.deepEqual(libraryStyle.files, [
			{
				url: 'https://example.supabase.co/storage/v1/object/public/group-social-media/canonical/social/ab/hash1.jpg',
				file_name: 'local-1.jpg',
				mime_type: 'image/jpeg',
				size_bytes: 1234,
				object_path: 'canonical/social/ab/hash1.jpg',
				bucket: 'group-social-media'
			}
		]);
		assert.equal(Object.hasOwn(libraryStyle.files[0], 'content_hash'), false);
	}
});

test('assets/+server.js and library/+server.js preserve HTTP 400 vs 500 error contracts, canonical filenames, and content_hash end-to-end', async (t) => {
	/** @type {any[][]} */
	const loggedErrors = [];
	t.mock.method(console, 'error', (...args) => {
		loggedErrors.push(args);
	});

	/** @type {Array<Record<string, any>>} */
	const createdLibraryRows = [];

	t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
		const reqUrl = new URL(
			typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
		);
		const method = (
			init.method ||
			(typeof input === 'object' && 'method' in input && input.method) ||
			'GET'
		).toUpperCase();
		const headers = new Headers(
			init.headers || (typeof input === 'object' && 'headers' in input ? input.headers : undefined)
		);
		const expectsSingleObject = (headers.get('accept') || '').includes(
			'application/vnd.pgrst.object+json'
		);
		const rowOrMaybeArray = (/** @type {any} */ row) =>
			expectsSingleObject
				? row
					? jsonFetchResponse(row)
					: notFoundObjectResponse()
				: jsonFetchResponse(row ? [row] : []);

		if (reqUrl.pathname === '/auth/v1/user') {
			return jsonFetchResponse({ id: 'manager-upload-1', email: 'manager@3fp.org' });
		}
		if (reqUrl.pathname === '/rest/v1/profiles') {
			return rowOrMaybeArray({ admin: false });
		}
		if (reqUrl.pathname === '/rest/v1/groups') {
			return reqUrl.searchParams.get('slug') === 'eq.phx-riders'
				? rowOrMaybeArray({ id: 'group-42', slug: 'phx-riders', name: 'PHX Riders' })
				: rowOrMaybeArray(null);
		}
		if (reqUrl.pathname === '/rest/v1/group_members') {
			if (method === 'HEAD') {
				return new Response(null, { status: 200, headers: { 'content-range': '0-0/1' } });
			}
			return jsonFetchResponse([{ user_id: 'manager-upload-1' }]);
		}
		if (reqUrl.pathname === '/rest/v1/media_assets') {
			if (method === 'GET') {
				return rowOrMaybeArray({
					id: 'asset-existing-1',
					bucket_id: 'group-social-media',
					object_path: 'canonical/social/aa/deduped.jpg',
					public_url:
						'https://example.supabase.co/storage/v1/object/public/group-social-media/canonical/social/aa/deduped.jpg',
					content_hash: 'deduped-hash-123',
					file_name: 'canonical-stored.jpg',
					mime_type: 'image/jpeg',
					size_bytes: 512
				});
			}
			if (method === 'PATCH') {
				return jsonFetchResponse({
					id: 'asset-existing-1',
					bucket_id: 'group-social-media',
					object_path: 'canonical/social/aa/deduped.jpg',
					public_url:
						'https://example.supabase.co/storage/v1/object/public/group-social-media/canonical/social/aa/deduped.jpg',
					content_hash: 'deduped-hash-123',
					file_name: 'canonical-stored.jpg',
					mime_type: 'image/jpeg',
					size_bytes: 512
				});
			}
		}
		if (reqUrl.pathname === '/rest/v1/group_social_content_library') {
			if (method === 'POST') {
				const inserted = {
					id: `lib-${createdLibraryRows.length + 1}`,
					...(typeof init.body === 'string' ? JSON.parse(init.body) : {})
				};
				createdLibraryRows.push(inserted);
				return jsonFetchResponse(inserted, 201);
			}
			if (method === 'GET') {
				return jsonFetchResponse(createdLibraryRows);
			}
		}
		if (reqUrl.pathname === '/rest/v1/group_social_posts') {
			return jsonFetchResponse([
				{
					id: 'post-1',
					content_library_item_id: 'lib-1',
					status: 'published'
				}
			]);
		}

		throw new Error(`Unexpected fetch in upload route test: ${method} ${reqUrl.href}`);
	});

	// Unauthenticated 401 guards via authorizeGroupSocialManager
	for (const routeCall of [
		() =>
			socialAssetsRoute.POST(
				/** @type {any} */ ({
					cookies: createUnauthCookies(),
					params: { slug: 'phx-riders' },
					request: new Request('https://3fp.org/api/groups/phx-riders/social/assets', {
						method: 'POST',
						body: new FormData()
					})
				})
			),
		() =>
			socialLibraryRoute.GET(
				/** @type {any} */ ({
					cookies: createUnauthCookies(),
					params: { slug: 'phx-riders' },
					url: new URL('https://3fp.org/api/groups/phx-riders/social/library')
				})
			),
		() =>
			socialLibraryRoute.POST(
				/** @type {any} */ ({
					cookies: createUnauthCookies(),
					params: { slug: 'phx-riders' },
					request: new Request('https://3fp.org/api/groups/phx-riders/social/library', {
						method: 'POST',
						body: new FormData()
					})
				})
			)
	]) {
		const res = await routeCall();
		assert.equal(res.status, 401);
		assert.deepEqual(await res.json(), { error: 'Authentication required.' });
	}

	const authCookies = createAuthCookies();

	// assets/+server.js: empty -> 400, bad MIME -> 400, valid -> 200 with canonical file_name & content_hash
	{
		const emptyRes = await socialAssetsRoute.POST(
			/** @type {any} */ ({
				cookies: authCookies,
				params: { slug: 'phx-riders' },
				request: new Request('https://3fp.org/api/groups/phx-riders/social/assets', {
					method: 'POST',
					body: new FormData()
				})
			})
		);
		assert.equal(emptyRes.status, 400);
		assert.deepEqual(await emptyRes.json(), { error: 'No images were provided.' });

		const badForm = new FormData();
		badForm.append('files', new File(['plain'], 'notes.txt', { type: 'text/plain' }));
		const badRes = await socialAssetsRoute.POST(
			/** @type {any} */ ({
				cookies: authCookies,
				params: { slug: 'phx-riders' },
				request: new Request('https://3fp.org/api/groups/phx-riders/social/assets', {
					method: 'POST',
					body: badForm
				})
			})
		);
		assert.equal(badRes.status, 400);
		assert.deepEqual(await badRes.json(), { error: 'Unsupported file type: text/plain' });

		const okForm = new FormData();
		okForm.append(
			'files',
			new File([new Uint8Array(TINY_JPEG_BYTES)], 'camera-upload.jpg', { type: 'image/jpeg' })
		);
		const okRes = await socialAssetsRoute.POST(
			/** @type {any} */ ({
				cookies: authCookies,
				params: { slug: 'phx-riders' },
				request: new Request('https://3fp.org/api/groups/phx-riders/social/assets', {
					method: 'POST',
					body: okForm
				})
			})
		);
		assert.equal(okRes.status, 200);
		const okBody = await okRes.json();
		assert.equal(okBody.data.length, 1);
		assert.equal(okBody.data[0].file_name, 'canonical-stored.jpg');
		assert.equal(typeof okBody.data[0].content_hash, 'string');
		assert.equal(okBody.data[0].content_hash.length > 0, true);
		assert.equal(okBody.data[0].bucket, 'group-social-media');
	}

	// library/+server.js: empty multipart -> 400 library message; bad MIME / >8 files -> thrown into 500 catch; valid upload omits content_hash & keeps original file.name
	{
		const emptyLibRes = await socialLibraryRoute.POST(
			/** @type {any} */ ({
				cookies: authCookies,
				params: { slug: 'phx-riders' },
				request: new Request('https://3fp.org/api/groups/phx-riders/social/library', {
					method: 'POST',
					body: new FormData()
				})
			})
		);
		assert.equal(emptyLibRes.status, 400);
		assert.deepEqual(await emptyLibRes.json(), {
			error: 'Content library entries must include at least one uploaded image.'
		});

		const badMimeForm = new FormData();
		badMimeForm.append('files', new File(['bad'], 'archive.zip', { type: 'application/zip' }));
		const badMimeRes = await socialLibraryRoute.POST(
			/** @type {any} */ ({
				cookies: authCookies,
				params: { slug: 'phx-riders' },
				request: new Request('https://3fp.org/api/groups/phx-riders/social/library', {
					method: 'POST',
					body: badMimeForm
				})
			})
		);
		assert.equal(badMimeRes.status, 500);
		assert.deepEqual(await badMimeRes.json(), {
			error: 'Unsupported file type: application/zip'
		});
		assert.equal(loggedErrors.at(-1)?.[0], 'Unable to save social content library entry');

		const tooManyForm = new FormData();
		for (let i = 0; i < 9; i += 1) {
			tooManyForm.append(
				'files',
				new File([new Uint8Array(TINY_JPEG_BYTES)], `img-${i}.jpg`, { type: 'image/jpeg' })
			);
		}
		const tooManyRes = await socialLibraryRoute.POST(
			/** @type {any} */ ({
				cookies: authCookies,
				params: { slug: 'phx-riders' },
				request: new Request('https://3fp.org/api/groups/phx-riders/social/library', {
					method: 'POST',
					body: tooManyForm
				})
			})
		);
		assert.equal(tooManyRes.status, 500);
		assert.deepEqual(await tooManyRes.json(), {
			error: 'You can upload up to 8 files at once.'
		});

		const validLibForm = new FormData();
		validLibForm.append(
			'files',
			new File([new Uint8Array(TINY_JPEG_BYTES)], 'my-original-name.jpg', { type: 'image/jpeg' })
		);
		const validLibRes = await socialLibraryRoute.POST(
			/** @type {any} */ ({
				cookies: authCookies,
				params: { slug: 'phx-riders' },
				request: new Request('https://3fp.org/api/groups/phx-riders/social/library', {
					method: 'POST',
					body: validLibForm
				})
			})
		);
		assert.equal(validLibRes.status, 200);
		const validLibBody = await validLibRes.json();
		assert.equal(validLibBody.data.media.length, 1);
		assert.equal(validLibBody.data.media[0].file_name, 'my-original-name.jpg');
		assert.equal(Object.hasOwn(validLibBody.data.media[0], 'content_hash'), false);

		// JSON body path through normalizeMediaList + GET usage hydration
		const jsonLibRes = await socialLibraryRoute.POST(
			/** @type {any} */ ({
				cookies: authCookies,
				params: { slug: 'phx-riders' },
				request: new Request('https://3fp.org/api/groups/phx-riders/social/library', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						media: ['https://example.supabase.co/storage/v1/object/public/group-social-media/a.jpg']
					})
				})
			})
		);
		assert.equal(jsonLibRes.status, 200);
		const jsonLibBody = await jsonLibRes.json();
		assert.deepEqual(jsonLibBody.data.media, [
			{ url: 'https://example.supabase.co/storage/v1/object/public/group-social-media/a.jpg' }
		]);

		const getLibRes = await socialLibraryRoute.GET(
			/** @type {any} */ ({
				cookies: authCookies,
				params: { slug: 'phx-riders' },
				url: new URL('https://3fp.org/api/groups/phx-riders/social/library?filter=posted')
			})
		);
		assert.equal(getLibRes.status, 200);
		const getLibBody = await getLibRes.json();
		assert.equal(getLibBody.filter, 'posted');
		assert.equal(getLibBody.data.length, 1);
		assert.equal(getLibBody.data[0].id, 'lib-1');
	}
});

test('normalizeMediaList, extractMediaUrls, and isManagedSocialMediaUrl preserve strictOrigin: false vs strictOrigin: true behavior', async (t) => {
	assert.deepEqual(normalizeMediaList(null), []);
	assert.deepEqual(normalizeMediaList('not-an-array'), []);
	assert.deepEqual(
		normalizeMediaList([
			'  https://example.com/a.jpg  ',
			'   ',
			null,
			{},
			{ url: 'https://example.com/b.jpg', type: '  video ' },
			{ public_url: 'https://example.com/c.jpg' },
			{ src: 'https://example.com/d.jpg', type: '' }
		]),
		[
			{ url: 'https://example.com/a.jpg' },
			{ url: 'https://example.com/b.jpg', type: 'video' },
			{ url: 'https://example.com/c.jpg', type: 'image' },
			{ url: 'https://example.com/d.jpg', type: 'image' }
		]
	);

	assert.deepEqual(extractMediaUrls(null), []);
	assert.deepEqual(
		extractMediaUrls([
			' https://example.com/a.jpg ',
			'',
			{ public_url: 'https://example.com/b.jpg' },
			{ src: 'https://example.com/c.jpg' }
		]),
		['https://example.com/a.jpg', 'https://example.com/b.jpg', 'https://example.com/c.jpg']
	);

	assert.throws(
		() =>
			isManagedSocialMediaUrl('https://example.supabase.co/x', {
				strictOrigin: /** @type {any} */ ('no')
			}),
		/strictOrigin/
	);

	const canonicalHttps =
		'https://example.supabase.co/storage/v1/object/public/group-social-media/canonical/social/ab/photo.jpg';
	const sameHostHttp =
		'http://example.supabase.co/storage/v1/object/public/group-social-media/canonical/social/ab/photo.jpg';
	const credentialedSameHost =
		'https://user:pass@example.supabase.co/storage/v1/object/public/group-social-media/canonical/social/ab/photo.jpg';
	const wrongBucket =
		'https://example.supabase.co/storage/v1/object/public/ride-media/canonical/rides/ab/photo.jpg';
	const wrongHost =
		'https://evil.example.com/storage/v1/object/public/group-social-media/canonical/social/ab/photo.jpg';

	// strictOrigin: true (default and publish.js)
	assert.equal(isManagedSocialMediaUrl(canonicalHttps), true);
	assert.equal(isManagedSocialMediaUrl(canonicalHttps, { strictOrigin: true }), true);
	assert.equal(isManagedSocialMediaUrl(sameHostHttp, { strictOrigin: true }), false);
	assert.equal(isManagedSocialMediaUrl(credentialedSameHost, { strictOrigin: true }), false);
	assert.equal(isManagedSocialMediaUrl(wrongBucket, { strictOrigin: true }), false);
	assert.equal(isManagedSocialMediaUrl(wrongHost, { strictOrigin: true }), false);
	assert.equal(isManagedSocialMediaUrl('not-a-url', { strictOrigin: true }), false);
	assert.equal(isManagedSocialMediaUrl('', { strictOrigin: true }), false);

	// strictOrigin: false (posts/+server.js)
	assert.equal(isManagedSocialMediaUrl(canonicalHttps, { strictOrigin: false }), true);
	assert.equal(isManagedSocialMediaUrl(sameHostHttp, { strictOrigin: false }), true);
	assert.equal(isManagedSocialMediaUrl(credentialedSameHost, { strictOrigin: false }), true);
	assert.equal(isManagedSocialMediaUrl(wrongBucket, { strictOrigin: false }), false);
	assert.equal(isManagedSocialMediaUrl(wrongHost, { strictOrigin: false }), false);

	// Verify posts/+server.js accepts sameHostHttp on schedule/publish_now validation while publishSingleGroupSocialPost rejects it under strictOrigin: true
	t.mock.method(console, 'info', () => {});
	t.mock.method(console, 'error', () => {});

	/** @type {Array<Record<string, any>>} */
	const updatedPatches = [];
	const mockSupabase = {
		from(/** @type {string} */ table) {
			assert.equal(table, 'group_social_posts');
			return {
				update(/** @type {Record<string, any>} */ patch) {
					updatedPatches.push(patch);
					return {
						eq() {
							return this;
						},
						select() {
							return {
								async maybeSingle() {
									return { data: { id: 'post-strict-1', ...patch }, error: null };
								}
							};
						}
					};
				}
			};
		}
	};

	const strictPublishResult = await publishSingleGroupSocialPost(mockSupabase, {
		groupId: 'group-42',
		postId: 'post-strict-1',
		post: {
			id: 'post-strict-1',
			group_id: 'group-42',
			status: 'publishing',
			platforms: ['facebook'],
			post_target: 'page',
			media: [{ url: sameHostHttp }],
			publish_attempts: 1
		}
	});
	assert.equal(strictPublishResult.ok, false);
	assert.equal(
		strictPublishResult.error,
		'Post media must be uploaded through the 3FP social uploader.'
	);
	assert.equal(updatedPatches[0]?.status, 'failed');

	// Also verify posts/+server.js rejects wrongHost with 400
	t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
		const reqUrl = new URL(
			typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
		);
		const method = (init.method || 'GET').toUpperCase();
		const headers = new Headers(init.headers);
		const expectsSingle = (headers.get('accept') || '').includes(
			'application/vnd.pgrst.object+json'
		);
		const singleOrList = (/** @type {any} */ row) =>
			expectsSingle
				? row
					? jsonFetchResponse(row)
					: notFoundObjectResponse()
				: jsonFetchResponse(row ? [row] : []);

		if (reqUrl.pathname === '/auth/v1/user') {
			return jsonFetchResponse({ id: 'manager-1', email: 'manager@3fp.org' });
		}
		if (reqUrl.pathname === '/rest/v1/profiles') return singleOrList({ admin: false });
		if (reqUrl.pathname === '/rest/v1/groups') {
			return singleOrList({ id: 'group-42', slug: 'phx-riders', name: 'PHX Riders' });
		}
		if (reqUrl.pathname === '/rest/v1/group_members') {
			return method === 'HEAD'
				? new Response(null, { status: 200, headers: { 'content-range': '0-0/1' } })
				: jsonFetchResponse([{ user_id: 'manager-1' }]);
		}
		if (reqUrl.pathname === '/rest/v1/group_social_accounts') {
			return jsonFetchResponse([{ id: 'acct-1', platform: 'facebook', status: 'active' }]);
		}
		if (reqUrl.pathname === '/rest/v1/group_social_posts' && method === 'POST') {
			return jsonFetchResponse({
				id: 'post-saved-http',
				...(typeof init.body === 'string' ? JSON.parse(init.body) : {})
			});
		}
		throw new Error(`Unexpected fetch in posts route URL check: ${method} ${reqUrl.href}`);
	});

	const wrongHostRes = await socialPostsRoute.POST(
		/** @type {any} */ ({
			cookies: createAuthCookies(),
			params: { slug: 'phx-riders' },
			request: new Request('https://3fp.org/api/groups/phx-riders/social/posts', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					intent: 'schedule',
					caption: 'Test',
					platforms: ['facebook'],
					post_target: 'page',
					media: [{ url: wrongHost }],
					scheduled_for: '2099-01-01T12:00:00.000Z'
				})
			})
		})
	);
	assert.equal(wrongHostRes.status, 400);
	assert.deepEqual(await wrongHostRes.json(), {
		error: 'Media must be uploaded through the 3FP social uploader.'
	});

	const sameHostHttpScheduleRes = await socialPostsRoute.POST(
		/** @type {any} */ ({
			cookies: createAuthCookies(),
			params: { slug: 'phx-riders' },
			request: new Request('https://3fp.org/api/groups/phx-riders/social/posts', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					intent: 'schedule',
					caption: 'Test',
					platforms: ['facebook'],
					post_target: 'page',
					media: [{ url: sameHostHttp }],
					scheduled_for: '2099-01-01T12:00:00.000Z'
				})
			})
		})
	);
	assert.equal(sameHostHttpScheduleRes.status, 200);
});

test('extractFacebookPostImage, deriveSourcePostFromComment, hydrateGroupSocialComments, and dashboard/comments routes preserve hydration contracts', async (t) => {
	assert.equal(extractFacebookPostImage(null), null);
	assert.equal(extractFacebookPostImage([]), null);

	const postWithThumbOnly = {
		id: 'fb-post-thumb',
		attachments: {
			data: [{ thumbnail_url: '  https://cdn.fb.example/thumb.jpg  ' }]
		}
	};
	assert.equal(extractFacebookPostImage(postWithThumbOnly), 'https://cdn.fb.example/thumb.jpg');
	assert.equal(
		extractFacebookPostImage(postWithThumbOnly, { includeThumbnailUrl: false, trimLength: 0 }),
		null
	);

	const postWithSubattachment = {
		id: 'fb-post-sub',
		full_picture: '   ',
		attachments: {
			data: [
				{
					subattachments: {
						data: [{ media: { image: { src: '  https://cdn.fb.example/sub.jpg  ' } } }]
					}
				}
			]
		}
	};
	assert.equal(
		extractFacebookPostImage(postWithSubattachment, { trimLength: 2000 }),
		'https://cdn.fb.example/sub.jpg'
	);
	assert.equal(
		extractFacebookPostImage({ full_picture: 'https://cdn.fb.example/abcdef' }, { trimLength: 10 }),
		'https://cd'
	);

	assert.equal(deriveSourcePostFromComment(null), null);
	assert.equal(deriveSourcePostFromComment({ raw_payload: { source_post: null } }), null);
	assert.deepEqual(
		deriveSourcePostFromComment({
			raw_payload: {
				source_post: {
					id: 'src-1',
					message: 'Evening ride!',
					permalink_url: 'https://facebook.com/posts/src-1',
					created_time: '2026-10-01T18:00:00Z',
					attachments: {
						data: [{ media: { source: 'https://cdn.fb.example/media-source.jpg' } }]
					}
				}
			}
		}),
		{
			id: 'src-1',
			caption: 'Evening ride!',
			image_url: 'https://cdn.fb.example/media-source.jpg',
			permalink_url: 'https://facebook.com/posts/src-1',
			created_at: '2026-10-01T18:00:00Z',
			origin: 'source_payload'
		}
	);
	// thumbnail_url is excluded in deriveSourcePostFromComment
	assert.equal(
		deriveSourcePostFromComment({
			raw_payload: { source_post: postWithThumbOnly }
		})?.image_url,
		null
	);

	const hydrated = hydrateGroupSocialComments({
		comments: [
			{
				id: 'c-local',
				social_post_id: 'post-local-1',
				body: 'See you there!',
				raw_payload: { source_post: { id: 'fb-ignored', message: 'Ignored' } }
			},
			{
				id: 'c-source',
				social_post_id: 'missing-post',
				body: 'Great photo!',
				raw_payload: {
					source_post: {
						id: 'ig-media-1',
						message: 'Sunset spin',
						full_picture: 'https://cdn.ig.example/sunset.jpg',
						permalink_url: 'https://instagram.com/p/abc',
						created_time: '2026-10-02T01:00:00Z'
					}
				}
			},
			{
				id: 'c-unlinked',
				social_post_id: null,
				body: 'Orphan comment',
				raw_payload: {}
			}
		],
		replies: [
			{ id: 'r-1', group_comment_id: 'c-local', body: 'Bring water!' },
			{ id: 'r-2', group_comment_id: 'c-local', body: 'Roll out at 6:30.' },
			{ id: 'r-orphan', group_comment_id: '', body: 'Ignored' }
		],
		posts: [
			{
				id: 'post-local-1',
				caption: 'Local 3FP Ride Post',
				media: [
					{ url: 'https://example.supabase.co/storage/v1/object/public/group-social-media/1.jpg' }
				],
				created_at: '2026-10-01T12:00:00Z'
			}
		]
	});

	assert.equal(hydrated.length, 3);
	assert.equal(hydrated[0].replies.length, 2);
	assert.deepEqual(hydrated[0].linked_post, {
		id: 'post-local-1',
		caption: 'Local 3FP Ride Post',
		image_url: 'https://example.supabase.co/storage/v1/object/public/group-social-media/1.jpg',
		permalink_url: null,
		created_at: '2026-10-01T12:00:00Z',
		origin: 'group_social_post'
	});
	assert.deepEqual(hydrated[1].replies, []);
	assert.deepEqual(hydrated[1].linked_post, {
		id: 'ig-media-1',
		caption: 'Sunset spin',
		image_url: 'https://cdn.ig.example/sunset.jpg',
		permalink_url: 'https://instagram.com/p/abc',
		created_at: '2026-10-02T01:00:00Z',
		origin: 'source_payload'
	});
	assert.equal(hydrated[2].linked_post, null);

	// End-to-end GET routes: social/+server.js and social/comments/+server.js
	for (const routeCall of [
		() =>
			socialDashboardRoute.GET(
				/** @type {any} */ ({ cookies: createUnauthCookies(), params: { slug: 'phx-riders' } })
			),
		() =>
			socialCommentsRoute.GET(
				/** @type {any} */ ({
					cookies: createUnauthCookies(),
					params: { slug: 'phx-riders' },
					url: new URL('https://3fp.org/api/groups/phx-riders/social/comments')
				})
			)
	]) {
		const res = await routeCall();
		assert.equal(res.status, 401);
		assert.deepEqual(await res.json(), { error: 'Authentication required.' });
	}

	t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
		const reqUrl = new URL(
			typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
		);
		const method = (init.method || 'GET').toUpperCase();
		const headers = new Headers(init.headers);
		const expectsSingle = (headers.get('accept') || '').includes(
			'application/vnd.pgrst.object+json'
		);
		const singleOrList = (/** @type {any} */ row) =>
			expectsSingle
				? row
					? jsonFetchResponse(row)
					: notFoundObjectResponse()
				: jsonFetchResponse(row ? [row] : []);

		if (reqUrl.pathname === '/auth/v1/user') {
			return jsonFetchResponse({ id: 'manager-1', email: 'manager@3fp.org' });
		}
		if (reqUrl.pathname === '/rest/v1/profiles') return singleOrList({ admin: false });
		if (reqUrl.pathname === '/rest/v1/groups') {
			return singleOrList({ id: 'group-42', slug: 'phx-riders', name: 'PHX Riders' });
		}
		if (reqUrl.pathname === '/rest/v1/group_members') {
			return method === 'HEAD'
				? new Response(null, { status: 200, headers: { 'content-range': '0-0/1' } })
				: jsonFetchResponse([{ user_id: 'manager-1' }]);
		}
		if (reqUrl.pathname === '/rest/v1/group_social_accounts') {
			return jsonFetchResponse([
				{ id: 'acct-1', group_id: 'group-42', platform: 'facebook', status: 'active' }
			]);
		}
		if (reqUrl.pathname === '/rest/v1/group_social_posts') {
			return jsonFetchResponse([
				{
					id: 'post-dash-1',
					group_id: 'group-42',
					caption: 'Dashboard Ride',
					platforms: ['facebook'],
					post_target: 'page',
					media: ['https://example.supabase.co/storage/v1/object/public/group-social-media/p.jpg'],
					created_at: '2026-10-05T10:00:00Z'
				}
			]);
		}
		if (reqUrl.pathname === '/rest/v1/group_social_comments') {
			return jsonFetchResponse(
				[
					{
						id: 'comment-dash-1',
						social_post_id: 'post-dash-1',
						body: 'Count me in!'
					}
				],
				200,
				{ 'content-range': '0-0/1' }
			);
		}
		if (reqUrl.pathname === '/rest/v1/group_social_comment_replies') {
			return jsonFetchResponse([
				{ id: 'reply-dash-1', group_comment_id: 'comment-dash-1', body: 'Awesome!' }
			]);
		}
		if (reqUrl.pathname === '/rest/v1/group_social_oauth_pending_connections') {
			return jsonFetchResponse([]);
		}
		throw new Error(`Unexpected fetch in dashboard/comments test: ${method} ${reqUrl.href}`);
	});

	const dashRes = await socialDashboardRoute.GET(
		/** @type {any} */ ({ cookies: createAuthCookies(), params: { slug: 'phx-riders' } })
	);
	assert.equal(dashRes.status, 200);
	const dashBody = await dashRes.json();
	assert.equal(dashBody.data.schedule_interval_minutes, SOCIAL_SCHEDULING_INTERVAL_MINUTES);
	assert.equal(dashBody.data.comments.length, 1);
	assert.equal(dashBody.data.comments[0].replies.length, 1);
	assert.equal(dashBody.data.comments[0].linked_post.origin, 'group_social_post');
	assert.equal(
		dashBody.data.comments[0].linked_post.image_url,
		'https://example.supabase.co/storage/v1/object/public/group-social-media/p.jpg'
	);

	const commentsRes = await socialCommentsRoute.GET(
		/** @type {any} */ ({
			cookies: createAuthCookies(),
			params: { slug: 'phx-riders' },
			url: new URL('https://3fp.org/api/groups/phx-riders/social/comments?limit=10&offset=0')
		})
	);
	assert.equal(commentsRes.status, 200);
	const commentsBody = await commentsRes.json();
	assert.equal(commentsBody.data.comments.length, 1);
	assert.equal(commentsBody.data.comments[0].replies[0].id, 'reply-dash-1');
	assert.deepEqual(commentsBody.data.pagination, {
		total: 1,
		limit: 10,
		offset: 0,
		has_more: false
	});
});

test('resolveFacebookPageAccessToken and Facebook Page publish/comment helpers share Page validation and fallback behavior', async (t) => {
	t.mock.method(console, 'error', () => {});

	// Direct resolveFacebookPageAccessToken unit checks
	assert.equal(await resolveFacebookPageAccessToken({ pageId: '', accessToken: 'tok' }), '');
	assert.equal(await resolveFacebookPageAccessToken({ pageId: 'p-1', accessToken: '' }), '');

	const resolvedToken = await resolveFacebookPageAccessToken(
		{ pageId: ' page-2 ', accessToken: ' user-token ' },
		{
			async callMetaApi(opts) {
				assert.equal(opts?.path, '/me/accounts');
				assert.equal(opts?.accessToken, 'user-token');
				return {
					data: [
						{ id: 'page-1', access_token: 'page-token-1' },
						{ id: 'page-2', access_token: ' page-token-2 ' }
					]
				};
			}
		}
	);
	assert.equal(resolvedToken, 'page-token-2');

	const missingPageToken = await resolveFacebookPageAccessToken(
		{ pageId: 'page-99', accessToken: 'user-token' },
		{
			async callMetaApi() {
				return { data: [{ id: 'page-1', access_token: 'page-token-1' }] };
			}
		}
	);
	assert.equal(missingPageToken, '');

	const errorToken = await resolveFacebookPageAccessToken(
		{ pageId: 'page-1', accessToken: 'user-token' },
		{
			async callMetaApi() {
				throw new Error('Network failure');
			}
		}
	);
	assert.equal(errorToken, '');

	// Shared resolveFacebookPageAccount checks in meta/publish.js across page & story targets
	for (const postTarget of ['page', 'story']) {
		const missingPageIdResult = await publishGroupSocialPostToPlatform({
			platform: 'facebook',
			account: { accessToken: 'tok' },
			post: { caption: 'Hi', post_target: postTarget, media: ['https://example.com/1.jpg'] }
		});
		assert.equal(missingPageIdResult.ok, false);
		assert.equal(missingPageIdResult.error, 'Connected Facebook Page id is missing.');

		const missingTokenResult = await publishGroupSocialPostToPlatform({
			platform: 'facebook',
			account: { meta_page_id: 'page-1' },
			post: { caption: 'Hi', post_target: postTarget, media: ['https://example.com/1.jpg'] }
		});
		assert.equal(missingTokenResult.ok, false);
		assert.equal(missingTokenResult.error, 'Connected Facebook access token is missing.');
	}

	// End-to-end Page token fallback on Facebook publish and comment reply + extractFacebookPostImage in fetchFacebookComments
	/** @type {Array<{ pathname: string, token: string | null }>} */
	const graphCalls = [];
	t.mock.method(globalThis, 'fetch', async (input) => {
		const reqUrl = new URL(
			typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
		);
		const token = reqUrl.searchParams.get('access_token');
		graphCalls.push({ pathname: reqUrl.pathname, token });

		if (reqUrl.pathname.endsWith('/me/accounts')) {
			return jsonFetchResponse({
				data: [{ id: 'page-123', access_token: 'resolved-page-token' }]
			});
		}
		if (reqUrl.pathname.endsWith('/page-123/feed') && reqUrl.searchParams.has('fields')) {
			return jsonFetchResponse({
				data: [
					{
						id: 'page-123_post-1',
						message: 'Group Announcement',
						attachments: { data: [{ thumbnail_url: 'https://cdn.fb.example/thumb-1.jpg' }] },
						comments: {
							data: [{ id: 'fb-c-1', message: 'Nice!', from: { name: 'Rider' } }]
						}
					}
				]
			});
		}
		if (
			reqUrl.pathname.endsWith('/page-123/feed') ||
			reqUrl.pathname.endsWith('/fb-c-1/comments')
		) {
			if (token === 'user-scoped-token') {
				return jsonFetchResponse(
					{
						error: {
							message: 'Posts must be posted to a page as the page itself.'
						}
					},
					400
				);
			}
			return jsonFetchResponse({ id: 'meta-created-99' });
		}
		throw new Error(`Unexpected Meta Graph fetch: ${reqUrl.href}`);
	});

	const fbComments = await fetchFacebookComments({
		account: { meta_page_id: 'page-123', accessToken: 'user-scoped-token' }
	});
	assert.equal(fbComments.length, 1);
	assert.equal(
		fbComments[0].raw_payload.source_post?.full_picture,
		'https://cdn.fb.example/thumb-1.jpg'
	);

	const pubFallback = await publishGroupSocialPostToPlatform({
		platform: 'facebook',
		account: { meta_page_id: 'page-123', accessToken: 'user-scoped-token' },
		post: { caption: 'Hello Page', post_target: 'page', media: [] }
	});
	assert.equal(pubFallback.ok, true);
	if (pubFallback.ok) {
		assert.equal(pubFallback.used_page_token_fallback, true);
		assert.equal(pubFallback.meta_id, 'meta-created-99');
	}

	const replyFallback = await replyToConnectedComment({
		platform: 'facebook',
		account: { meta_page_id: 'page-123', accessToken: 'user-scoped-token' },
		metaCommentId: 'fb-c-1',
		body: 'Thanks for riding!'
	});
	assert.equal(replyFallback.ok, true);
	assert.equal(replyFallback.used_page_token_fallback, true);
	assert.equal(replyFallback.meta_reply_id, 'meta-created-99');
	assert.equal(graphCalls.filter((c) => c.pathname.endsWith('/me/accounts')).length, 2);
});

test('parseMetaJsonResponse preserves emptyPayload, non-JSON { raw } fallbacks, failurePrefix, and attachErrorMetadata across client and oauth', async (t) => {
	// Success responses: JSON, empty body (null vs {}), and non-JSON { raw } fallback
	assert.deepEqual(
		await parseMetaJsonResponse(new Response('{"access_token":"tok-1"}', { status: 200 })),
		{ access_token: 'tok-1' }
	);
	assert.equal(await parseMetaJsonResponse(new Response('', { status: 200 })), null);
	assert.deepEqual(
		await parseMetaJsonResponse(new Response('', { status: 200 }), { emptyPayload: {} }),
		{}
	);
	assert.deepEqual(
		await parseMetaJsonResponse(new Response('access_token=legacy&expires=100', { status: 200 })),
		{ raw: 'access_token=legacy&expires=100' }
	);

	// Error with attachErrorMetadata: true (Meta Graph client behavior)
	await assert.rejects(
		() =>
			parseMetaJsonResponse(
				new Response(JSON.stringify({ error: { message: 'Invalid OAuth access token.' } }), {
					status: 401
				}),
				{
					failurePrefix: 'Meta API request failed',
					emptyPayload: null,
					attachErrorMetadata: true
				}
			),
		(/** @type {any} */ err) => {
			assert.equal(err.message, 'Invalid OAuth access token.');
			assert.equal(err.status, 401);
			assert.deepEqual(err.payload, { error: { message: 'Invalid OAuth access token.' } });
			return true;
		}
	);

	// Error with non-JSON body and attachErrorMetadata: false (OAuth behavior)
	await assert.rejects(
		() =>
			parseMetaJsonResponse(new Response('<html>502 Bad Gateway</html>', { status: 502 }), {
				failurePrefix: 'Meta OAuth exchange failed',
				emptyPayload: {},
				attachErrorMetadata: false
			}),
		(/** @type {any} */ err) => {
			assert.equal(err.message, 'Meta OAuth exchange failed (502).');
			assert.equal(Object.hasOwn(err, 'status'), false);
			assert.equal(Object.hasOwn(err, 'payload'), false);
			return true;
		}
	);

	// End-to-end client.js and oauth.js calls
	let mode = 'client_error_non_json';
	t.mock.method(globalThis, 'fetch', async () => {
		if (mode === 'client_error_non_json') {
			return new Response('upstream timeout', { status: 504 });
		}
		if (mode === 'oauth_code_non_json_ok') {
			return new Response('plain-non-json-body', { status: 200 });
		}
		if (mode === 'oauth_ig_long_error') {
			return jsonFetchResponse({ error_message: 'Invalid short-lived Instagram token.' }, 400);
		}
		if (mode === 'oauth_ig_refresh_fallback_error') {
			return new Response('gateway failure', { status: 503 });
		}
		return jsonFetchResponse({ access_token: 'refreshed-ig-token', expires_in: 5184000 });
	});

	await assert.rejects(
		() => callMetaApi({ path: '/me', accessToken: 'tok-1' }),
		(/** @type {any} */ err) => {
			assert.equal(err.message, 'Meta API request failed (504).');
			assert.equal(err.status, 504);
			assert.deepEqual(err.payload, { raw: 'upstream timeout' });
			return true;
		}
	);

	mode = 'oauth_code_non_json_ok';
	const nonJsonExchange = await exchangeMetaCodeForToken({
		provider: 'facebook',
		code: 'auth-code-1',
		redirectUri: 'https://3fp.org/api/groups/social/callback'
	});
	assert.deepEqual(nonJsonExchange, {
		accessToken: '',
		tokenType: 'bearer',
		expiresIn: null,
		userId: null
	});

	mode = 'oauth_ig_long_error';
	await assert.rejects(
		() => exchangeForLongLivedMetaToken('short-ig-tok', { provider: 'instagram' }),
		(/** @type {any} */ err) => {
			assert.equal(err.message, 'Invalid short-lived Instagram token.');
			assert.equal(Object.hasOwn(err, 'status'), false);
			return true;
		}
	);

	mode = 'oauth_ig_refresh_fallback_error';
	await assert.rejects(
		() => refreshLongLivedInstagramToken('long-ig-tok'),
		(/** @type {any} */ err) => {
			assert.equal(err.message, 'Instagram token refresh failed (503).');
			assert.equal(Object.hasOwn(err, 'status'), false);
			return true;
		}
	);

	mode = 'oauth_ig_refresh_ok';
	const refreshed = await refreshLongLivedInstagramToken('long-ig-tok');
	assert.deepEqual(refreshed, {
		accessToken: 'refreshed-ig-token',
		expiresIn: 5184000
	});
});

test('library POST persists captions and metadata, GET tracks draft usage under filter=all, and library/[itemId] supports PATCH and DELETE', async (t) => {
	t.mock.method(console, 'error', () => {});

	/** @type {Map<string, Record<string, any>>} */
	const libraryRows = new Map();
	let nextLibIndex = 1;

	t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
		const reqUrl = new URL(
			typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
		);
		const method = (
			init.method ||
			(typeof input === 'object' && 'method' in input && input.method) ||
			'GET'
		).toUpperCase();
		const headers = new Headers(
			init.headers || (typeof input === 'object' && 'headers' in input ? input.headers : undefined)
		);
		const expectsSingleObject = (headers.get('accept') || '').includes(
			'application/vnd.pgrst.object+json'
		);
		const rowOrMaybeArray = (/** @type {any} */ row) =>
			expectsSingleObject
				? row
					? jsonFetchResponse(row)
					: notFoundObjectResponse()
				: jsonFetchResponse(row ? [row] : []);

		if (reqUrl.pathname === '/auth/v1/user') {
			return jsonFetchResponse({ id: 'manager-lib-1', email: 'manager@3fp.org' });
		}
		if (reqUrl.pathname === '/rest/v1/profiles') {
			return rowOrMaybeArray({ admin: false });
		}
		if (reqUrl.pathname === '/rest/v1/groups') {
			return rowOrMaybeArray({ id: 'group-42', slug: 'phx-riders', name: 'PHX Riders' });
		}
		if (reqUrl.pathname === '/rest/v1/group_members') {
			if (method === 'HEAD') {
				return new Response(null, { status: 200, headers: { 'content-range': '0-0/1' } });
			}
			return jsonFetchResponse([{ user_id: 'manager-lib-1' }]);
		}
		if (reqUrl.pathname === '/rest/v1/group_social_content_library') {
			const idFilter = reqUrl.searchParams.get('id');
			const targetId = idFilter?.startsWith('eq.') ? idFilter.slice(3) : null;
			if (method === 'POST') {
				const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
				const inserted = { id: `lib-crud-${nextLibIndex++}`, ...body };
				libraryRows.set(inserted.id, inserted);
				return jsonFetchResponse(expectsSingleObject ? inserted : [inserted], 201);
			}
			if (method === 'GET') {
				if (targetId) return rowOrMaybeArray(libraryRows.get(targetId) ?? null);
				return jsonFetchResponse(Array.from(libraryRows.values()));
			}
			if (method === 'PATCH' && targetId) {
				const existing = libraryRows.get(targetId);
				if (!existing) return rowOrMaybeArray(null);
				const patch = typeof init.body === 'string' ? JSON.parse(init.body) : {};
				const updated = { ...existing, ...patch };
				libraryRows.set(targetId, updated);
				return rowOrMaybeArray(updated);
			}
			if (method === 'DELETE' && targetId) {
				libraryRows.delete(targetId);
				return new Response(null, { status: 204 });
			}
		}
		if (reqUrl.pathname === '/rest/v1/group_social_posts') {
			return jsonFetchResponse([
				{
					id: 'post-draft-linked',
					content_library_item_id: 'lib-crud-1',
					status: 'draft'
				}
			]);
		}

		throw new Error(`Unexpected fetch in library CRUD test: ${method} ${reqUrl.href}`);
	});

	// Unauthenticated 401 guards for [itemId]
	for (const handler of [socialLibraryItemRoute.PATCH, socialLibraryItemRoute.DELETE]) {
		const res = await handler(
			/** @type {any} */ ({
				cookies: createUnauthCookies(),
				params: { slug: 'phx-riders', itemId: 'lib-crud-1' },
				request: new Request('https://3fp.org/api/groups/phx-riders/social/library/lib-crud-1', {
					method: 'PATCH',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ caption: 'Unauth' })
				})
			})
		);
		assert.equal(res.status, 401);
	}

	const authCookies = createAuthCookies();

	// POST JSON persists caption, post_target, ai_prompt, and ai_add_page_text
	const createRes = await socialLibraryRoute.POST(
		/** @type {any} */ ({
			cookies: authCookies,
			params: { slug: 'phx-riders' },
			request: new Request('https://3fp.org/api/groups/phx-riders/social/library', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					media: [
						'https://example.supabase.co/storage/v1/object/public/group-social-media/ride.jpg'
					],
					caption: 'Saved Tuesday twilight ride caption',
					post_target: 'page',
					ai_prompt: 'Sunset community ride poster',
					ai_add_page_text: true
				})
			})
		})
	);
	assert.equal(createRes.status, 200);
	const createdBody = await createRes.json();
	assert.equal(createdBody.data.id, 'lib-crud-1');
	assert.equal(createdBody.data.caption, 'Saved Tuesday twilight ride caption');
	assert.equal(createdBody.data.post_target, 'page');
	assert.equal(createdBody.data.ai_prompt, 'Sunset community ride poster');
	assert.equal(createdBody.data.ai_add_page_text, true);

	// GET filter=all includes draft-linked item with usage.draft=true; filter=unused excludes it
	const allRes = await socialLibraryRoute.GET(
		/** @type {any} */ ({
			cookies: authCookies,
			params: { slug: 'phx-riders' },
			url: new URL('https://3fp.org/api/groups/phx-riders/social/library?filter=all')
		})
	);
	assert.equal(allRes.status, 200);
	const allBody = await allRes.json();
	assert.equal(allBody.filter, 'all');
	assert.equal(allBody.data.length, 1);
	assert.equal(allBody.data[0].usage.draft, true);
	assert.equal(allBody.data[0].usage.usage_count, 1);

	const unusedRes = await socialLibraryRoute.GET(
		/** @type {any} */ ({
			cookies: authCookies,
			params: { slug: 'phx-riders' },
			url: new URL('https://3fp.org/api/groups/phx-riders/social/library?filter=unused')
		})
	);
	assert.equal(unusedRes.status, 200);
	assert.equal((await unusedRes.json()).data.length, 0);

	// PATCH updates caption and rejects empty media array
	const patchRes = await socialLibraryItemRoute.PATCH(
		/** @type {any} */ ({
			cookies: authCookies,
			params: { slug: 'phx-riders', itemId: 'lib-crud-1' },
			request: new Request('https://3fp.org/api/groups/phx-riders/social/library/lib-crud-1', {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ caption: 'Edited library caption' })
			})
		})
	);
	assert.equal(patchRes.status, 200);
	assert.equal((await patchRes.json()).data.caption, 'Edited library caption');

	const emptyMediaPatch = await socialLibraryItemRoute.PATCH(
		/** @type {any} */ ({
			cookies: authCookies,
			params: { slug: 'phx-riders', itemId: 'lib-crud-1' },
			request: new Request('https://3fp.org/api/groups/phx-riders/social/library/lib-crud-1', {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ media: [] })
			})
		})
	);
	assert.equal(emptyMediaPatch.status, 400);

	// DELETE removes item and subsequent DELETE returns 404
	const deleteRes = await socialLibraryItemRoute.DELETE(
		/** @type {any} */ ({
			cookies: authCookies,
			params: { slug: 'phx-riders', itemId: 'lib-crud-1' }
		})
	);
	assert.equal(deleteRes.status, 200);
	const deleteBody = await deleteRes.json();
	assert.equal(deleteBody.deleted, true);
	assert.equal(deleteBody.data.id, 'lib-crud-1');

	const missingDeleteRes = await socialLibraryItemRoute.DELETE(
		/** @type {any} */ ({
			cookies: authCookies,
			params: { slug: 'phx-riders', itemId: 'lib-crud-1' }
		})
	);
	assert.equal(missingDeleteRes.status, 404);
});
