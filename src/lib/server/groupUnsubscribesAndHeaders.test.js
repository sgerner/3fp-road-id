import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path, { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { SESv2Client } from '@aws-sdk/client-sesv2';

const harness = {
	/** @type {{ accessToken: string | null, user: { id: string, email?: string } | null }} */
	session: { accessToken: null, user: null },
	/** @type {any} */
	serviceSupabase: null,
	/** @type {any} */
	requestSupabase: null,
	/** @type {Array<any>} */
	sesCommands: []
};
/** @type {any} */ (globalThis).__groupUnsubscribeHarness = harness;

const MOCK_MODULES = {
	'test-mock:env-private': `
		export const EMAIL_API_SECRET = 'internal-test-secret';
		export const SUPABASE_SERVICE_ROLE_KEY = 'service-role-test-key';
		export const SUPABASE_URL = 'https://example.supabase.co';
		export const AWS_SES_REGION = 'us-west-2';
		export const AWS_REGION = 'us-west-2';
		export const AWS_ACCESS_KEY_ID = 'AKIAIOSFODNN7EXAMPLE';
		export const AWS_SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
		export const AWS_SESSION_TOKEN = '';
		export const AWS_SES_ACCESS_KEY_ID = '';
		export const AWS_SES_SECRET_ACCESS_KEY = '';
		export const AWS_SES_SESSION_TOKEN = '';
		export const AWS_SES_FROM_ADDRESS = 'noreply@3fp.org';
		export const EMAIL_FROM_ADDRESS = '';
		export const DEFAULT_FROM_EMAIL = '';
		export const STRIPE_SECRET_KEY = 'sk_test_123';
		export const STRIPE_WEBHOOK_SECRET = 'whsec_test';
		export const STRIPE_CONNECT_WEBHOOK_SECRET = '';
		export const STRIPE_CONNECT_CLIENT_ID = '';
		export const STRIPE_CONNECT_STATE_SECRET = '';
		export const VERCEL_API_TOKEN = '';
		export const VERCEL_PROJECT_ID = '';
		export const VERCEL_MICROSITE_PROJECT_ID = '';
		export const VERCEL_TEAM_ID = '';
		export const VERCEL_TEAM_SLUG = '';
	`,
	'test-mock:env-public': `
		export const PUBLIC_URL_BASE = 'https://3fp.org';
		export const PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
		export const PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
		export const PUBLIC_STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
		export const PUBLIC_TURNSTILE_SITE_KEY = '';
		export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
	`,
	'test-mock:session': `
		export async function resolveVerifiedSession() {
			return globalThis.__groupUnsubscribeHarness.session;
		}
	`,
	'test-mock:supabase': `
		export function createServiceSupabaseClient() {
			return globalThis.__groupUnsubscribeHarness.serviceSupabase;
		}
		export function createRequestSupabaseClient() {
			return (
				globalThis.__groupUnsubscribeHarness.requestSupabase ||
				globalThis.__groupUnsubscribeHarness.serviceSupabase
			);
		}
	`
};

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env/private') {
			return { shortCircuit: true, url: 'test-mock:env-private' };
		}
		if (specifier === '$app/env/public') {
			return { shortCircuit: true, url: 'test-mock:env-public' };
		}
		if (specifier === '#lib/server/session' || specifier === '#lib/server/session.js') {
			return { shortCircuit: true, url: 'test-mock:session' };
		}
		if (
			specifier === '#lib/server/supabaseClient' ||
			specifier === '#lib/server/supabaseClient.js'
		) {
			return { shortCircuit: true, url: 'test-mock:supabase' };
		}
		if (specifier.startsWith('#lib/')) {
			const relPath = specifier.slice(5);
			if (path.extname(relPath)) {
				return nextResolve(pathToFileURL(path.resolve('src/lib', relPath)).href, context);
			}
			for (const ext of ['.js', '.ts']) {
				const candidate = path.resolve('src/lib', `${relPath}${ext}`);
				try {
					readFileSync(candidate);
					return nextResolve(pathToFileURL(candidate).href, context);
				} catch {
					// Try next extension.
				}
			}
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url in MOCK_MODULES) {
			return {
				shortCircuit: true,
				format: 'module',
				source: MOCK_MODULES[/** @type {keyof typeof MOCK_MODULES} */ (url)]
			};
		}
		return nextLoad(url, context);
	}
});

/**
 * Lightweight in-memory Supabase stub supporting select/eq/in/lt/is/order/limit/maybeSingle/single/update/upsert/insert.
 *
 * @param {Record<string, Array<Record<string, any>>>} [seed]
 * @param {{ updateErrorTables?: string[], selectErrorTables?: string[] }} [options]
 */
