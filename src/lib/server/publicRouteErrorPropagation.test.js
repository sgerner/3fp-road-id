import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {any} */
const harness = {
	activityClient: { supabase: {}, user: null },
	activityServiceClient: {},
	loadRideBySlug: async () => null,
	loadRideById: async () => null,
	canManageActivity: async () => false,
	loadRideLookups: async () => ({}),
	verifyPendingSponsorshipPreview: async () => null,
	sanitizeRideSponsorshipPreview: (ride) => ride,
	loadActiveEventSponsorshipRequest: async () => null,
	loadHostGroupDirectory: async () => ({ hostGroups: [] }),
	finalizeMembershipPaymentIntent: async () => ({
		ok: true,
		data: { completed: true, membership_id: 'mem-1', payment_status: 'succeeded' }
	}),
	joinMembership: async () => ({ ok: true }),
	verifiedSession: { accessToken: null, user: null, verified: false },
	errorPageState: { status: 503, error: { message: 'Temporarily unavailable' } }
};

/** @type {any} */
(globalThis).__PUBLIC_ROUTE_ERROR_PROPAGATION_HARNESS__ = harness;

/** @type {Record<string, string>} */
const VIRTUAL_MODULES = {
	'virtual:test-env-private':
		'export const MEMBERSHIP_HANDOFF_SECRET = ""; export const SUPABASE_SERVICE_ROLE_KEY = "service-role";',
	'virtual:test-app-state':
		'export const page = { get status() { return globalThis.__PUBLIC_ROUTE_ERROR_PROPAGATION_HARNESS__.errorPageState.status; }, get error() { return globalThis.__PUBLIC_ROUTE_ERROR_PROPAGATION_HARNESS__.errorPageState.error; } };',
	'virtual:test-activities': [
		'export const getActivityClient = async (...args) => globalThis.__PUBLIC_ROUTE_ERROR_PROPAGATION_HARNESS__.activityClient;',
		'export const getActivityServiceClient = () => globalThis.__PUBLIC_ROUTE_ERROR_PROPAGATION_HARNESS__.activityServiceClient;',
		'export const loadRideBySlug = async (...args) => globalThis.__PUBLIC_ROUTE_ERROR_PROPAGATION_HARNESS__.loadRideBySlug(...args);',
		'export const loadRideById = async (...args) => globalThis.__PUBLIC_ROUTE_ERROR_PROPAGATION_HARNESS__.loadRideById(...args);',
		'export const canManageActivity = async (...args) => globalThis.__PUBLIC_ROUTE_ERROR_PROPAGATION_HARNESS__.canManageActivity(...args);',
		'export const loadRideLookups = async (...args) => globalThis.__PUBLIC_ROUTE_ERROR_PROPAGATION_HARNESS__.loadRideLookups(...args);'
	].join('\n'),
	'virtual:test-sponsorships': [
		'export const verifyPendingSponsorshipPreview = async (...args) => globalThis.__PUBLIC_ROUTE_ERROR_PROPAGATION_HARNESS__.verifyPendingSponsorshipPreview(...args);',
		'export const sanitizeRideSponsorshipPreview = (...args) => globalThis.__PUBLIC_ROUTE_ERROR_PROPAGATION_HARNESS__.sanitizeRideSponsorshipPreview(...args);',
		'export const loadActiveEventSponsorshipRequest = async (...args) => globalThis.__PUBLIC_ROUTE_ERROR_PROPAGATION_HARNESS__.loadActiveEventSponsorshipRequest(...args);'
	].join('\n'),
	'virtual:test-host-group-dir':
		'export const loadHostGroupDirectory = async (...args) => globalThis.__PUBLIC_ROUTE_ERROR_PROPAGATION_HARNESS__.loadHostGroupDirectory(...args);',
	'virtual:test-memberships': [
		'export const finalizeMembershipPaymentIntent = async (...args) => globalThis.__PUBLIC_ROUTE_ERROR_PROPAGATION_HARNESS__.finalizeMembershipPaymentIntent(...args);',
		'export const joinMembership = async (...args) => globalThis.__PUBLIC_ROUTE_ERROR_PROPAGATION_HARNESS__.joinMembership(...args);'
	].join('\n'),
	'virtual:test-session':
		'export const resolveVerifiedSession = async () => globalThis.__PUBLIC_ROUTE_ERROR_PROPAGATION_HARNESS__.verifiedSession;',
	'virtual:test-supabase-client': [
		'export const createRequestSupabaseClient = () => null;',
		'export const createServiceSupabaseClient = () => null;'
	].join('\n'),
	'virtual:test-turnstile': 'export const isTurnstileEnabled = () => false;'
};