function createMockSupabase(seed = {}, { updateErrorTables = [], selectErrorTables = [] } = {}) {
	/** @type {Record<string, Array<Record<string, any>>>} */
	const tables = {};
	for (const [name, rows] of Object.entries(seed)) {
		tables[name] = rows.map((row) => ({ ...row }));
	}
	let writes = 0;

	/**
	 * @param {string} table
	 */
	function from(table) {
		if (!tables[table]) tables[table] = [];

		/** @type {Array<(row: Record<string, any>) => boolean>} */
		const filters = [];
		/** @type {'select' | 'update' | 'insert' | 'upsert'} */
		let mode = 'select';
		/** @type {any} */
		let payload = null;
		/** @type {{ onConflict?: string }} */
		let upsertOpts = {};
		let limitCount = 0;

		function execute() {
			const rows = tables[table];
			const matched = rows.filter((row) => filters.every((fn) => fn(row)));

			if (mode === 'select') {
				if (selectErrorTables.includes(table)) {
					return { data: null, error: { message: 'Simulated database select failure.' } };
				}
				const sliced = limitCount > 0 ? matched.slice(0, limitCount) : matched;
				return { data: sliced.map((row) => ({ ...row })), error: null };
			}

			if (mode === 'update') {
				writes += 1;
				if (updateErrorTables.includes(table)) {
					return { data: null, error: { message: 'Simulated database update failure.' } };
				}
				const updated = matched.map((row) => {
					Object.assign(row, payload);
					return { ...row };
				});
				return { data: updated, error: null };
			}

			if (mode === 'insert') {
				writes += 1;
				const items = Array.isArray(payload) ? payload : [payload];
				const inserted = items.map((item, idx) => {
					const created = { id: item.id || `${table}-${rows.length + idx + 1}`, ...item };
					rows.push(created);
					return { ...created };
				});
				return { data: inserted, error: null };
			}

			if (mode === 'upsert') {
				writes += 1;
				const conflictCols = (upsertOpts.onConflict || 'id')
					.split(',')
					.map((col) => col.trim())
					.filter(Boolean);
				const items = Array.isArray(payload) ? payload : [payload];
				const upserted = items.map((item, idx) => {
					const existing = rows.find((row) =>
						conflictCols.every((col) => row[col] !== undefined && row[col] === item[col])
					);
					if (existing) {
						Object.assign(existing, item);
						return { ...existing };
					}
					const created = { id: item.id || `${table}-${rows.length + idx + 1}`, ...item };
					rows.push(created);
					return { ...created };
				});
				return { data: upserted, error: null };
			}

			return { data: [], error: null };
		}

		const builder = {
			select() {
				return builder;
			},
			/**
			 * @param {string} column
			 * @param {any} value
			 */
			eq(column, value) {
				filters.push((row) => row[column] === value);
				return builder;
			},
			/**
			 * @param {string} column
			 * @param {any[]} values
			 */
			in(column, values) {
				filters.push((row) => values.includes(row[column]));
				return builder;
			},
			/**
			 * @param {string} column
			 * @param {any} value
			 */
			lt(column, value) {
				filters.push((row) => String(row[column] ?? '') < String(value));
				return builder;
			},
			/**
			 * @param {string} column
			 * @param {any} value
			 */
			lte(column, value) {
				filters.push((row) => String(row[column] ?? '') <= String(value));
				return builder;
			},
			/**
			 * @param {string} column
			 * @param {any} value
			 */
			gt(column, value) {
				filters.push((row) => String(row[column] ?? '') > String(value));
				return builder;
			},
			/**
			 * @param {string} column
			 * @param {any} value
			 */
			gte(column, value) {
				filters.push((row) => String(row[column] ?? '') >= String(value));
				return builder;
			},
			/**
			 * @param {string} column
			 * @param {any} value
			 */
			is(column, value) {
				filters.push((row) => (value === null ? row[column] == null : row[column] === value));
				return builder;
			},
			/**
			 * @param {string} column
			 * @param {any} value
			 */
			neq(column, value) {
				filters.push((row) => row[column] !== value);
				return builder;
			},
			order() {
				return builder;
			},
			/**
			 * @param {number} count
			 */
			limit(count) {
				limitCount = count;
				return builder;
			},
			/**
			 * @param {Record<string, any>} values
			 */
			update(values) {
				mode = 'update';
				payload = values;
				return builder;
			},
			/**
			 * @param {any} values
			 */
			insert(values) {
				mode = 'insert';
				payload = values;
				return builder;
			},
			/**
			 * @param {any} values
			 * @param {{ onConflict?: string }} [options]
			 */
			upsert(values, options = {}) {
				mode = 'upsert';
				payload = values;
				upsertOpts = options;
				return builder;
			},
			async maybeSingle() {
				const res = execute();
				if (res.error || !res.data) {
					return { data: null, error: res.error };
				}
				return { data: res.data[0] ?? null, error: null };
			},
			async single() {
				const res = execute();
				if (res.error || !res.data) {
					return { data: null, error: res.error };
				}
				if (!res.data[0]) {
					return { data: null, error: { message: 'Row not found' } };
				}
				return { data: res.data[0], error: null };
			},
			/**
			 * @param {(value: any) => any} onFulfilled
			 * @param {(reason: any) => any} [onRejected]
			 */
			then(onFulfilled, onRejected) {
				return Promise.resolve(execute()).then(onFulfilled, onRejected);
			}
		};

		return builder;
	}

	return {
		tables,
		from,
		getWriteCount: () => writes
	};
}

const ownerUnsubscribeRoute =
	await import('../../routes/groups/[slug]/manage/membership/unsubscribe-owner-payments/+page.server.js');
const studioProgramRoute =
	await import('../../routes/api/groups/[slug]/membership/program/+server.js');
const newsletterUnsubscribePage =
	await import('../../routes/groups/[slug]/email/unsubscribe/[token]/+page.server.js');
const newsletterUnsubscribeApi =
	await import('../../routes/api/groups/[slug]/email/unsubscribe/[token]/+server.js');
const emailV1Api = await import('../../routes/api/v1/email/+server.ts');
const { sendGroupManagedEmail } = await import('./groupEmailDomains.js');
const { attemptGroupSubscriberWelcome } = await import('./groupSubscriberWelcome.js');
const { createMemberCampaignUnsubscribeToken } = await import('./emailUnsubscribeTokens.js');
const { executeGroupNewsletterUnsubscribe, validateGroupNewsletterUnsubscribe } =
	await import('./groupEmailUnsubscribe.js');
const { getMembershipProgramForViewer, sendMembershipEmailCampaignNow } =
	await import('./memberships.js');
const { handle: serverHandle } = await import('../../hooks.server.js');

const VALID_TOKEN_A = '11111111-2222-4333-8444-555555555555';
const VALID_TOKEN_B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

test('validateGroupNewsletterUnsubscribe returns consistent 404 and 503 payloads and preserves check ordering when serviceSupabase is null', async () => {
	const validMemberToken = createMemberCampaignUnsubscribeToken({
		groupId: 'group-1',
		groupSlug: 'tempe-riders',
		userId: 'member-1',
		email: 'member@example.org'
	});

	// 1. Invalid tokens return 404 invalid_token even when serviceSupabase is null.
	const invalidMemberResult = await validateGroupNewsletterUnsubscribe({
		serviceSupabase: null,
		slug: 'tempe-riders',
		token: 'm1.not-a-valid-signature'
	});
	const invalidSubscriberResult = await validateGroupNewsletterUnsubscribe({
		serviceSupabase: null,
		slug: 'tempe-riders',
		token: 'not-a-uuid'
	});
	const expectedInvalidToken = {
		ok: false,
		status: 404,
		code: 'invalid_token',
		error: 'This unsubscribe link is invalid or expired.'
	};
	assert.deepEqual(invalidMemberResult, expectedInvalidToken);
	assert.deepEqual(invalidSubscriberResult, expectedInvalidToken);
	assert.notEqual(
		invalidMemberResult,
		invalidSubscriberResult,
		'error helper must return fresh objects'
	);

	// 2. Valid tokens with null serviceSupabase or failing queries return identical 503 unavailable payloads.
	const nullSupabaseMemberResult = await validateGroupNewsletterUnsubscribe({
		serviceSupabase: null,
		slug: 'tempe-riders',
		token: validMemberToken
	});
	const nullSupabaseSubscriberResult = await validateGroupNewsletterUnsubscribe({
		serviceSupabase: null,
		slug: 'tempe-riders',
		token: VALID_TOKEN_A
	});
	const groupQueryErrorDb = createMockSupabase({}, { selectErrorTables: ['groups'] });
	const groupErrorMemberResult = await validateGroupNewsletterUnsubscribe({
		serviceSupabase: groupQueryErrorDb,
		slug: 'tempe-riders',
		token: validMemberToken
	});
	const groupErrorSubscriberResult = await validateGroupNewsletterUnsubscribe({
		serviceSupabase: groupQueryErrorDb,
		slug: 'tempe-riders',
		token: VALID_TOKEN_A
	});
	const expectedUnavailable = {
		ok: false,
		status: 503,
		code: 'unavailable',
		error: 'Unsubscribe is temporarily unavailable. Please try again shortly.'
	};
	assert.deepEqual(nullSupabaseMemberResult, expectedUnavailable);
	assert.deepEqual(nullSupabaseSubscriberResult, expectedUnavailable);
	assert.deepEqual(groupErrorMemberResult, expectedUnavailable);
	assert.deepEqual(groupErrorSubscriberResult, expectedUnavailable);
	assert.notEqual(
		nullSupabaseMemberResult,
		nullSupabaseSubscriberResult,
		'unavailable helper must return fresh objects'
	);

	// 3. Missing group returns identical 404 group_not_found payloads for both member and subscriber tokens.
	const missingGroupDb = createMockSupabase({
		groups: [{ id: 'other-group', slug: 'tempe-riders', name: 'Tempe Riders' }]
	});
	const memberGroupNotFound = await validateGroupNewsletterUnsubscribe({
		serviceSupabase: missingGroupDb,
		slug: 'tempe-riders',
		token: validMemberToken
	});
	const subscriberGroupNotFound = await validateGroupNewsletterUnsubscribe({
		serviceSupabase: missingGroupDb,
		slug: 'does-not-exist',
		token: VALID_TOKEN_A
	});
	const expectedGroupNotFound = {
		ok: false,
		status: 404,
		code: 'group_not_found',
		error: 'This unsubscribe link is invalid or expired.'
	};
	assert.deepEqual(memberGroupNotFound, expectedGroupNotFound);
	assert.deepEqual(subscriberGroupNotFound, expectedGroupNotFound);
	assert.notEqual(
		memberGroupNotFound,
		subscriberGroupNotFound,
		'group_not_found helper must return fresh objects'
	);
});

test('validateGroupNewsletterUnsubscribe returns expected 200 shapes for member and subscriber tokens and preserves distinct token_mismatch messages', async () => {
	const db = createMockSupabase({
		groups: [
			{
				id: 'group-1',
				slug: 'tempe-riders',
				name: 'Tempe Riders',
				microsite_slug: 'temperiders'
			},
			{
				id: 'group-2',
				slug: 'fallback-club',
				name: '',
				microsite_slug: ''
			}
		],
		profiles: [{ user_id: 'member-1', metadata: {} }],
		group_email_subscribers: [
			{
				id: 'sub-1',
				group_id: 'group-2',
				email: 'rider@example.org',
				status: 'subscribed',
				unsubscribe_token: VALID_TOKEN_A,
				unsubscribed_at: null
			}
		]
	});

	const memberToken = createMemberCampaignUnsubscribeToken({
		groupId: 'group-1',
		groupSlug: 'tempe-riders',
		userId: 'member-1',
		email: 'member@example.org'
	});

	const memberResult = await validateGroupNewsletterUnsubscribe({
		serviceSupabase: db,
		slug: 'tempe-riders',
		token: memberToken
	});
	assert.deepEqual(memberResult, {
		ok: true,
		status: 200,
		kind: 'member',
		group: {
			id: 'group-1',
			slug: 'tempe-riders',
			name: 'Tempe Riders',
			microsite_slug: 'temperiders'
		},
		subscriber: {
			id: 'member-1',
			group_id: 'group-1',
			status: 'subscribed',
			alreadyUnsubscribed: false
		},
		memberTarget: {
			userId: 'member-1',
			email: 'member@example.org'
		},
		returnHref: '/temperiders',
		returnLabel: 'Visit Tempe Riders'
	});

	const subscriberResult = await validateGroupNewsletterUnsubscribe({
		serviceSupabase: db,
		slug: 'fallback-club',
		token: VALID_TOKEN_A
	});
	assert.deepEqual(subscriberResult, {
		ok: true,
		status: 200,
		kind: 'subscriber',
		group: {
			id: 'group-2',
			slug: 'fallback-club',
			name: 'fallback-club',
			microsite_slug: null
		},
		subscriber: {
			id: 'sub-1',
			group_id: 'group-2',
			status: 'subscribed',
			alreadyUnsubscribed: false
		},
		returnHref: '/groups/fallback-club',
		returnLabel: 'Back to group'
	});
	assert.equal('memberTarget' in subscriberResult, false);

	// Validation token_mismatch keeps its group-specific message.
	const validateMismatch = await validateGroupNewsletterUnsubscribe({
		serviceSupabase: db,
		slug: 'tempe-riders',
		token: VALID_TOKEN_A
	});
	assert.deepEqual(validateMismatch, {
		ok: false,
		status: 404,
		code: 'token_mismatch',
		error: 'This unsubscribe link is invalid or belongs to a different group.'
	});

	// Execution token_mismatch (when subscriber disappears before update) keeps its generic message.
	const baseFrom = db.from.bind(db);
	const vanishingUpdateDb = {
		from(/** @type {string} */ table) {
			const builder = baseFrom(table);
			if (table === 'group_email_subscribers') {
				const originalUpdate = builder.update.bind(builder);
				builder.update = (/** @type {Record<string, any>} */ values) => {
					originalUpdate(values);
					builder.maybeSingle = async () => ({ data: null, error: null });
					return builder;
				};
			}
			return builder;
		}
	};
	const executeMismatch = await executeGroupNewsletterUnsubscribe({
		serviceSupabase: vanishingUpdateDb,
		slug: 'fallback-club',
		token: VALID_TOKEN_A
	});
	assert.deepEqual(executeMismatch, {
		ok: false,
		status: 404,
		code: 'token_mismatch',
		error: 'This unsubscribe link is invalid or expired.'
	});
});