registerHooks({
	resolve(specifier, context, nextResolve) {
		const normalized = specifier.endsWith('.js') ? specifier.slice(0, -3) : specifier;
		if (specifier === '$app/env/private') {
			return { shortCircuit: true, url: 'virtual:test-env-private' };
		}
		if (specifier === '$app/state') {
			return { shortCircuit: true, url: 'virtual:test-app-state' };
		}
		if (normalized === '#lib/server/activities') {
			return { shortCircuit: true, url: 'virtual:test-activities' };
		}
		if (normalized === '#lib/server/eventSponsorships') {
			return { shortCircuit: true, url: 'virtual:test-sponsorships' };
		}
		if (normalized === '#lib/server/hostGroupDirectory') {
			return { shortCircuit: true, url: 'virtual:test-host-group-dir' };
		}
		if (normalized === '#lib/server/memberships') {
			return { shortCircuit: true, url: 'virtual:test-memberships' };
		}
		if (normalized === '#lib/server/session') {
			return { shortCircuit: true, url: 'virtual:test-session' };
		}
		if (normalized === '#lib/server/supabaseClient') {
			return { shortCircuit: true, url: 'virtual:test-supabase-client' };
		}
		if (normalized === '#lib/server/turnstile') {
			return { shortCircuit: true, url: 'virtual:test-turnstile' };
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			return nextResolve(
				pathToFileURL(path.join(repoRoot, 'src/lib', `${specifier.slice(5)}.js`)).href,
				context
			);
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (Object.hasOwn(VIRTUAL_MODULES, url)) {
			return { format: 'module', shortCircuit: true, source: VIRTUAL_MODULES[url] };
		}
		if (url.startsWith('file://') && url.endsWith('.svelte')) {
			const filename = fileURLToPath(url);
			const source = readFileSync(filename, 'utf8');
			const compiled = compile(source, { filename, generate: 'server' });
			return { format: 'module', shortCircuit: true, source: compiled.js.code };
		}
		return nextLoad(url, context);
	}
});

const { load: loadRideDetail } = await import('../../routes/ride/[slug]/+page.server.js');
const { load: loadRideManage } = await import('../../routes/ride/[slug]/manage/+page.server.js');
const { load: loadGroupMembership } =
	await import('../../routes/groups/[slug]/membership/+page.server.js');
const { load: loadVolunteerGroup } =
	await import('../../routes/volunteer/groups/[slug]/+page.server.js');
const { default: ErrorPage } = await import('../../routes/+error.svelte');

/**
 * @param {() => Promise<any>} fn
 */
async function captureError(fn) {
	const origError = console.error;
	console.error = () => {};
	try {
		await fn();
	} catch (err) {
		return /** @type {any} */ (err);
	} finally {
		console.error = origError;
	}
	assert.fail('Expected function to throw an HttpError or Redirect');
}

function createHeadersRecorder() {
	/** @type {Record<string, string>} */
	const headers = {};
	return {
		headers,
		/** @param {Record<string, string>} next */
		setHeaders(next) {
			Object.assign(headers, next);
		}
	};
}

/**
 * @param {{ status?: number, ok?: boolean, json?: () => Promise<any>, body?: any }} reply
 */
function makeResponse(reply) {
	const status = reply.status ?? 200;
	const ok = reply.ok ?? (status >= 200 && status < 300);
	return /** @type {Response} */ (
		/** @type {unknown} */ ({
			status,
			ok,
			json: reply.json ?? (async () => reply.body)
		})
	);
}

test('/ride/[slug] loader returns 503 with no-store on backend failure, skips sponsorship preview, and keeps 404 for null', async () => {
	let previewChecked = false;
	harness.activityClient = { supabase: {}, user: { id: 'user-1' } };
	harness.verifyPendingSponsorshipPreview = async () => {
		previewChecked = true;
		return null;
	};
	harness.loadRideBySlug = async () => {
		throw new Error('PGRST503 database connection failed');
	};

	const authHeaders = createHeadersRecorder();
	const authErr = await captureError(() =>
		loadRideDetail(
			/** @type {any} */ ({
				params: { slug: 'dawn-patrol' },
				cookies: {},
				setHeaders: authHeaders.setHeaders,
				url: new URL('https://3fp.org/ride/dawn-patrol')
			})
		)
	);
	assert.equal(authErr.status, 503);
	assert.match(authHeaders.headers['cache-control'] || '', /no-store/);
	assert.equal(previewChecked, false);
	assert.doesNotMatch(String(authErr.body?.message || ''), /PGRST503|database/i);

	// Anonymous user gets explicit cache-control: no-store on 503
	harness.activityClient = { supabase: {}, user: null };
	const anonHeaders = createHeadersRecorder();
	const anonErr = await captureError(() =>
		loadRideDetail(
			/** @type {any} */ ({
				params: { slug: 'dawn-patrol' },
				cookies: {},
				setHeaders: anonHeaders.setHeaders,
				url: new URL('https://3fp.org/ride/dawn-patrol')
			})
		)
	);
	assert.equal(anonErr.status, 503);
	assert.equal(anonHeaders.headers['cache-control'], 'no-store');

	// Null result returns 404
	harness.loadRideBySlug = async () => null;
	const notFoundErr = await captureError(() =>
		loadRideDetail(
			/** @type {any} */ ({
				params: { slug: 'missing-ride' },
				cookies: {},
				setHeaders: createHeadersRecorder().setHeaders,
				url: new URL('https://3fp.org/ride/missing-ride')
			})
		)
	);
	assert.equal(notFoundErr.status, 404);

	// Sponsorship preview runs when loadRideBySlug returns null, and loadRideById failure throws 503
	harness.activityClient = { supabase: {}, user: { id: 'user-2' } };
	harness.activityServiceClient = { kind: 'service' };
	harness.verifyPendingSponsorshipPreview = async () => {
		previewChecked = true;
		return { event: { id: 'ride-preview-1' }, request: { id: 'req-1' } };
	};
	harness.loadRideById = async () => {
		throw new Error('Upstream timeout');
	};
	const previewHeaders = createHeadersRecorder();
	const previewErr = await captureError(() =>
		loadRideDetail(
			/** @type {any} */ ({
				params: { slug: 'pending-ride' },
				cookies: {},
				setHeaders: previewHeaders.setHeaders,
				url: new URL('https://3fp.org/ride/pending-ride')
			})
		)
	);
	assert.equal(previewChecked, true);
	assert.equal(previewErr.status, 503);
	assert.match(previewHeaders.headers['cache-control'] || '', /no-store/);
});

test('/ride/[slug]/manage loader preserves auth redirects, returns 503 with no-store on backend/permission lookup failure, retains forbidden redirect on denial, and 404 for null', async () => {
	harness.activityClient = { supabase: {}, user: null };
	const redirectErr = await captureError(() =>
		loadRideManage(
			/** @type {any} */ ({
				params: { slug: 'dawn-patrol' },
				cookies: {},
				url: new URL('https://3fp.org/ride/dawn-patrol/manage?tab=details'),
				setHeaders: createHeadersRecorder().setHeaders
			})
		)
	);
	assert.equal(redirectErr.status, 303);
	assert.match(redirectErr.location, /^\/ride\/dawn-patrol\?auth=required&returnTo=/);

	harness.activityClient = { supabase: {}, user: { id: 'mgr-1' } };
	harness.loadRideBySlug = async () => {
		throw new Error('Supabase connection reset');
	};
	const errHeaders = createHeadersRecorder();
	const outageErr = await captureError(() =>
		loadRideManage(
			/** @type {any} */ ({
				params: { slug: 'dawn-patrol' },
				cookies: {},
				url: new URL('https://3fp.org/ride/dawn-patrol/manage'),
				setHeaders: errHeaders.setHeaders
			})
		)
	);
	assert.equal(outageErr.status, 503);
	assert.equal(errHeaders.headers['cache-control'], 'no-store');
	assert.doesNotMatch(String(outageErr.body?.message || ''), /Supabase/i);

	harness.loadRideBySlug = async () => null;
	const notFoundErr = await captureError(() =>
		loadRideManage(
			/** @type {any} */ ({
				params: { slug: 'missing-ride' },
				cookies: {},
				url: new URL('https://3fp.org/ride/missing-ride/manage'),
				setHeaders: createHeadersRecorder().setHeaders
			})
		)
	);
	assert.equal(notFoundErr.status, 404);

	// Permission lookup failure -> 503 with Cache-Control: no-store
	harness.loadRideBySlug = async () => ({ activity: { id: 'ride-1', slug: 'dawn-patrol' } });
	harness.canManageActivity = async () => {
		throw new Error('duplicate key value violates unique constraint "activity_hosts_pkey"');
	};
	const permErrHeaders = createHeadersRecorder();
	const permOutageErr = await captureError(() =>
		loadRideManage(
			/** @type {any} */ ({
				params: { slug: 'dawn-patrol' },
				cookies: {},
				url: new URL('https://3fp.org/ride/dawn-patrol/manage'),
				setHeaders: permErrHeaders.setHeaders
			})
		)
	);
	assert.equal(permOutageErr.status, 503);
	assert.equal(permErrHeaders.headers['cache-control'], 'no-store');
	assert.doesNotMatch(String(permOutageErr.body?.message || ''), /constraint|activity_hosts/i);

	// Actual permission denial (canManageActivity resolves false) -> 303 forbidden redirect
	harness.canManageActivity = async () => false;
	const forbiddenErr = await captureError(() =>
		loadRideManage(
			/** @type {any} */ ({
				params: { slug: 'dawn-patrol' },
				cookies: {},
				url: new URL('https://3fp.org/ride/dawn-patrol/manage'),
				setHeaders: createHeadersRecorder().setHeaders
			})
		)
	);
	assert.equal(forbiddenErr.status, 303);
	assert.equal(forbiddenErr.location, '/ride/dawn-patrol?auth=forbidden');
});

test('/groups/[slug]/membership loader throws 404 only on 404, 503 on network/400/500/invalid-JSON, and resumes Stripe checkout verification on recovery', async () => {
	const returnUrl = new URL(
		'https://3fp.org/groups/tempe-club/membership?payment_intent=pi_123&redirect_status=succeeded'
	);

	// 404 -> 404
	const notFoundErr = await captureError(() =>
		loadGroupMembership(
			/** @type {any} */ ({
				params: { slug: 'missing-club' },
				url: new URL('https://3fp.org/groups/missing-club/membership'),
				fetch: async () => makeResponse({ status: 404, body: { error: 'Not found' } }),
				cookies: {},
				setHeaders: createHeadersRecorder().setHeaders
			})
		)
	);
	assert.equal(notFoundErr.status, 404);

	// 500, 400, network failure, invalid JSON -> all 503 with no-store
	const failureCases = [
		{
			name: 'HTTP 500',
			fetch: async () => makeResponse({ status: 500, body: { error: 'Internal failure' } })
		},
		{
			name: 'HTTP 400 backend error',
			fetch: async () =>
				makeResponse({ status: 400, body: { error: 'Unable to complete request.' } })
		},
		{
			name: 'network error',
			fetch: async () => {
				throw new Error('fetch failed: ETIMEDOUT');
			}
		},
		{
			name: 'invalid JSON',
			fetch: async () =>
				makeResponse({
					status: 200,
					ok: true,
					json: async () => {
						throw new SyntaxError('Unexpected token < in JSON');
					}
				})
		}
	];

	for (const failureCase of failureCases) {
		const recorder = createHeadersRecorder();
		const err = await captureError(() =>
			loadGroupMembership(
				/** @type {any} */ ({
					params: { slug: 'tempe-club' },
					url: returnUrl,
					fetch: failureCase.fetch,
					cookies: {},
					setHeaders: recorder.setHeaders
				})
			)
		);
		assert.equal(err.status, 503, `Expected 503 for ${failureCase.name}`);
		assert.match(recorder.headers['cache-control'] || '', /no-store/);
	}

	// Recovery with exact checkout return URL resumes Stripe payment verification
	/** @type {any} */
	let finalizedCall = null;
	harness.finalizeMembershipPaymentIntent = async (args) => {
		finalizedCall = args;
		return {
			ok: true,
			data: { completed: true, membership_id: 'mem-123', payment_status: 'succeeded' }
		};
	};
	harness.verifiedSession = { accessToken: null, user: null, verified: false };

	const recovered = await loadGroupMembership(
		/** @type {any} */ ({
			params: { slug: 'tempe-club' },
			url: returnUrl,
			fetch: async (requestUrl) => {
				if (String(requestUrl).startsWith('/api/v1/groups?')) {
					return makeResponse({
						status: 200,
						body: { data: { id: 'grp-1', slug: 'tempe-club', name: 'Tempe Club' } }
					});
				}
				return makeResponse({ status: 200, body: { data: null } });
			},
			cookies: {},
			setHeaders: createHeadersRecorder().setHeaders
		})
	);
	assert.equal(recovered.group.slug, 'tempe-club');
	assert.equal(finalizedCall?.payload?.payment_intent_id, 'pi_123');
	assert.equal(recovered.payment_redirect?.status, 'succeeded');
	assert.equal(recovered.payment_redirect?.completed, true);
});

test('/volunteer/groups/[slug] loader encodes slug, throws 503 with no-store on upstream/network/JSON/groupError, and 404 only when empty', async () => {
	// Encodes slug in query string and returns 404 when single=maybe returns data: null
	/** @type {string[]} */
	const requestedUrls = [];
	const notFoundErr = await captureError(() =>
		loadVolunteerGroup(
			/** @type {any} */ ({
				params: { slug: 'club & riders/west' },
				fetch: async (url) => {
					requestedUrls.push(String(url));
					return makeResponse({ status: 200, body: { data: null, error: null } });
				},
				setHeaders: createHeadersRecorder().setHeaders
			})
		)
	);
	assert.equal(notFoundErr.status, 404);
	assert.ok(
		requestedUrls[0]?.includes(`slug=eq.${encodeURIComponent('club & riders/west')}`),
		`Expected encoded slug in ${requestedUrls[0]}`
	);

	// Upstream 500, 400, network failure, invalid JSON, and payload groupError -> 503 + no-store
	const failureCases = [
		{
			name: 'HTTP 500',
			fetch: async () => makeResponse({ status: 500, body: { error: 'Server error' } })
		},
		{
			name: 'HTTP 400 backend error',
			fetch: async () =>
				makeResponse({ status: 400, body: { error: 'Unable to complete request.' } })
		},
		{
			name: 'network error',
			fetch: async () => {
				throw new Error('ECONNREFUSED');
			}
		},
		{
			name: 'invalid JSON',
			fetch: async () =>
				makeResponse({
					status: 200,
					ok: true,
					json: async () => {
						throw new SyntaxError('Unexpected end of JSON input');
					}
				})
		},
		{
			name: 'payload groupError',
			fetch: async () =>
				makeResponse({
					status: 200,
					ok: true,
					body: { data: null, error: 'Database read failed' }
				})
		}
	];

	for (const failureCase of failureCases) {
		const recorder = createHeadersRecorder();
		const err = await captureError(() =>
			loadVolunteerGroup(
				/** @type {any} */ ({
					params: { slug: 'phx-spokes' },
					fetch: failureCase.fetch,
					setHeaders: recorder.setHeaders
				})
			)
		);
		assert.equal(err.status, 503, `Expected 503 for ${failureCase.name}`);
		assert.equal(recorder.headers['cache-control'], 'no-store');
	}
});

test('+error.svelte renders temporarily unavailable copy on 503, suppresses unapproved 5xx messages including DB constraints, renders explicitly public 5xx messages, and preserves 404 copy', () => {
	// 503 state always renders fixed reassuring copy without Error details
	harness.errorPageState = {
		status: 503,
		error: { message: 'PGRST503 postgres relation "activity_events" failed', isPublic: true }
	};
	const html503 = render(ErrorPage).body;
	assert.match(html503, /Temporarily\s*<span[^>]*>Unavailable<\/span>/i);
	assert.match(html503, /Try Again/);
	assert.match(html503, /Go Back/);
	assert.match(html503, /Return Home/);
	assert.doesNotMatch(html503, /PGRST503|activity_events|Error details:/i);

	// Generic 500 with routine database constraint messages suppresses Error details and renders Try Again
	const constraintMessages = [
		'duplicate key value violates unique constraint "users_email_key"',
		'insert or update on table "rsvps" violates foreign key constraint "rsvps_user_id_fkey"',
		'null value in column "title" violates not-null constraint',
		'invalid input syntax for type uuid: "not-a-uuid"'
	];
	for (const message of constraintMessages) {
		harness.errorPageState = {
			status: 500,
			error: { message }
		};
		const html500 = render(ErrorPage).body;
		assert.match(html500, /Something went\s*<span[^>]*>wrong<\/span>/i);
		assert.match(html500, /Try Again/);
		assert.doesNotMatch(html500, /Error details:/i);
		assert.ok(
			!html500.includes(message),
			`Expected generic 500 error page not to leak internal message: ${message}`
		);
	}

	// Generic 502 without explicit isPublic approval suppresses Error details and renders Try Again
	harness.errorPageState = {
		status: 502,
		error: { message: 'Upstream gateway returned invalid response' }
	};
	const html502Private = render(ErrorPage).body;
	assert.match(html502Private, /Something went\s*<span[^>]*>wrong<\/span>/i);
	assert.match(html502Private, /Try Again/);
	assert.doesNotMatch(html502Private, /Error details:|Upstream gateway/i);

	// Explicitly approved public 5xx message displays Error details alongside Try Again
	harness.errorPageState = {
		status: 502,
		error: {
			message:
				'Unable to load the complete volunteer roster right now. Please try again in a moment.',
			isPublic: true
		}
	};
	const html502Public = render(ErrorPage).body;
	assert.match(html502Public, /Try Again/);
	assert.ok(
		html502Public.includes(
			'Error details: Unable to load the complete volunteer roster right now. Please try again in a moment.'
		)
	);

	// 404 state omits Try Again and keeps Page Not Found
	harness.errorPageState = {
		status: 404,
		error: { message: 'Ride not found' }
	};
	const html404 = render(ErrorPage).body;
	assert.match(html404, /Page Not\s*<span[^>]*>Found<\/span>/i);
	assert.doesNotMatch(html404, /Try Again/);
	assert.match(html404, /Go Back/);
	assert.match(html404, /Return Home/);
});