test('member campaign unsubscribe reports unavailable if its subscriber row cannot be updated', async () => {
	const db = createMockSupabase(
		{
			groups: [{ id: 'group-1', slug: 'tempe-riders', name: 'Tempe Riders' }],
			profiles: [{ user_id: 'member-1', metadata: {} }],
			group_email_subscribers: [
				{
					id: 'subscriber-1',
					group_id: 'group-1',
					email: 'member@example.org',
					status: 'subscribed'
				}
			]
		},
		{ updateErrorTables: ['group_email_subscribers'] }
	);
	const token = createMemberCampaignUnsubscribeToken({
		groupId: 'group-1',
		groupSlug: 'tempe-riders',
		userId: 'member-1',
		email: 'member@example.org'
	});

	const result = await executeGroupNewsletterUnsubscribe({
		serviceSupabase: db,
		slug: 'tempe-riders',
		token
	});

	assert.equal(result.ok, false);
	assert.equal(result.status, 503);
	assert.equal(
		db.tables.profiles[0].metadata.notification_preferences.membership_campaign_emails['group-1'],
		false
	);
	assert.equal(db.tables.group_email_subscribers[0].status, 'subscribed');
});

test('owner payment unsubscribe GET/POST and Membership Studio PATCH toggle membership_owner_payment_emails in place', async () => {
	const db = createMockSupabase({
		groups: [{ id: 'group-1', slug: 'tempe-riders', name: 'Tempe Riders' }],
		profiles: [{ user_id: 'owner-1', metadata: {} }],
		group_members: [
			{
				id: 'gm-owner',
				group_id: 'group-1',
				user_id: 'owner-1',
				role: 'owner'
			},
			{
				id: 'gm-admin',
				group_id: 'group-1',
				user_id: 'admin-1',
				role: 'admin'
			}
		],
		group_membership_programs: [
			{
				id: 'prog-1',
				group_id: 'group-1',
				enabled: true,
				access_mode: 'public',
				contribution_mode: 'paid',
				default_currency: 'usd',
				policy_version: 1
			}
		],
		group_membership_tiers: [],
		group_membership_form_fields: []
	});
	harness.serviceSupabase = db;
	harness.requestSupabase = db;
	harness.session = { accessToken: null, user: null };

	// 1. Unknown group slug returns HTTP 404 on GET.
	/** @type {Record<string, string>} */
	const headersSeen = {};
	await assert.rejects(
		() =>
			ownerUnsubscribeRoute.load(
				/** @type {any} */ ({
					params: { slug: 'does-not-exist' },
					cookies: {},
					setHeaders: (/** @type {Record<string, string>} */ h) => Object.assign(headersSeen, h)
				})
			),
		(/** @type {any} */ err) => err?.status === 404
	);

	// 2. Signed-out GET is read-only and returns group info + studio deep link.
	const signedOutLoad = await ownerUnsubscribeRoute.load(
		/** @type {any} */ ({
			params: { slug: 'tempe-riders' },
			cookies: {},
			setHeaders: (/** @type {Record<string, string>} */ h) => Object.assign(headersSeen, h)
		})
	);
	assert.ok(signedOutLoad);
	assert.equal(signedOutLoad.group.name, 'Tempe Riders');
	assert.equal(signedOutLoad.isAuthenticated, false);
	assert.equal(signedOutLoad.isOwner, false);
	assert.equal(signedOutLoad.studioHref, '/groups/tempe-riders/manage/membership?view=program');
	assert.equal(headersSeen['cache-control'], 'private, no-store');
	assert.equal(headersSeen['referrer-policy'], 'same-origin');
	assert.equal(db.getWriteCount(), 0, 'GET must remain strictly read-only');

	// 3. Signed-in non-owner sees isOwner: false and gets 403 on POST.
	harness.session = { accessToken: 'tok-admin', user: { id: 'admin-1' } };
	const nonOwnerLoad = await ownerUnsubscribeRoute.load(
		/** @type {any} */ ({
			params: { slug: 'tempe-riders' },
			cookies: {},
			setHeaders: () => {}
		})
	);
	assert.ok(nonOwnerLoad);
	assert.equal(nonOwnerLoad.isAuthenticated, true);
	assert.equal(nonOwnerLoad.isOwner, false);

	const nonOwnerPost = /** @type {any} */ (
		await ownerUnsubscribeRoute.actions.default(
			/** @type {any} */ ({
				params: { slug: 'tempe-riders' },
				cookies: {},
				setHeaders: () => {},
				request: new Request(
					'https://3fp.org/groups/tempe-riders/manage/membership/unsubscribe-owner-payments',
					{
						method: 'POST',
						headers: { 'content-type': 'application/x-www-form-urlencoded' },
						body: 'enabled=false'
					}
				)
			})
		)
	);
	assert.equal(nonOwnerPost.status, 403);

	// 4. Signed-in owner loads active alert status, disables via POST, and re-enables via POST.
	harness.session = { accessToken: 'tok-owner', user: { id: 'owner-1' } };
	const ownerLoad = await ownerUnsubscribeRoute.load(
		/** @type {any} */ ({
			params: { slug: 'tempe-riders' },
			cookies: {},
			setHeaders: () => {}
		})
	);
	assert.ok(ownerLoad);
	assert.equal(ownerLoad.isOwner, true);
	assert.equal(ownerLoad.paymentEmailsEnabled, true);

	const disableRes = /** @type {any} */ (
		await ownerUnsubscribeRoute.actions.default(
			/** @type {any} */ ({
				params: { slug: 'tempe-riders' },
				cookies: {},
				setHeaders: () => {},
				request: new Request(
					'https://3fp.org/groups/tempe-riders/manage/membership/unsubscribe-owner-payments',
					{
						method: 'POST',
						headers: { 'content-type': 'application/x-www-form-urlencoded' },
						body: 'enabled=false'
					}
				)
			})
		)
	);
	assert.equal(disableRes.updated, true);
	assert.equal(disableRes.unsubscribed, true);
	assert.equal(disableRes.paymentEmailsEnabled, false);
	assert.equal(
		db.tables.profiles[0].metadata.notification_preferences.membership_owner_payment_emails[
			'group-1'
		],
		false
	);

	const reenableRes = /** @type {any} */ (
		await ownerUnsubscribeRoute.actions.default(
			/** @type {any} */ ({
				params: { slug: 'tempe-riders' },
				cookies: {},
				setHeaders: () => {},
				request: new Request(
					'https://3fp.org/groups/tempe-riders/manage/membership/unsubscribe-owner-payments',
					{
						method: 'POST',
						headers: { 'content-type': 'application/x-www-form-urlencoded' },
						body: 'enabled=true'
					}
				)
			})
		)
	);
	assert.equal(reenableRes.updated, true);
	assert.equal(reenableRes.unsubscribed, false);
	assert.equal(reenableRes.paymentEmailsEnabled, true);
	assert.equal(
		db.tables.profiles[0].metadata.notification_preferences.membership_owner_payment_emails[
			'group-1'
		],
		true
	);

	// 5. Membership Studio PATCH endpoint mutes and restores owner_payment_emails_enabled.
	const patchMuteRes = await studioProgramRoute.PATCH(
		/** @type {any} */ ({
			params: { slug: 'tempe-riders' },
			cookies: {},
			request: new Request('https://3fp.org/api/groups/tempe-riders/membership/program', {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ owner_payment_emails_enabled: false })
			})
		})
	);
	assert.equal(patchMuteRes.status, 200);
	const patchMutePayload = await patchMuteRes.json();
	assert.equal(patchMutePayload.data.owner_payment_emails_enabled, false);
	assert.equal(
		db.tables.profiles[0].metadata.notification_preferences.membership_owner_payment_emails[
			'group-1'
		],
		false
	);

	const viewerProgram = await getMembershipProgramForViewer({
		cookies: {},
		groupSlug: 'tempe-riders',
		includeInactive: true
	});
	assert.equal(viewerProgram.ok, true);
	if (viewerProgram.ok) {
		assert.equal(viewerProgram.data.is_owner, true);
		assert.equal(viewerProgram.data.owner_payment_emails_enabled, false);
	}

	// 6. Verify UI templates include in-place open-login, studio deep link, and Payment Status toggle.
	const ownerPageSource = readFileSync(
		resolve('src/routes/groups/[slug]/manage/membership/unsubscribe-owner-payments/+page@.svelte'),
		'utf8'
	);
	assert.match(ownerPageSource, /CustomEvent\('open-login'\)/);
	assert.match(ownerPageSource, /\/manage\/membership\?view=program/);

	const studioPageSource = readFileSync(
		resolve('src/routes/groups/[slug]/manage/membership/+page.svelte'),
		'utf8'
	);
	const [, afterPaymentStatus = ''] = studioPageSource.split(
		'aria-labelledby="payment-status-heading"'
	);
	assert.match(afterPaymentStatus, /data-testid="owner-payment-alerts-toggle"/);
});

test('newsletter unsubscribe API GET redirects 303 read-only, .app-shell page validates slug/token on GET+POST, and RFC 8058 POST works unauthenticated', async () => {
	const db = createMockSupabase({
		groups: [
			{
				id: 'group-a',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group',
				microsite_slug: 'biketempe'
			},
			{
				id: 'group-b',
				slug: 'mesa-velo',
				name: 'Mesa Velo',
				microsite_slug: null
			},
			{
				id: 'group-custom',
				slug: 'custom-domain-club',
				name: 'Custom Domain Club',
				microsite_slug: 'customclub'
			}
		],
		group_site_domains: [
			{
				id: 'dom-1',
				group_id: 'group-custom',
				domain: 'rides.customclub.org',
				status: 'active'
			}
		],
		group_email_subscribers: [
			{
				id: 'sub-a',
				group_id: 'group-a',
				email: 'rider-a@example.org',
				status: 'subscribed',
				unsubscribe_token: VALID_TOKEN_A,
				unsubscribed_at: null
			},
			{
				id: 'sub-b',
				group_id: 'group-b',
				email: 'rider-b@example.org',
				status: 'subscribed',
				unsubscribe_token: VALID_TOKEN_B,
				unsubscribed_at: null
			},
			{
				id: 'sub-custom',
				group_id: 'group-custom',
				email: 'rider-c@example.org',
				status: 'subscribed',
				unsubscribe_token: 'cccccccc-dddd-4eee-8fff-000000000000',
				unsubscribed_at: null
			}
		]
	});
	harness.serviceSupabase = db;
	harness.requestSupabase = db;
	harness.session = { accessToken: null, user: null };

	// 1. Browser GET on /api/groups/[slug]/email/unsubscribe/[token] redirects 303 read-only.
	const coreRedirect = await newsletterUnsubscribeApi.GET(
		/** @type {any} */ ({
			params: { slug: 'tempe-bicycle-action-group', token: VALID_TOKEN_A },
			url: new URL(
				`https://3fp.org/api/groups/tempe-bicycle-action-group/email/unsubscribe/${VALID_TOKEN_A}`
			)
		})
	);
	assert.equal(coreRedirect.status, 303);
	assert.equal(
		coreRedirect.headers.get('location'),
		`/groups/tempe-bicycle-action-group/email/unsubscribe/${VALID_TOKEN_A}`
	);
	assert.equal(coreRedirect.headers.get('cache-control'), 'private, no-store');
	assert.equal(coreRedirect.headers.get('referrer-policy'), 'no-referrer');

	const micrositeRedirect = await newsletterUnsubscribeApi.GET(
		/** @type {any} */ ({
			params: { slug: 'tempe-bicycle-action-group', token: VALID_TOKEN_A },
			url: new URL(
				`https://biketempe.3fp.bike/api/groups/tempe-bicycle-action-group/email/unsubscribe/${VALID_TOKEN_A}`
			)
		})
	);
	assert.equal(micrositeRedirect.status, 303);
	assert.equal(
		micrositeRedirect.headers.get('location'),
		`https://3fp.org/groups/tempe-bicycle-action-group/email/unsubscribe/${VALID_TOKEN_A}`
	);
	assert.equal(db.getWriteCount(), 0, 'API GET redirect must not mutate subscribers');

	// 2. .app-shell GET throws HTTP 404 on invalid UUID or token belonging to another club.
	await assert.rejects(
		() =>
			newsletterUnsubscribePage.load(
				/** @type {any} */ ({
					params: { slug: 'tempe-bicycle-action-group', token: 'not-a-uuid' },
					setHeaders: () => {}
				})
			),
		(/** @type {any} */ err) => err?.status === 404
	);

	await assert.rejects(
		() =>
			newsletterUnsubscribePage.load(
				/** @type {any} */ ({
					params: { slug: 'tempe-bicycle-action-group', token: VALID_TOKEN_B },
					setHeaders: () => {}
				})
			),
		(/** @type {any} */ err) => err?.status === 404
	);
	assert.equal(db.tables.group_email_subscribers[1].status, 'subscribed');

	// 3. Valid GET on .app-shell page is read-only and resolves canonical return links.
	const pageLoadMicrosite = await newsletterUnsubscribePage.load(
		/** @type {any} */ ({
			params: { slug: 'tempe-bicycle-action-group', token: VALID_TOKEN_A },
			setHeaders: () => {}
		})
	);
	assert.ok(pageLoadMicrosite?.group);
	assert.equal(pageLoadMicrosite.group.name, 'Tempe Bicycle Action Group');
	assert.equal(pageLoadMicrosite.alreadyUnsubscribed, false);
	assert.equal(pageLoadMicrosite.returnHref, '/biketempe');
	assert.equal(db.tables.group_email_subscribers[0].status, 'subscribed');

	const pageLoadGroupFallback = await newsletterUnsubscribePage.load(
		/** @type {any} */ ({
			params: { slug: 'mesa-velo', token: VALID_TOKEN_B },
			setHeaders: () => {}
		})
	);
	assert.equal(pageLoadGroupFallback.returnHref, '/groups/mesa-velo');

	const pageLoadCustomDomain = await newsletterUnsubscribePage.load(
		/** @type {any} */ ({
			params: {
				slug: 'custom-domain-club',
				token: 'cccccccc-dddd-4eee-8fff-000000000000'
			},
			setHeaders: () => {}
		})
	);
	assert.equal(pageLoadCustomDomain.returnHref, 'https://rides.customclub.org');

	// 4. Cross-club POST on .app-shell page returns 404 fail without unsubscribing other club.
	const mismatchPost = /** @type {any} */ (
		await newsletterUnsubscribePage.actions.default(
			/** @type {any} */ ({
				params: { slug: 'tempe-bicycle-action-group', token: VALID_TOKEN_B },
				setHeaders: () => {}
			})
		)
	);
	assert.equal(mismatchPost.status, 404);
	assert.equal(mismatchPost.data.notFound, true);
	assert.equal(db.tables.group_email_subscribers[1].status, 'subscribed');

	// 5. Valid POST on .app-shell page unsubscribes and returns group name + canonical return link.
	const validPagePost = /** @type {any} */ (
		await newsletterUnsubscribePage.actions.default(
			/** @type {any} */ ({
				params: { slug: 'tempe-bicycle-action-group', token: VALID_TOKEN_A },
				setHeaders: () => {}
			})
		)
	);
	assert.equal(validPagePost.unsubscribed, true);
	assert.equal(validPagePost.group.name, 'Tempe Bicycle Action Group');
	assert.equal(validPagePost.returnHref, '/biketempe');
	assert.equal(db.tables.group_email_subscribers[0].status, 'unsubscribed');
	assert.ok(db.tables.group_email_subscribers[0].unsubscribed_at);

	// 6. Verify +error.svelte and +page.svelte 404/success structure.
	const errorSvelte = readFileSync(
		resolve('src/routes/groups/[slug]/email/unsubscribe/[token]/+error.svelte'),
		'utf8'
	);
	assert.match(errorSvelte, /href="\/groups"/);
	assert.equal(errorSvelte.includes('type="submit"'), false);

	const pageSvelte = readFileSync(
		resolve('src/routes/groups/[slug]/email/unsubscribe/[token]/+page.svelte'),
		'utf8'
	);
	const [notFoundBranch] = pageSvelte.split('{:else if isUnsubscribed}');
	assert.match(notFoundBranch, /href="\/groups"/);
	assert.equal(notFoundBranch.includes('type="submit"'), false);

	// 7. RFC 8058 One-Click POST on /api/groups/[slug]/email/unsubscribe/[token] (including production CSRF hook).
	const wrongClubOneClick = await newsletterUnsubscribeApi.POST(
		/** @type {any} */ ({
			params: { slug: 'tempe-bicycle-action-group', token: VALID_TOKEN_B },
			url: new URL(
				`https://3fp.org/api/groups/tempe-bicycle-action-group/email/unsubscribe/${VALID_TOKEN_B}`
			),
			request: new Request(
				`https://3fp.org/api/groups/tempe-bicycle-action-group/email/unsubscribe/${VALID_TOKEN_B}`,
				{
					method: 'POST',
					headers: { 'content-type': 'application/x-www-form-urlencoded' },
					body: 'List-Unsubscribe=One-Click'
				}
			)
		})
	);
	assert.equal(wrongClubOneClick.status, 404);
	assert.equal(db.tables.group_email_subscribers[1].status, 'subscribed');

	const missingOneClickParam = await newsletterUnsubscribeApi.POST(
		/** @type {any} */ ({
			params: { slug: 'mesa-velo', token: VALID_TOKEN_B },
			url: new URL(`https://3fp.org/api/groups/mesa-velo/email/unsubscribe/${VALID_TOKEN_B}`),
			request: new Request(
				`https://3fp.org/api/groups/mesa-velo/email/unsubscribe/${VALID_TOKEN_B}`,
				{
					method: 'POST',
					headers: { 'content-type': 'application/x-www-form-urlencoded' },
					body: ''
				}
			)
		})
	);
	assert.equal(missingOneClickParam.status, 400);
	assert.equal(db.tables.group_email_subscribers[1].status, 'subscribed');

	const prevNodeEnv = process.env.NODE_ENV;
	process.env.NODE_ENV = 'production';
	try {
		// Originless RFC 8058 POST passes hooks.server.js in production and unsubscribes.
		const prodOneClickUrl = new URL(
			`https://3fp.org/api/groups/mesa-velo/email/unsubscribe/${VALID_TOKEN_B}`
		);
		const prodOneClickReq = new Request(prodOneClickUrl, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: 'List-Unsubscribe=One-Click'
		});
		const prodOneClickRes = await serverHandle({
			event: /** @type {any} */ ({
				url: prodOneClickUrl,
				request: prodOneClickReq,
				locals: {},
				route: { id: '/api/groups/[slug]/email/unsubscribe/[token]' }
			}),
			resolve: async () =>
				newsletterUnsubscribeApi.POST(
					/** @type {any} */ ({
						params: { slug: 'mesa-velo', token: VALID_TOKEN_B },
						url: prodOneClickUrl,
						request: prodOneClickReq
					})
				)
		});
		assert.equal(prodOneClickRes.status, 200);
		assert.equal(db.tables.group_email_subscribers[1].status, 'unsubscribed');

		// Cross-site form POST to non-exempt page action is still blocked with 403 by hooks.server.js!
		const crossSiteUrl = new URL(
			`https://3fp.org/groups/mesa-velo/email/unsubscribe/${VALID_TOKEN_B}`
		);
		const crossSiteRes = await serverHandle({
			event: /** @type {any} */ ({
				url: crossSiteUrl,
				request: new Request(crossSiteUrl, {
					method: 'POST',
					headers: {
						'content-type': 'application/x-www-form-urlencoded',
						origin: 'https://evil.example'
					},
					body: ''
				}),
				locals: {},
				route: { id: '/groups/[slug]/email/unsubscribe/[token]' }
			}),
			resolve: async () => new Response('should not reach', { status: 200 })
		});
		assert.equal(crossSiteRes.status, 403);
	} finally {
		process.env.NODE_ENV = prevNodeEnv;
	}
});

test('attaches RFC 8058 List-Unsubscribe and List-Unsubscribe-Post headers in SES sends for welcome and campaign emails', async () => {
	const originalSesSend = SESv2Client.prototype.send;
	/** @type {Array<any>} */
	const capturedInputs = [];
	SESv2Client.prototype.send = /** @type {any} */ (
		async function mockSend(/** @type {any} */ command) {
			capturedInputs.push(command.input);
			return { MessageId: `ses-msg-${capturedInputs.length}` };
		}
	);

	try {
		// 1. Direct sendGroupManagedEmail attaches List-Unsubscribe headers when unsubscribeUrl is passed.
		await sendGroupManagedEmail({
			to: 'subscriber@example.org',
			subject: 'Club newsletter',
			text: 'Hello cyclists',
			html: '<p>Hello cyclists</p>',
			fromAddress: 'updates@rides.biketempe.org',
			unsubscribeUrl: `https://3fp.org/api/groups/tbag/email/unsubscribe/${VALID_TOKEN_A}`
		});
		assert.deepEqual(capturedInputs.at(-1)?.Content?.Simple?.Headers, [
			{
				Name: 'List-Unsubscribe',
				Value: `<https://3fp.org/api/groups/tbag/email/unsubscribe/${VALID_TOKEN_A}>`
			},
			{
				Name: 'List-Unsubscribe-Post',
				Value: 'List-Unsubscribe=One-Click'
			}
		]);

		// 2. /api/v1/email attaches List-Unsubscribe headers for internal capability requests.
		const internalEmailRes = await emailV1Api.POST(
			/** @type {any} */ ({
				request: new Request('https://3fp.org/api/v1/email', {
					method: 'POST',
					headers: {
						'content-type': 'application/json',
						'x-internal-email-secret': 'internal-test-secret'
					},
					body: JSON.stringify({
						to: 'welcome@example.org',
						subject: 'Welcome to TBAG',
						text: 'Welcome aboard',
						html: '<p>Welcome aboard</p>',
						unsubscribeUrl: `https://3fp.org/api/groups/tbag/email/unsubscribe/${VALID_TOKEN_B}`
					})
				}),
				cookies: {},
				getClientAddress: () => '198.51.100.55'
			})
		);
		assert.equal(internalEmailRes.status, 202);
		assert.deepEqual(capturedInputs.at(-1)?.Content?.Simple?.Headers, [
			{
				Name: 'List-Unsubscribe',
				Value: `<https://3fp.org/api/groups/tbag/email/unsubscribe/${VALID_TOKEN_B}>`
			},
			{
				Name: 'List-Unsubscribe-Post',
				Value: 'List-Unsubscribe=One-Click'
			}
		]);

		// 3. attemptGroupSubscriberWelcome wires List-Unsubscribe on both fallback (/api/v1/email) and managed domain paths.
		const welcomeDb = createMockSupabase({
			group_site_configs: [],
			group_email_sending_domains: [],
			group_email_subscribers: [
				{
					id: 'sub-welcome-fallback',
					group_id: 'group-welcome',
					email: 'new-rider@example.org',
					first_name: 'Sam',
					status: 'subscribed',
					unsubscribe_token: VALID_TOKEN_A,
					welcome_email_status: 'pending',
					welcome_email_attempts: 0
				},
				{
					id: 'sub-welcome-managed',
					group_id: 'group-welcome',
					email: 'managed-rider@example.org',
					first_name: 'Alex',
					status: 'subscribed',
					unsubscribe_token: VALID_TOKEN_B,
					welcome_email_status: 'pending',
					welcome_email_attempts: 0
				}
			]
		});
		harness.serviceSupabase = welcomeDb;

		/** @type {typeof fetch} */
		const localEmailFetch = async (input, init) => {
			const targetUrl =
				typeof input === 'string'
					? new URL(input, 'https://3fp.org')
					: input instanceof URL
						? input
						: new URL(input.url);
			return emailV1Api.POST(
				/** @type {any} */ ({
					request: new Request(targetUrl, init),
					cookies: {},
					getClientAddress: () => '198.51.100.56'
				})
			);
		};

		const fallbackWelcome = await attemptGroupSubscriberWelcome({
			serviceSupabase: welcomeDb,
			group: {
				id: 'group-welcome',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group'
			},
			subscriberId: 'sub-welcome-fallback',
			origin: 'https://3fp.org',
			fetchImpl: localEmailFetch
		});
		assert.equal(fallbackWelcome.ok, true);
		assert.equal(fallbackWelcome.sent, true);
		assert.deepEqual(capturedInputs.at(-1)?.Content?.Simple?.Headers, [
			{
				Name: 'List-Unsubscribe',
				Value: `<https://3fp.org/api/groups/tempe-bicycle-action-group/email/unsubscribe/${VALID_TOKEN_A}>`
			},
			{
				Name: 'List-Unsubscribe-Post',
				Value: 'List-Unsubscribe=One-Click'
			}
		]);

		welcomeDb.tables.group_email_sending_domains.push({
			id: 'sender-dom-1',
			group_id: 'group-welcome',
			domain: 'mail.biketempe.org',
			from_local_part: 'hello',
			from_name: 'TBAG',
			reply_to_email: 'hello@mail.biketempe.org',
			ses_verified_for_sending: true,
			is_default: true
		});

		const managedWelcome = await attemptGroupSubscriberWelcome({
			serviceSupabase: welcomeDb,
			group: {
				id: 'group-welcome',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group'
			},
			subscriberId: 'sub-welcome-managed',
			origin: 'https://3fp.org',
			fetchImpl: localEmailFetch
		});
		assert.equal(managedWelcome.ok, true);
		assert.equal(managedWelcome.sent, true);
		assert.deepEqual(capturedInputs.at(-1)?.Content?.Simple?.Headers, [
			{
				Name: 'List-Unsubscribe',
				Value: `<https://3fp.org/api/groups/tempe-bicycle-action-group/email/unsubscribe/${VALID_TOKEN_B}>`
			},
			{
				Name: 'List-Unsubscribe-Post',
				Value: 'List-Unsubscribe=One-Click'
			}
		]);

		// 4. sendMembershipEmailCampaignNow attaches List-Unsubscribe for subscriber recipients and omits it for member-only recipients.
		const campaignDb = createMockSupabase({
			groups: [
				{
					id: 'group-camp',
					slug: 'tempe-bicycle-action-group',
					name: 'Tempe Bicycle Action Group'
				}
			],
			group_members: [
				{
					id: 'gm-camp-owner',
					group_id: 'group-camp',
					user_id: 'owner-camp',
					role: 'owner'
				}
			],
			group_membership_programs: [
				{
					id: 'prog-camp',
					group_id: 'group-camp',
					enabled: true,
					policy_version: 1
				}
			],
			group_email_sending_domains: [
				{
					id: 'sender-camp-1',
					group_id: 'group-camp',
					domain: 'mail.biketempe.org',
					from_local_part: 'updates',
					from_name: 'TBAG Updates',
					reply_to_email: 'updates@mail.biketempe.org',
					ses_verified_for_sending: true,
					is_default: true
				}
			],
			group_memberships: [
				{
					id: 'mem-1',
					group_id: 'group-camp',
					user_id: 'member-user-1',
					tier_id: 'tier-1',
					status: 'active',
					contact_email: 'member-only@example.org'
				}
			],
			group_membership_tiers: [{ id: 'tier-1', group_id: 'group-camp', name: 'Annual Member' }],
			profiles: [
				{ user_id: 'member-user-1', full_name: 'Casey Member', email: 'member-only@example.org' }
			],
			group_email_subscribers: [
				{
					id: 'sub-camp-1',
					group_id: 'group-camp',
					email: 'sub-only@example.org',
					first_name: 'Taylor',
					status: 'subscribed',
					unsubscribe_token: VALID_TOKEN_A
				}
			],
			group_membership_emails: [
				{
					id: 'camp-1',
					group_id: 'group-camp',
					campaign_name: 'October Ride Digest',
					status: 'draft',
					subject_template: 'Hello {{first_name}}',
					body_template: '<p>See you on the road!</p>',
					audience_filters: {
						subscribers: true,
						statuses: ['active'],
						sender_domain_id: 'sender-camp-1'
					}
				}
			],
			group_membership_email_sends: [],
			activity_events: [],
			volunteer_events: [],
			group_membership_audit_log: []
		});
		harness.serviceSupabase = campaignDb;
		harness.requestSupabase = campaignDb;
		harness.session = { accessToken: 'tok-camp-owner', user: { id: 'owner-camp' } };

		const beforeCount = capturedInputs.length;
		const campaignResult = await sendMembershipEmailCampaignNow({
			cookies: {},
			groupSlug: 'tempe-bicycle-action-group',
			emailId: 'camp-1',
			fetchImpl: localEmailFetch,
			originBaseUrl: 'https://3fp.org'
		});
		assert.equal(campaignResult.ok, true);

		const campaignSesSends = capturedInputs.slice(beforeCount);
		assert.equal(campaignSesSends.length, 2);
		const subscriberSend = campaignSesSends.find((input) =>
			input?.Destination?.ToAddresses?.includes('sub-only@example.org')
		);
		const memberSend = campaignSesSends.find((input) =>
			input?.Destination?.ToAddresses?.includes('member-only@example.org')
		);
		assert.ok(subscriberSend, 'expected SES send to subscriber recipient');
		assert.ok(memberSend, 'expected SES send to member recipient');
		assert.deepEqual(subscriberSend.Content?.Simple?.Headers, [
			{
				Name: 'List-Unsubscribe',
				Value: `<https://3fp.org/api/groups/tempe-bicycle-action-group/email/unsubscribe/${VALID_TOKEN_A}>`
			},
			{
				Name: 'List-Unsubscribe-Post',
				Value: 'List-Unsubscribe=One-Click'
			}
		]);
		assert.equal(memberSend.Content?.Simple?.Headers, undefined);
	} finally {
		SESv2Client.prototype.send = originalSesSend;
	}
});
