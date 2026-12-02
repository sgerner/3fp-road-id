import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	buildMembershipReturnPath,
	canAutoJoinFreeMembershipTier,
	clearMembershipAutoJoinHandoff,
	clearMembershipHandoff,
	consumeMembershipAutoJoinHandoff,
	consumeMembershipContactHandoff,
	extractMembershipSlugFromPath,
	hasMembershipAutoJoinParam,
	isFreeOrOneTimeMembershipTier,
	normalizeMembershipManageViewParam,
	parseMembershipHandoffParams,
	resolveInitialMembershipManageView,
	stashMembershipAutoJoinHandoff,
	stashMembershipContactHandoff,
	submitMembershipMagicLinkHandoff
} from '../groups/membershipHandoff.js';
import {
	DEFAULT_MEMBERSHIP_TIER_TEMPLATES,
	buildMembershipTierTemplateKey
} from '../groups/membershipTemplates.js';
import { renderMarkdown } from '../markdown.js';
import {
	isSafeInternalPath,
	registerLoginReturnPathBuilder,
	resolveRegisteredLoginReturnPath
} from '../security/navigation.js';
import {
	appendConnectStatusParams,
	buildConnectReturnPath,
	buildProgramAndTiersPath,
	evaluateStripeBillingGuard,
	getGroupStripeBillingGuard,
	sanitizeGroupConnectReturnPath
} from './groupStripeConnection.js';
import {
	buildViewerStripeConnection,
	resolveMembershipProgramForViewer
} from './groupMembershipPublic.js';
import {
	computeGlobalProfileBackfill,
	ensureUserGlobalProfileDefaults,
	executeUnifiedProgramAndTiersSave,
	extractScopedContactColumns,
	insertWithScopedContactFallback,
	mergeScopedMemberContact,
	updateExistingMembershipContactWithFallback
} from './membershipProgramAndContacts.js';

/**
 * @param {{
 *   programs?: Array<Record<string, any>>;
 *   tiers?: Array<Record<string, any>>;
 *   formFields?: Array<Record<string, any>>;
 *   applications?: Array<Record<string, any>>;
 *   applicationAnswers?: Array<Record<string, any>>;
 *   tierChangeRequests?: Array<Record<string, any>>;
 *   paymentTransitions?: Array<Record<string, any>>;
 *   memberships?: Array<Record<string, any>>;
 *   billings?: Array<Record<string, any>>;
 *   profiles?: Array<Record<string, any>>;
 * }} [seed]
 */
function createMembershipSupabaseMock({
	programs = [],
	tiers = [],
	formFields = [],
	applications = [],
	applicationAnswers = [],
	tierChangeRequests = [],
	paymentTransitions = [],
	memberships = [],
	billings = [],
	profiles = []
} = {}) {
	/** @type {Record<string, Array<Record<string, any>>>} */
	const tables = {
		group_membership_programs: programs.map((row) => ({ ...row })),
		group_membership_tiers: tiers.map((row) => ({ ...row })),
		group_membership_form_fields: formFields.map((row) => ({ ...row })),
		group_membership_applications: applications.map((row) => ({ ...row })),
		group_membership_application_answers: applicationAnswers.map((row) => ({ ...row })),
		group_membership_tier_change_requests: tierChangeRequests.map((row) => ({ ...row })),
		group_membership_payment_transitions: paymentTransitions.map((row) => ({ ...row })),
		group_memberships: memberships.map((row) => ({ ...row })),
		group_membership_billing: billings.map((row) => ({ ...row })),
		profiles: profiles.map((row) => ({ ...row }))
	};
	/** @type {Array<Record<string, any>>} */
	const profileUpserts = [];
	let generatedSeq = 0;
	/** @type {((op: { tableName: string; action: 'select' | 'insert' | 'update' | 'delete' }) => { code?: string; message: string } | null) | null} */
	let faultInjector = null;

	/**
	 * @param {Record<string, any>} row
	 * @param {Array<Record<string, any>>} filters
	 */
	function matchesFilters(row, filters) {
		return filters.every((filter) => {
			if (filter.type === 'eq') return row[filter.key] === filter.value;
			if (filter.type === 'neq') return row[filter.key] !== filter.value;
			if (filter.type === 'in') return filter.values.includes(row[filter.key]);
			return true;
		});
	}

	return {
		tables,
		profileUpserts,
		/**
		 * @param {((op: { tableName: string; action: 'select' | 'insert' | 'update' | 'delete' }) => { code?: string; message: string } | null) | null} fn
		 */
		setFaultInjector(fn) {
			faultInjector = fn;
		},
		/**
		 * @param {string} tableName
		 */
		from(tableName) {
			const rows = tables[tableName];
			assert.ok(rows, `Unexpected table ${tableName}`);
			/** @type {Array<Record<string, any>>} */
			const filters = [];
			/** @type {Record<string, any> | null} */
			let pendingUpdate = null;
			/** @type {Array<Record<string, any>> | null} */
			let pendingInserts = null;
			let pendingDelete = false;

			const execute = () => {
				const action = pendingInserts
					? 'insert'
					: pendingDelete
						? 'delete'
						: pendingUpdate
							? 'update'
							: 'select';
				if (faultInjector) {
					const injectedError = faultInjector({ tableName, action });
					if (injectedError) {
						return { data: null, error: injectedError };
					}
				}
				if (pendingInserts) {
					const inserted = pendingInserts.map((item) => {
						generatedSeq += 1;
						const row = {
							id: item.id || `${tableName}-gen-${generatedSeq}`,
							...item
						};
						rows.push(row);
						return { ...row };
					});
					return { data: inserted, error: null };
				}
				const matched = rows.filter((row) => matchesFilters(row, filters));
				if (pendingDelete) {
					if (tableName === 'group_membership_form_fields') {
						const referenced = matched.some((target) =>
							tables.group_membership_application_answers.some(
								(answer) => answer.field_id === target.id
							)
						);
						if (referenced) {
							return {
								data: null,
								error: {
									code: '23503',
									message:
										'update or delete on table "group_membership_form_fields" violates foreign key constraint "group_membership_application_answers_field_id_fkey"'
								}
							};
						}
					}
					for (const target of matched) {
						const idx = rows.indexOf(target);
						if (idx >= 0) rows.splice(idx, 1);
					}
					return { data: matched.map((row) => ({ ...row })), error: null };
				}
				if (pendingUpdate) {
					for (const row of matched) {
						Object.assign(row, pendingUpdate);
					}
				}
				return {
					data: matched.map((row) => ({ ...row })),
					error: null
				};
			};

			const builder = {
				select() {
					return builder;
				},
				insert(payload) {
					pendingInserts = Array.isArray(payload)
						? payload.map((item) => ({ ...item }))
						: [{ ...payload }];
					return builder;
				},
				update(values) {
					pendingUpdate = { ...values };
					return builder;
				},
				delete() {
					pendingDelete = true;
					return builder;
				},
				upsert(payload, options = {}) {
					const conflictKey = options.onConflict || 'id';
					if (tableName === 'profiles') {
						profileUpserts.push({ ...payload });
					}
					const existing = rows.find((row) => row[conflictKey] === payload[conflictKey]);
					if (existing) {
						Object.assign(existing, payload);
					} else {
						rows.push({ ...payload });
					}
					return Promise.resolve({ data: { ...payload }, error: null });
				},
				eq(key, value) {
					filters.push({ type: 'eq', key, value });
					return builder;
				},
				neq(key, value) {
					filters.push({ type: 'neq', key, value });
					return builder;
				},
				in(key, values) {
					filters.push({ type: 'in', key, values });
					return builder;
				},
				async maybeSingle() {
					const { data, error } = execute();
					return { data: data?.[0] ?? null, error };
				},
				async single() {
					const { data, error } = execute();
					if (error) {
						return { data: null, error };
					}
					if (!data || !data.length) {
						return { data: null, error: { message: `No ${tableName} row matched` } };
					}
					return { data: data[0], error };
				},
				then(resolve, reject) {
					return Promise.resolve(execute()).then(resolve, reject);
				}
			};

			return builder;
		}
	};
}

test('split management views open Program and Tiers automatically when zero active tiers exist', () => {
	assert.equal(resolveInitialMembershipManageView({ tiers: [] }), 'program');
	assert.equal(
		resolveInitialMembershipManageView({
			tiers: [{ id: 'tier-archived', is_active: false }]
		}),
		'program'
	);
	assert.equal(
		resolveInitialMembershipManageView({
			tiers: [{ id: 'tier-1', is_active: true }]
		}),
		'members'
	);
	assert.equal(
		resolveInitialMembershipManageView({
			requestedView: 'program',
			tiers: [{ id: 'tier-1', is_active: true }]
		}),
		'program'
	);
	assert.equal(
		resolveInitialMembershipManageView({
			requestedView: 'members',
			tiers: []
		}),
		'members'
	);
	assert.equal(normalizeMembershipManageViewParam('program-and-tiers'), 'program');
	assert.equal(normalizeMembershipManageViewParam('roster'), 'members');
	assert.equal(normalizeMembershipManageViewParam('unknown'), '');
});

test('unified Program and Tiers save updates rules, policy_version, in-place tier edits, and synchronized default tier in one operation', async () => {
	const store = createMembershipSupabaseMock({
		programs: [
			{
				id: 'prog-1',
				group_id: 'group-1',
				enabled: true,
				access_mode: 'public',
				contribution_mode: 'donation',
				cta_label: 'Follow',
				policy_markdown: 'Original policy v1',
				policy_version: 1,
				policy_updated_at: null,
				default_tier_id: 'tier-1'
			}
		],
		tiers: [
			{
				id: 'tier-1',
				program_id: 'prog-1',
				name: 'Neighbor',
				description: 'Free tier',
				amount_cents: 0,
				monthly_amount_cents: 0,
				annual_amount_cents: null,
				currency: 'usd',
				billing_type: 'recurring',
				interval_unit: 'month',
				interval_count: 1,
				is_default: true,
				is_active: true,
				sort_order: 0,
				allow_custom_amount: false,
				min_amount_cents: null,
				stripe_price_id: null,
				stripe_product_id: null,
				stripe_monthly_price_id: null,
				stripe_annual_price_id: null,
				stripe_account_id: null
			},
			{
				id: 'tier-2',
				program_id: 'prog-1',
				name: 'Supporter',
				description: 'Monthly supporter',
				amount_cents: 1000,
				monthly_amount_cents: 1000,
				annual_amount_cents: 10000,
				currency: 'usd',
				billing_type: 'recurring',
				interval_unit: 'month',
				interval_count: 1,
				is_default: false,
				is_active: true,
				sort_order: 1,
				allow_custom_amount: false,
				min_amount_cents: null,
				stripe_price_id: 'price_old_month',
				stripe_product_id: 'prod_existing',
				stripe_monthly_price_id: 'price_old_month',
				stripe_annual_price_id: 'price_old_year',
				stripe_account_id: 'acct_123'
			}
		]
	});

	const auditedTierIds = [];
	const result = await executeUnifiedProgramAndTiersSave({
		serviceSupabase: store,
		before: store.tables.group_membership_programs[0],
		existingTiers: store.tables.group_membership_tiers,
		now: '2026-11-21T20:00:00.000Z',
		payload: {
			enabled: true,
			access_mode: 'private_request',
			contribution_mode: 'paid',
			cta_label: 'Join the Club',
			policy_markdown: 'Updated club policy v2 with annual terms.',
			default_tier_id: 'tier-2',
			tiers: [
				{
					id: 'tier-1',
					name: 'Community Rider',
					monthly_amount_cents: 500,
					annual_amount_cents: 5000,
					is_active: true
				},
				{
					id: 'tier-2',
					name: 'Advocate Plus',
					monthly_amount_cents: 1500,
					annual_amount_cents: 15000,
					is_active: true
				}
			]
		},
		onTierUpdated: async (_before, updated) => {
			auditedTierIds.push(updated.id);
		}
	});

	assert.equal(result.ok, true);
	assert.equal(result.policyChanged, true);
	assert.equal(result.shouldBumpPolicyVersion, true);
	assert.deepEqual(auditedTierIds, ['tier-1', 'tier-2']);

	const savedProgram = store.tables.group_membership_programs[0];
	assert.equal(savedProgram.access_mode, 'private_request');
	assert.equal(savedProgram.contribution_mode, 'paid');
	assert.equal(savedProgram.cta_label, 'Join the Club');
	assert.equal(savedProgram.policy_markdown, 'Updated club policy v2 with annual terms.');
	assert.equal(savedProgram.policy_version, 2);
	assert.equal(savedProgram.policy_updated_at, '2026-11-21T20:00:00.000Z');
	assert.equal(savedProgram.default_tier_id, 'tier-2');

	const tier1 = store.tables.group_membership_tiers.find((row) => row.id === 'tier-1');
	const tier2 = store.tables.group_membership_tiers.find((row) => row.id === 'tier-2');
	assert.ok(tier1);
	assert.ok(tier2);
	assert.equal(tier1.name, 'Community Rider');
	assert.equal(tier1.monthly_amount_cents, 500);
	assert.equal(tier1.is_default, false);
	assert.equal(tier2.name, 'Advocate Plus');
	assert.equal(tier2.monthly_amount_cents, 1500);
	assert.equal(tier2.annual_amount_cents, 15000);
	assert.equal(tier2.is_default, true);
	assert.equal(tier2.stripe_monthly_price_id, null);
	assert.equal(tier2.stripe_annual_price_id, null);
});

test('Stripe disconnect guard blocks disconnects with a Program and Tiers link while active paid tiers or subscriptions exist', async () => {
	const store = createMembershipSupabaseMock({
		programs: [{ id: 'prog-1', group_id: 'group-1', enabled: true, contribution_mode: 'donation' }],
		tiers: [
			{
				id: 'tier-paid',
				program_id: 'prog-1',
				is_active: true,
				amount_cents: 1200,
				monthly_amount_cents: 1200,
				annual_amount_cents: 12000,
				allow_custom_amount: false
			}
		],
		memberships: [
			{ id: 'mem-1', group_id: 'group-1', status: 'active' },
			{ id: 'mem-2', group_id: 'group-1', status: 'past_due' }
		],
		billings: [{ membership_id: 'mem-1', stripe_subscription_id: 'sub_live_123' }]
	});

	const blocked = await getGroupStripeBillingGuard(store, 'group-1', 'metro-velo');
	assert.equal(blocked.can_disconnect, false);
	assert.equal(blocked.active_paid_tier_count, 1);
	assert.equal(blocked.active_subscription_count, 1);
	assert.equal(blocked.past_due_count, 1);
	assert.equal(blocked.manage_url, '/groups/metro-velo/manage/membership?view=program');
	assert.equal(blocked.manage_url, buildProgramAndTiersPath('metro-velo'));
	assert.match(blocked.block_reason, /1 active paid tier/);
	assert.match(blocked.block_reason, /1 active member subscription/);
	assert.match(blocked.block_reason, /Program and Tiers/);

	const allowed = evaluateStripeBillingGuard({
		program: { id: 'prog-1', enabled: true, contribution_mode: 'donation' },
		tiers: [{ id: 'tier-free', is_active: true, amount_cents: 0, monthly_amount_cents: 0 }],
		memberships: [{ id: 'mem-free', status: 'active' }],
		billings: [{ membership_id: 'mem-free', stripe_subscription_id: null }],
		groupSlug: 'metro-velo'
	});
	assert.equal(allowed.can_disconnect, true);
	assert.equal(allowed.block_reason, '');
});

test('guest magic-link return path omits PII from query string while short-lived sessionStorage carries contact details', () => {
	const returnTo = buildMembershipReturnPath(
		/** @type {any} */ ({
			slug: 'metro-velo',
			tierId: 'tier-pwyw',
			billingInterval: 'year',
			customAmount: '75.50',
			fullName: 'Alex Rider',
			email: 'Alex@Example.com',
			phone: '(555) 019-2834'
		})
	);

	assert.equal(isSafeInternalPath(returnTo), true);
	assert.equal(returnTo.includes('Alex'), false);
	assert.equal(returnTo.includes('Example.com'), false);
	assert.equal(returnTo.includes('019-2834'), false);
	assert.equal(returnTo, '/groups/metro-velo/membership?tier=tier-pwyw&interval=year&amount=75.50');

	const restored = parseMembershipHandoffParams(returnTo);
	assert.deepEqual(restored, {
		tier: 'tier-pwyw',
		interval: 'year',
		amount: '75.50'
	});

	// Even if a stale URL includes name/email/phone query params, parseMembershipHandoffParams ignores them
	const withLegacyPiiParams = parseMembershipHandoffParams(
		'/groups/metro-velo/membership?tier=tier-supporter&interval=annual&custom_amount=40&name=Leak&email=leak@example.com&phone=555'
	);
	assert.deepEqual(withLegacyPiiParams, {
		tier: 'tier-supporter',
		interval: 'year',
		amount: '40'
	});

	assert.equal(buildMembershipReturnPath({ slug: '' }), '/');
	const sanitized = buildMembershipReturnPath({
		slug: 'metro-velo',
		customAmount: '-99'
	});
	assert.equal(isSafeInternalPath(sanitized), true);
	assert.equal(parseMembershipHandoffParams(sanitized).amount, '');

	// Short-lived sessionStorage contact handoff round-trip, consume-once, and TTL expiry
	/** @type {Map<string, string>} */
	const backing = new Map();
	const mockSessionStorage = {
		/** @param {string} k */
		getItem: (k) => backing.get(k) ?? null,
		/**
		 * @param {string} k
		 * @param {string} v
		 */
		setItem: (k, v) => {
			backing.set(k, v);
		},
		/** @param {string} k */
		removeItem: (k) => {
			backing.delete(k);
		}
	};

	const baseNow = 1_700_000_000_000;
	assert.equal(
		stashMembershipContactHandoff(
			'metro-velo',
			{
				fullName: 'Alex\nRider\\Alias',
				email: 'Alex@Example.com',
				phone: '(555) 019-2834'
			},
			{ storage: mockSessionStorage, now: baseNow }
		),
		true
	);
	// Peek while logged out preserves entry
	assert.deepEqual(
		consumeMembershipContactHandoff('metro-velo', {
			storage: mockSessionStorage,
			now: baseNow + 5_000,
			consume: false
		}),
		{
			full_name: 'AlexRiderAlias',
			email: 'alex@example.com',
			phone: '(555) 019-2834'
		}
	);
	// Consuming after sign-in returns entry and clears sessionStorage
	assert.deepEqual(
		consumeMembershipContactHandoff('metro-velo', {
			storage: mockSessionStorage,
			now: baseNow + 10_000,
			consume: true
		}),
		{
			full_name: 'AlexRiderAlias',
			email: 'alex@example.com',
			phone: '(555) 019-2834'
		}
	);
	assert.equal(
		consumeMembershipContactHandoff('metro-velo', {
			storage: mockSessionStorage,
			now: baseNow + 11_000
		}),
		null
	);

	// Default 30-minute TTL keeps entry valid just before expiry and discards it once expired
	const defaultTtlMs = 30 * 60 * 1000;
	stashMembershipContactHandoff(
		'metro-velo',
		{ fullName: 'Expired User', email: 'expired@example.com' },
		{ storage: mockSessionStorage, now: baseNow }
	);
	assert.deepEqual(
		consumeMembershipContactHandoff('metro-velo', {
			storage: mockSessionStorage,
			now: baseNow + defaultTtlMs - 1,
			consume: false
		}),
		{
			full_name: 'Expired User',
			email: 'expired@example.com',
			phone: ''
		}
	);
	assert.equal(
		consumeMembershipContactHandoff('metro-velo', {
			storage: mockSessionStorage,
			now: baseNow + defaultTtlMs + 1
		}),
		null
	);
	assert.equal(backing.size, 0);
});

test('submitting a club join form with alternate display name or phone leaves an existing user global profile unchanged', async () => {
	const store = createMembershipSupabaseMock({
		profiles: [
			{
				user_id: 'user-existing',
				email: 'casey@global.example',
				full_name: 'Casey Global',
				phone: '555-100-2000',
				avatar_url: 'https://example.org/avatar.png',
				bio: 'Road captain',
				metadata: { club: 'main' }
			},
			{
				user_id: 'user-new-magic-link',
				email: null,
				full_name: null,
				phone: '555-222-3333',
				avatar_url: null,
				bio: null,
				metadata: {}
			}
		]
	});

	const clubFormSubmission = {
		full_name: 'Casey Track Alias',
		email: 'alias@club.example',
		phone: '555-999-8888'
	};

	const scopedColumns = extractScopedContactColumns(clubFormSubmission);
	assert.deepEqual(scopedColumns, {
		contact_full_name: 'Casey Track Alias',
		contact_email: 'alias@club.example',
		contact_phone: '555-999-8888'
	});

	const existingResult = await ensureUserGlobalProfileDefaults({
		serviceSupabase: store,
		userId: 'user-existing',
		currentEmail: 'casey@global.example',
		profilePayload: clubFormSubmission
	});
	assert.equal(existingResult.updated, false);
	assert.equal(store.profileUpserts.length, 0);

	const untouchedGlobal = store.tables.profiles.find((row) => row.user_id === 'user-existing');
	assert.ok(untouchedGlobal);
	assert.equal(untouchedGlobal.full_name, 'Casey Global');
	assert.equal(untouchedGlobal.email, 'casey@global.example');
	assert.equal(untouchedGlobal.phone, '555-100-2000');

	const mergedForClubRoster = mergeScopedMemberContact(
		{ user_id: 'user-existing', ...scopedColumns },
		untouchedGlobal
	);
	assert.ok(mergedForClubRoster);
	assert.equal(mergedForClubRoster.full_name, 'Casey Track Alias');
	assert.equal(mergedForClubRoster.email, 'alias@club.example');
	assert.equal(mergedForClubRoster.phone, '555-999-8888');

	const newUserResult = await ensureUserGlobalProfileDefaults({
		serviceSupabase: store,
		userId: 'user-new-magic-link',
		currentEmail: 'newrider@example.com',
		profilePayload: {
			full_name: 'New Rider',
			email: 'newrider@example.com',
			phone: '555-777-6666'
		}
	});
	assert.equal(newUserResult.updated, true);
	const backfilledProfile = store.tables.profiles.find(
		(row) => row.user_id === 'user-new-magic-link'
	);
	assert.ok(backfilledProfile);
	assert.equal(backfilledProfile.full_name, 'New Rider');
	assert.equal(backfilledProfile.email, 'newrider@example.com');
	assert.equal(backfilledProfile.phone, '555-222-3333');

	const noRowBackfill = computeGlobalProfileBackfill(null, {
		currentEmail: 'brandnew@example.com',
		profilePayload: { full_name: 'Brand New', phone: '555-444-5555' }
	});
	assert.equal(noRowBackfill.shouldUpdate, true);
	assert.deepEqual(noRowBackfill.updates, {
		email: 'brandnew@example.com',
		full_name: 'Brand New',
		phone: null
	});
});

test('resolveMembershipProgramForViewer enriches manager stripe_connection with billing guard while redacting non-managers', async () => {
	const store = createMembershipSupabaseMock({
		programs: [{ id: 'prog-1', group_id: 'group-1', enabled: true, contribution_mode: 'paid' }],
		tiers: [
			{
				id: 'tier-paid',
				program_id: 'prog-1',
				name: 'Paid Member',
				is_active: true,
				amount_cents: 1500,
				monthly_amount_cents: 1500,
				stripe_account_id: 'acct_live_123'
			}
		],
		memberships: [{ id: 'mem-1', group_id: 'group-1', status: 'active' }],
		billings: [{ membership_id: 'mem-1', stripe_subscription_id: 'sub_live_123' }]
	});

	const donationAccount = {
		id: 'acct-row-1',
		stripe_account_id: 'acct_live_123',
		stripe_account_email: 'treasurer@club.example',
		charges_enabled: true,
		payouts_enabled: true,
		connected_at: '2026-10-01T00:00:00.000Z'
	};

	const buildStripeConnectionFn = async (serviceSupabase, group, { canManage = false } = {}) => {
		if (!canManage) {
			return buildViewerStripeConnection(donationAccount, { canManage: false });
		}
		const guard = await getGroupStripeBillingGuard(serviceSupabase, group.id, group.slug);
		return {
			...buildViewerStripeConnection(donationAccount, { canManage: true }),
			payouts_enabled: donationAccount.payouts_enabled,
			stripe_account_email: donationAccount.stripe_account_email,
			connected_at: donationAccount.connected_at,
			...guard
		};
	};

	const managerResult = await resolveMembershipProgramForViewer({
		viewer: { userId: 'owner-1', isAdmin: false, requestSupabase: {} },
		serviceSupabase: store,
		groupSlug: 'metro-velo',
		includeInactive: true,
		loadGroupBySlugFn: async () => ({
			id: 'group-1',
			slug: 'metro-velo',
			name: 'Metro Velo',
			membership_info: 'Legacy club notes'
		}),
		isGroupManagerFn: async () => true,
		loadDonationAccountFn: async () => donationAccount,
		buildStripeConnectionFn,
		ensureProgramFn: async () => store.tables.group_membership_programs[0],
		loadProgramFn: async () => store.tables.group_membership_programs[0],
		loadProgramBundleFn: async () => ({
			tiers: store.tables.group_membership_tiers,
			fields: []
		})
	});

	assert.equal(managerResult.ok, true);
	assert.equal(managerResult.data.can_manage, true);
	assert.equal(managerResult.data.stripe_connection.stripe_account_id, 'acct_live_123');
	assert.equal(managerResult.data.stripe_connection.stripe_account_email, 'treasurer@club.example');
	assert.equal(managerResult.data.stripe_connection.active_paid_tier_count, 1);
	assert.equal(managerResult.data.stripe_connection.active_subscription_count, 1);
	assert.equal(managerResult.data.stripe_connection.can_disconnect, false);
	assert.equal(
		managerResult.data.stripe_connection.manage_url,
		'/groups/metro-velo/manage/membership?view=program'
	);

	const riderResult = await resolveMembershipProgramForViewer({
		viewer: { userId: 'rider-1', isAdmin: false, requestSupabase: {} },
		serviceSupabase: store,
		groupSlug: 'metro-velo',
		includeInactive: true,
		loadGroupBySlugFn: async () => ({
			id: 'group-1',
			slug: 'metro-velo',
			name: 'Metro Velo'
		}),
		isGroupManagerFn: async () => false,
		loadDonationAccountFn: async () => donationAccount,
		buildStripeConnectionFn,
		ensureProgramFn: async () => store.tables.group_membership_programs[0],
		loadProgramFn: async () => store.tables.group_membership_programs[0],
		ensureDefaultApplicationFieldsFn: async () => {},
		loadProgramBundleFn: async () => ({
			tiers: store.tables.group_membership_tiers,
			fields: []
		})
	});

	assert.equal(riderResult.ok, true);
	assert.equal(riderResult.data.can_manage, false);
	assert.deepEqual(riderResult.data.stripe_connection, {
		connected: true,
		charges_enabled: true,
		stripe_account_id: null
	});
	assert.equal('stripe_account_id' in riderResult.data.tiers[0], false);
});

test('pre-migration PostgREST missing-column fallback strips scoped contact columns on PGRST204/42703 while surfacing unrelated errors', async () => {
	const insertPayloads = [];
	let missingColumnErrorCode = 'PGRST204';
	const preMigrationClient = {
		from(tableName) {
			return {
				insert(payload) {
					insertPayloads.push({ tableName, payload: { ...payload } });
					return {
						select() {
							return {
								async single() {
									if (
										'contact_full_name' in payload ||
										'contact_email' in payload ||
										'contact_phone' in payload
									) {
										return {
											data: null,
											error: {
												code: missingColumnErrorCode,
												message:
													missingColumnErrorCode === '42703'
														? `column "contact_phone" of relation "${tableName}" does not exist`
														: `Could not find the 'contact_full_name' column of '${tableName}' in the schema cache`
											}
										};
									}
									return { data: { id: 'inserted-1', ...payload }, error: null };
								}
							};
						}
					};
				},
				update(payload) {
					return {
						eq() {
							return {
								select() {
									return {
										async single() {
											if ('contact_email' in payload) {
												return {
													data: null,
													error: {
														code: '42703',
														message:
															'column "contact_email" of relation "group_memberships" does not exist'
													}
												};
											}
											return { data: payload, error: null };
										}
									};
								}
							};
						}
					};
				}
			};
		}
	};

	const insertRes = await insertWithScopedContactFallback(preMigrationClient, 'group_memberships', {
		group_id: 'group-1',
		user_id: 'user-1',
		tier_id: 'tier-1',
		contact_full_name: 'Alex Rider',
		contact_email: 'alex@example.com',
		contact_phone: '555-0100'
	});
	assert.equal(insertRes.error, null);
	assert.equal(insertRes.data.id, 'inserted-1');
	assert.equal(insertPayloads.length, 2);
	assert.equal('contact_full_name' in insertPayloads[0].payload, true);
	assert.deepEqual(insertPayloads[1].payload, {
		group_id: 'group-1',
		user_id: 'user-1',
		tier_id: 'tier-1'
	});

	missingColumnErrorCode = '42703';
	const appInsertRes = await insertWithScopedContactFallback(
		preMigrationClient,
		'group_membership_applications',
		{
			group_id: 'group-1',
			user_id: 'user-1',
			contact_full_name: 'Alex Rider',
			contact_email: 'alex@example.com',
			contact_phone: '555-0100'
		}
	);
	assert.equal(appInsertRes.error, null);
	assert.equal(insertPayloads.length, 4);
	assert.deepEqual(insertPayloads[3].payload, {
		group_id: 'group-1',
		user_id: 'user-1'
	});

	const existingRow = { id: 'mem-existing', group_id: 'group-1', user_id: 'user-1' };
	const updateRes = await updateExistingMembershipContactWithFallback(
		preMigrationClient,
		existingRow,
		{ contact_email: 'alex@example.com' },
		'2026-11-23T00:00:00.000Z'
	);
	assert.equal(updateRes.error, null);
	assert.equal(updateRes.skippedScopedContactColumns, true);
	assert.deepEqual(updateRes.data, existingRow);

	const duplicateKeyError = {
		code: '23505',
		message: 'duplicate key value violates unique constraint'
	};
	let duplicateInsertAttempts = 0;
	const duplicateErrorClient = {
		from() {
			return {
				insert() {
					duplicateInsertAttempts += 1;
					return {
						select() {
							return {
								async single() {
									return { data: null, error: duplicateKeyError };
								}
							};
						}
					};
				},
				update() {
					return {
						eq() {
							return {
								select() {
									return {
										async single() {
											return { data: null, error: duplicateKeyError };
										}
									};
								}
							};
						}
					};
				}
			};
		}
	};

	const duplicateInsertRes = await insertWithScopedContactFallback(
		duplicateErrorClient,
		'group_memberships',
		{
			group_id: 'group-1',
			user_id: 'user-1',
			contact_full_name: 'Alex Rider'
		}
	);
	assert.equal(duplicateInsertAttempts, 1);
	assert.deepEqual(duplicateInsertRes.error, duplicateKeyError);

	const duplicateUpdateRes = await updateExistingMembershipContactWithFallback(
		duplicateErrorClient,
		existingRow,
		{ contact_email: 'alex@example.com' },
		'2026-11-23T00:00:00.000Z'
	);
	assert.deepEqual(duplicateUpdateRes.error, duplicateKeyError);
	assert.equal('skippedScopedContactColumns' in duplicateUpdateRes, false);
});

test('route-scoped login return path builder enriches only matching pathnames without mutating window', () => {
	const unregister = registerLoginReturnPathBuilder(
		'/groups/metro-velo/membership',
		() => '/groups/metro-velo/membership?tier=tier-1&interval=year&name=Alex+Rider'
	);

	assert.equal(
		resolveRegisteredLoginReturnPath('/groups/metro-velo/membership'),
		'/groups/metro-velo/membership?tier=tier-1&interval=year&name=Alex+Rider'
	);
	assert.equal(resolveRegisteredLoginReturnPath('/groups/other-club/membership'), '');
	assert.equal(resolveRegisteredLoginReturnPath('/ride'), '');
	unregister();
	assert.equal(resolveRegisteredLoginReturnPath('/groups/metro-velo/membership'), '');

	const unregisterSpoofed = registerLoginReturnPathBuilder(
		'/groups/metro-velo/membership',
		() => '/admin/users?elevated=1'
	);
	assert.equal(resolveRegisteredLoginReturnPath('/groups/metro-velo/membership'), '');
	unregisterSpoofed();

	const unregisterTraversal = registerLoginReturnPathBuilder(
		'/groups/metro-velo/membership',
		() => '/groups/metro-velo/membership/../manage'
	);
	assert.equal(resolveRegisteredLoginReturnPath('/groups/metro-velo/membership'), '');
	unregisterTraversal();
});

test('Stripe Connect return_to sanitization blocks traversal and cross-group redirects while preserving manage views', () => {
	assert.equal(
		sanitizeGroupConnectReturnPath(
			'metro-velo',
			'/groups/metro-velo/manage/membership?view=program&stripe=error&reason=old#billing'
		),
		'/groups/metro-velo/manage/membership?view=program#billing'
	);
	assert.equal(
		sanitizeGroupConnectReturnPath('metro-velo', '/groups/metro-velo/manage/presence'),
		'/groups/metro-velo/manage/presence'
	);
	assert.equal(
		sanitizeGroupConnectReturnPath('metro-velo', '/groups/metro-velo/manage/../../donate'),
		''
	);
	assert.equal(
		sanitizeGroupConnectReturnPath('metro-velo', '/groups/metro-velo/manage/%2e%2e/membership'),
		''
	);
	assert.equal(
		sanitizeGroupConnectReturnPath('metro-velo', '/groups/other-club/manage/membership'),
		''
	);
	assert.equal(sanitizeGroupConnectReturnPath('metro-velo', 'https://evil.example/groups'), '');

	assert.equal(
		buildConnectReturnPath({
			type: 'group',
			slug: 'metro-velo',
			returnTo: '/groups/metro-velo/manage/../../donate'
		}),
		'/groups/metro-velo/manage/presence'
	);
	assert.equal(
		appendConnectStatusParams(
			'/groups/metro-velo/manage/membership?view=program&stripe=error&reason=stale#stripe',
			'connected'
		),
		'/groups/metro-velo/manage/membership?view=program&stripe=connected#stripe'
	);
});

test('atomic setup save reconciles staged tier creates/deletes, min_amount_cents, draft default tier, and custom questions while rolling back before mutating on invalid input', async () => {
	const store = createMembershipSupabaseMock({
		programs: [
			{
				id: 'prog-atomic',
				group_id: 'group-atomic',
				enabled: true,
				access_mode: 'public',
				contribution_mode: 'donation',
				cta_label: 'Follow',
				policy_markdown: 'Initial policy v1',
				policy_version: 1,
				policy_updated_at: null,
				default_tier_id: 'tier-keep'
			}
		],
		tiers: [
			{
				id: 'tier-keep',
				program_id: 'prog-atomic',
				name: 'Supporter',
				description: 'Existing recurring tier',
				amount_cents: 500,
				monthly_amount_cents: 500,
				annual_amount_cents: 5000,
				currency: 'usd',
				billing_type: 'recurring',
				interval_unit: 'month',
				interval_count: 1,
				is_default: true,
				is_active: true,
				sort_order: 1,
				allow_custom_amount: false,
				min_amount_cents: null
			},
			{
				id: 'tier-unused',
				program_id: 'prog-atomic',
				name: 'Obsolete Tier',
				description: 'Never used',
				amount_cents: 2500,
				monthly_amount_cents: 2500,
				annual_amount_cents: null,
				currency: 'usd',
				billing_type: 'recurring',
				interval_unit: 'month',
				interval_count: 1,
				is_default: false,
				is_active: true,
				sort_order: 2,
				allow_custom_amount: false,
				min_amount_cents: null
			},
			{
				id: 'tier-historical',
				program_id: 'prog-atomic',
				name: 'Legacy Cancelled Tier',
				description: 'Has cancelled membership history',
				amount_cents: 0,
				monthly_amount_cents: null,
				annual_amount_cents: null,
				currency: 'usd',
				billing_type: 'one_time',
				interval_unit: null,
				interval_count: null,
				is_default: false,
				is_active: true,
				sort_order: 3,
				allow_custom_amount: false,
				min_amount_cents: null
			}
		],
		formFields: [
			{
				id: 'field-1',
				program_id: 'prog-atomic',
				field_type: 'text',
				label: 'Old Riding Experience',
				help_text: null,
				required: false,
				options_json: [],
				sort_order: 0,
				active: true
			},
			{
				id: 'field-delete',
				program_id: 'prog-atomic',
				field_type: 'checkbox',
				label: 'Deprecated Waiver',
				help_text: null,
				required: true,
				options_json: [],
				sort_order: 10,
				active: true
			}
		],
		memberships: [
			{
				id: 'mem-cancelled',
				group_id: 'group-atomic',
				tier_id: 'tier-historical',
				status: 'cancelled'
			}
		]
	});

	// 1. Invalid input (negative min_amount_cents) fails validation BEFORE any row is mutated.
	const invalidResult = await executeUnifiedProgramAndTiersSave({
		serviceSupabase: store,
		before: store.tables.group_membership_programs[0],
		existingTiers: store.tables.group_membership_tiers,
		existingFields: store.tables.group_membership_form_fields,
		now: '2026-11-29T10:00:00.000Z',
		payload: {
			access_mode: 'private_request',
			policy_markdown: 'Should not persist on failure',
			deleted_tier_ids: ['tier-unused'],
			tiers: [
				{
					id: 'draft-tier-bad',
					name: 'Broken Custom',
					allow_custom_amount: true,
					min_amount_cents: -100
				}
			],
			deleted_field_ids: ['field-delete']
		}
	});
	assert.equal(invalidResult.ok, false);
	assert.equal(invalidResult.status, 400);
	assert.equal(store.tables.group_membership_programs[0].policy_markdown, 'Initial policy v1');
	assert.equal(store.tables.group_membership_programs[0].policy_version, 1);
	assert.equal(store.tables.group_membership_tiers.length, 3);
	assert.equal(store.tables.group_membership_form_fields.length, 2);

	// 2. Valid atomic save creates Neighbor (one_time Free default) + custom PWYW with min_amount_cents,
	//    hard-deletes unused tier, soft-deactivates historical tier, updates & creates questions, and bumps policy_version.
	const events = {
		tierCreated: 0,
		tierUpdated: 0,
		tierDeleted: 0,
		fieldCreated: 0,
		fieldUpdated: 0,
		fieldDeleted: 0
	};
	const neighborTemplate = DEFAULT_MEMBERSHIP_TIER_TEMPLATES.find((t) => t.name === 'Neighbor');
	assert.ok(neighborTemplate);
	assert.equal(buildMembershipTierTemplateKey(neighborTemplate), 'neighbor::one_time::::');

	const saveResult = await executeUnifiedProgramAndTiersSave({
		serviceSupabase: store,
		before: store.tables.group_membership_programs[0],
		existingTiers: store.tables.group_membership_tiers,
		existingFields: store.tables.group_membership_form_fields,
		now: '2026-11-29T10:05:00.000Z',
		payload: {
			enabled: true,
			access_mode: 'private_request',
			contribution_mode: 'donation',
			cta_label: 'Join Tempe Ride',
			policy_markdown: '## Club Code\n- Ride predictably\n- Respect 3 feet',
			default_tier_id: 'draft-tier-neighbor',
			deleted_tier_ids: ['tier-unused', 'tier-historical'],
			tiers: [
				{
					...neighborTemplate,
					id: 'draft-tier-neighbor',
					is_default: true
				},
				{
					id: 'tier-keep',
					name: 'Supporter',
					description: 'Updated recurring tier',
					monthly_amount_cents: 700,
					annual_amount_cents: 7000,
					allow_custom_amount: false,
					is_active: true,
					sort_order: 1
				},
				{
					id: 'draft-tier-pwyw',
					name: 'Pay What You Want',
					description: 'Custom supporter',
					monthly_amount_cents: 0,
					annual_amount_cents: 0,
					allow_custom_amount: true,
					min_amount_cents: 500,
					is_active: true,
					sort_order: 2
				}
			],
			deleted_field_ids: ['field-delete'],
			form_fields: [
				{
					id: 'field-1',
					field_type: 'select',
					label: 'Preferred Ride Pace',
					help_text: 'Pick the group pace you join most often.',
					required: true,
					active: true,
					sort_order: 10,
					options_json: ['Social (10-12 mph)', 'Tempo (15-17 mph)']
				},
				{
					id: 'draft-field-volunteer',
					field_type: 'checkbox',
					label: 'Interested in marshaling rides?',
					help_text: 'Optional volunteer check',
					required: false,
					active: false,
					sort_order: 0,
					options_json: []
				}
			]
		},
		onTierCreated: async () => {
			events.tierCreated += 1;
		},
		onTierUpdated: async () => {
			events.tierUpdated += 1;
		},
		onTierDeleted: async () => {
			events.tierDeleted += 1;
		},
		onFieldCreated: async () => {
			events.fieldCreated += 1;
		},
		onFieldUpdated: async () => {
			events.fieldUpdated += 1;
		},
		onFieldDeleted: async () => {
			events.fieldDeleted += 1;
		}
	});

	assert.equal(saveResult.ok, true);
	assert.deepEqual(events, {
		tierCreated: 2,
		tierUpdated: 1,
		tierDeleted: 2,
		fieldCreated: 1,
		fieldUpdated: 1,
		fieldDeleted: 1
	});

	const savedProgram = store.tables.group_membership_programs[0];
	assert.equal(savedProgram.access_mode, 'private_request');
	assert.equal(savedProgram.policy_version, 2);

	const createdNeighbor = store.tables.group_membership_tiers.find((t) => t.name === 'Neighbor');
	const createdPwyw = store.tables.group_membership_tiers.find(
		(t) => t.name === 'Pay What You Want'
	);
	const softDeletedHistorical = store.tables.group_membership_tiers.find(
		(t) => t.id === 'tier-historical'
	);
	assert.ok(createdNeighbor);
	assert.equal(createdNeighbor.billing_type, 'one_time');
	assert.equal(createdNeighbor.monthly_amount_cents, null);
	assert.equal(createdNeighbor.is_default, true);
	assert.equal(savedProgram.default_tier_id, createdNeighbor.id);

	assert.ok(createdPwyw);
	assert.equal(createdPwyw.allow_custom_amount, true);
	assert.equal(createdPwyw.min_amount_cents, 500);

	assert.equal(
		store.tables.group_membership_tiers.some((t) => t.id === 'tier-unused'),
		false
	);
	assert.ok(softDeletedHistorical);
	assert.equal(softDeletedHistorical.is_active, false);

	assert.equal(store.tables.group_membership_form_fields.length, 2);
	const updatedField = store.tables.group_membership_form_fields.find((f) => f.id === 'field-1');
	const createdField = store.tables.group_membership_form_fields.find(
		(f) => f.label === 'Interested in marshaling rides?'
	);
	assert.ok(updatedField);
	assert.equal(updatedField.field_type, 'select');
	assert.equal(updatedField.help_text, 'Pick the group pace you join most often.');
	assert.equal(updatedField.required, true);
	assert.deepEqual(updatedField.options_json, ['Social (10-12 mph)', 'Tempo (15-17 mph)']);
	assert.ok(createdField);
	assert.equal(createdField.active, false);
	assert.equal(createdField.sort_order, 0);
});

test('free public tier auto_join handoff keeps PII out of URLs and requires matching group, tier, and verified email', () => {
	const followerTier = {
		id: '7acb25f1-ff8a-4ff5-9f1e-fcef0e5ea358',
		name: 'Follower',
		billing_type: 'one_time',
		amount_cents: 0,
		monthly_amount_cents: null,
		annual_amount_cents: null,
		interval_unit: null,
		allow_custom_amount: false
	};
	const recurringPaidTier = {
		id: 'tier-supporter',
		name: 'Supporter',
		billing_type: 'recurring',
		amount_cents: 500,
		monthly_amount_cents: 500,
		annual_amount_cents: 5000,
		allow_custom_amount: false
	};
	const customDonationTier = {
		id: 'tier-pwyw',
		name: 'Pay What You Want',
		billing_type: 'recurring',
		amount_cents: 0,
		monthly_amount_cents: 0,
		annual_amount_cents: 0,
		allow_custom_amount: true
	};

	assert.equal(isFreeOrOneTimeMembershipTier(followerTier), true);
	assert.equal(isFreeOrOneTimeMembershipTier(recurringPaidTier), false);
	assert.equal(isFreeOrOneTimeMembershipTier(customDonationTier), false);

	const publicProgram = { enabled: true, access_mode: 'public', contribution_mode: 'donation' };
	assert.equal(canAutoJoinFreeMembershipTier(publicProgram, followerTier), true);
	assert.equal(canAutoJoinFreeMembershipTier(publicProgram, recurringPaidTier), false);
	assert.equal(canAutoJoinFreeMembershipTier(publicProgram, customDonationTier), false);
	assert.equal(
		canAutoJoinFreeMembershipTier(
			{ enabled: true, access_mode: 'private_request', contribution_mode: 'donation' },
			followerTier
		),
		false
	);

	const returnPath = buildMembershipReturnPath(
		/** @type {any} */ ({
			slug: 'tempe-bicycle-action-group',
			tierId: followerTier.id,
			autoJoin: true,
			fullName: 'Taylor Rider',
			email: 'Taylor@Example.org',
			phone: '480-555-0142'
		})
	);
	assert.equal(
		returnPath,
		`/groups/tempe-bicycle-action-group/membership?tier=${followerTier.id}&auto_join=1`
	);
	assert.equal(returnPath.includes('Taylor'), false);
	assert.equal(returnPath.includes('Example.org'), false);
	assert.equal(returnPath.includes('480-555-0142'), false);
	assert.equal(hasMembershipAutoJoinParam(returnPath), true);
	assert.deepEqual(parseMembershipHandoffParams(returnPath), {
		tier: followerTier.id,
		interval: '',
		amount: '',
		auto_join: true
	});

	/** @type {Map<string, string>} */
	const backing = new Map();
	const mockStorage = {
		/** @param {string} k */
		getItem: (k) => backing.get(k) ?? null,
		/**
		 * @param {string} k
		 * @param {string} v
		 */
		setItem: (k, v) => {
			backing.set(k, v);
		},
		/** @param {string} k */
		removeItem: (k) => {
			backing.delete(k);
		}
	};

	const now = 1_700_500_000_000;
	assert.equal(
		stashMembershipAutoJoinHandoff(
			'tempe-bicycle-action-group',
			{ tierId: followerTier.id, email: 'Taylor@Example.org' },
			{ storage: mockStorage, now }
		),
		true
	);

	// Mismatched verified email is rejected without consuming the valid handoff
	assert.equal(
		consumeMembershipAutoJoinHandoff('tempe-bicycle-action-group', {
			storage: mockStorage,
			now: now + 2_000,
			expectedTierId: followerTier.id,
			expectedEmail: 'someone-else@example.org'
		}),
		null
	);

	// Matching verified email + tier consumes once and clears record
	assert.deepEqual(
		consumeMembershipAutoJoinHandoff('tempe-bicycle-action-group', {
			storage: mockStorage,
			now: now + 3_000,
			expectedTierId: followerTier.id,
			expectedEmail: 'taylor@example.org'
		}),
		{
			tier_id: followerTier.id,
			email: 'taylor@example.org'
		}
	);
	assert.equal(
		consumeMembershipAutoJoinHandoff('tempe-bicycle-action-group', {
			storage: mockStorage,
			now: now + 4_000,
			expectedTierId: followerTier.id,
			expectedEmail: 'taylor@example.org'
		}),
		null
	);

	stashMembershipAutoJoinHandoff(
		'tempe-bicycle-action-group',
		{ tierId: followerTier.id, email: 'taylor@example.org' },
		{ storage: mockStorage, now }
	);
	clearMembershipAutoJoinHandoff('tempe-bicycle-action-group', { storage: mockStorage });
	assert.equal(backing.size, 0);
});

test('policy markdown sanitization and membership templates enforce Lane Lines and atomic staging invariants', () => {
	const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
	const renderedPolicy = renderMarkdown(
		'## Rider Agreement\n- Obey local laws\n<script>alert(1)</script>\nSee [Safety](https://3fp.org/learn) or [Bad](javascript:alert(1)).'
	);
	assert.match(renderedPolicy, /<h2>Rider Agreement<\/h2>/);
	assert.match(renderedPolicy, /<li>Obey local laws<\/li>/);
	assert.doesNotMatch(renderedPolicy, /<script>/i);
	assert.doesNotMatch(renderedPolicy, /javascript:/i);
	assert.match(renderedPolicy, /href="https:\/\/3fp\.org\/learn"/);

	const manageSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/groups/[slug]/manage/membership/+page.svelte'),
		'utf8'
	);
	assert.doesNotMatch(manageSource, /preset-tonal-/);
	assert.equal((manageSource.match(/Copy Join Link/g) || []).length, 1);
	assert.equal((manageSource.match(/data-testid="save-program-and-tiers/g) || []).length, 1);
	assert.doesNotMatch(manageSource, /refreshProgramBundle/);
	assert.match(manageSource, /<RovingTabList\b/);
	assert.match(manageSource, /id="membership-tab-members"/);
	assert.match(manageSource, /panelId="membership-panel-members"/);
	assert.match(manageSource, /id="membership-tab-program"/);
	assert.match(manageSource, /panelId="membership-panel-program"/);
	assert.match(manageSource, /<TabPanelShell\b/);
	assert.match(manageSource, /review_notes:\s*reviewNotes/);
	assert.match(manageSource, /resolveApplicationAnswerLabel/);

	const publicMembershipSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/groups/[slug]/membership/+page.svelte'),
		'utf8'
	);
	assert.doesNotMatch(publicMembershipSource, /preset-tonal-/);
	assert.doesNotMatch(publicMembershipSource, /Apply for Membership/);
	assert.doesNotMatch(publicMembershipSource, /Email Magic Link to Apply/);
	assert.match(publicMembershipSource, /\{@html policyHtml\}/);
	assert.match(publicMembershipSource, /consumeMembershipAutoJoinHandoff/);

	const micrositeJoinSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/[siteSlug]/join/+page.svelte'),
		'utf8'
	);
	assert.match(micrositeJoinSource, /let selectedTierId = \$state\(\s*untrack\(/);
	assert.match(micrositeJoinSource, /\{@html policyHtml\}/);
	assert.match(micrositeJoinSource, /\{#if capabilities\.groupProfileHref\}/);

	const stripeCardSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/groups/GroupStripePaymentCard.svelte'),
		'utf8'
	);
	assert.doesNotMatch(stripeCardSource, /preset-tonal-/);
	assert.match(publicMembershipSource, /submitMembershipMagicLinkHandoff/);
	assert.match(publicMembershipSource, /clearMembershipHandoff/);

	const layoutSource = fs.readFileSync(path.join(repoRoot, 'src/routes/+layout.svelte'), 'utf8');
	assert.match(layoutSource, /clearMembershipHandoff/);
});

test('mid-save failure rolls back deleted defaults and staged inserts so retry leaves zero duplicate tiers and retains historical answers', async () => {
	const programUuid = '00000000-0000-4000-8000-000000008801';
	const store = createMembershipSupabaseMock({
		programs: [
			{
				id: programUuid,
				group_id: 'group-rollback',
				enabled: true,
				access_mode: 'public',
				contribution_mode: 'donation',
				cta_label: 'Follow',
				policy_markdown: 'Original policy v1',
				policy_version: 1,
				policy_updated_at: null,
				default_tier_id: 'tier-old-default',
				updated_at: '2026-11-29T00:00:00.000Z'
			}
		],
		tiers: [
			{
				id: 'tier-old-default',
				program_id: programUuid,
				name: 'Legacy Default',
				description: 'Will be replaced by Neighbor',
				amount_cents: 0,
				monthly_amount_cents: null,
				annual_amount_cents: null,
				currency: 'usd',
				billing_type: 'one_time',
				interval_unit: null,
				interval_count: null,
				is_default: true,
				is_active: true,
				sort_order: 0,
				allow_custom_amount: false,
				min_amount_cents: null,
				updated_at: '2026-11-29T00:00:00.000Z'
			},
			{
				id: 'tier-keep',
				program_id: programUuid,
				name: 'Supporter',
				description: 'Original description',
				amount_cents: 500,
				monthly_amount_cents: 500,
				annual_amount_cents: 5000,
				currency: 'usd',
				billing_type: 'recurring',
				interval_unit: 'month',
				interval_count: 1,
				is_default: false,
				is_active: true,
				sort_order: 1,
				allow_custom_amount: false,
				min_amount_cents: null,
				updated_at: '2026-11-29T00:00:00.000Z'
			}
		],
		formFields: [
			{
				id: 'field-answered',
				program_id: programUuid,
				field_type: 'text',
				label: 'Why do you ride with us?',
				help_text: null,
				required: true,
				options_json: [],
				sort_order: 0,
				active: true,
				updated_at: '2026-11-29T00:00:00.000Z'
			},
			{
				id: 'field-unused',
				program_id: programUuid,
				field_type: 'checkbox',
				label: 'Unused Temporary Prompt',
				help_text: null,
				required: false,
				options_json: [],
				sort_order: 10,
				active: true,
				updated_at: '2026-11-29T00:00:00.000Z'
			}
		],
		applicationAnswers: [
			{
				id: 'answer-hist-1',
				application_id: 'app-hist-1',
				field_id: 'field-answered',
				value_json: 'Safe bike lanes across Tempe'
			}
		]
	});

	// Non-missing RPC constraint errors (e.g. 23514) surface directly without invoking sequential fallback.
	/** @type {any} */ (store).rpc = async () => ({
		data: null,
		error: {
			code: '23514',
			message: 'new row violates check constraint'
		}
	});
	const constraintRpcFailure = await executeUnifiedProgramAndTiersSave({
		serviceSupabase: store,
		before: store.tables.group_membership_programs[0],
		existingTiers: store.tables.group_membership_tiers,
		existingFields: store.tables.group_membership_form_fields,
		now: '2026-11-30T09:59:00.000Z',
		payload: { cta_label: 'Join Club' }
	});
	assert.equal(constraintRpcFailure.ok, false);
	assert.equal(constraintRpcFailure.status, 400);
	assert.equal(constraintRpcFailure.error, 'new row violates check constraint');
	assert.equal(store.tables.group_membership_programs[0].cta_label, 'Follow');

	// Verify pre-migration PGRST202 fallback engages cleanly while mid-save failure triggers compensating rollback.
	/** @type {any} */ (store).rpc = async () => ({
		data: null,
		error: {
			code: 'PGRST202',
			message:
				'Could not find the function public.save_group_membership_program_bundle in the schema cache'
		}
	});

	const savePayload = {
		enabled: true,
		access_mode: 'private_request',
		contribution_mode: 'donation',
		cta_label: 'Join Club',
		policy_markdown: 'Updated policy v2',
		default_tier_id: 'draft-neighbor',
		deleted_tier_ids: ['tier-old-default'],
		tiers: [
			{
				id: 'draft-neighbor',
				name: 'Neighbor',
				description: 'New free default tier',
				billing_type: 'one_time',
				amount_cents: 0,
				monthly_amount_cents: null,
				annual_amount_cents: null,
				is_default: true,
				is_active: true,
				sort_order: 0
			},
			{
				id: 'tier-keep',
				name: 'Supporter Plus',
				description: 'Edited recurring tier',
				monthly_amount_cents: 1000,
				annual_amount_cents: 10000,
				is_active: true,
				sort_order: 1
			}
		],
		deleted_field_ids: ['field-answered', 'field-unused'],
		form_fields: [
			{
				id: 'draft-field-emergency',
				field_type: 'text',
				label: 'Emergency Contact Phone',
				required: true,
				active: true,
				sort_order: 0
			}
		]
	};

	// Fail AFTER tier delete, tier update, tier insert, and field delete/soft-delete have executed!
	let failNextFieldInsert = true;
	store.setFaultInjector(({ tableName, action }) => {
		if (
			failNextFieldInsert &&
			tableName === 'group_membership_form_fields' &&
			action === 'insert'
		) {
			failNextFieldInsert = false;
			return { code: 'XX000', message: 'Simulated transient database failure mid-save' };
		}
		return null;
	});

	let auditCountDuringFailure = 0;
	const failedSave = await executeUnifiedProgramAndTiersSave({
		serviceSupabase: store,
		before: store.tables.group_membership_programs[0],
		existingTiers: store.tables.group_membership_tiers,
		existingFields: store.tables.group_membership_form_fields,
		now: '2026-11-30T10:00:00.000Z',
		payload: savePayload,
		onTierCreated: () => {
			auditCountDuringFailure += 1;
		},
		onTierUpdated: () => {
			auditCountDuringFailure += 1;
		},
		onTierDeleted: () => {
			auditCountDuringFailure += 1;
		},
		onFieldCreated: () => {
			auditCountDuringFailure += 1;
		},
		onFieldDeleted: () => {
			auditCountDuringFailure += 1;
		}
	});

	assert.equal(failedSave.ok, false);
	assert.equal(failedSave.rolledBack, true);
	assert.equal(auditCountDuringFailure, 0);

	// Original default_tier_id, tiers, fields, and historical answers must all be intact after rollback!
	assert.equal(store.tables.group_membership_programs[0].default_tier_id, 'tier-old-default');
	assert.equal(store.tables.group_membership_programs[0].policy_markdown, 'Original policy v1');
	assert.equal(store.tables.group_membership_programs[0].policy_version, 1);
	assert.equal(store.tables.group_membership_tiers.length, 2);
	const restoredOldDefault = store.tables.group_membership_tiers.find(
		(t) => t.id === 'tier-old-default'
	);
	const restoredKeep = store.tables.group_membership_tiers.find((t) => t.id === 'tier-keep');
	assert.ok(restoredOldDefault);
	assert.equal(restoredOldDefault.is_default, true);
	assert.ok(restoredKeep);
	assert.equal(restoredKeep.name, 'Supporter');
	assert.equal(store.tables.group_membership_form_fields.length, 2);
	const restoredAnsweredField = store.tables.group_membership_form_fields.find(
		(f) => f.id === 'field-answered'
	);
	assert.ok(restoredAnsweredField);
	assert.equal(restoredAnsweredField.active, true);
	assert.equal(restoredAnsweredField.required, true);
	assert.equal(store.tables.group_membership_application_answers.length, 1);

	// Now retry the exact same save payload: must succeed cleanly with ZERO duplicate Neighbor tiers,
	// valid new default_tier_id, hard-deleted unused field, and soft-deactivated answered field retaining historical answers!
	let retryAudits = 0;
	const retriedSave = await executeUnifiedProgramAndTiersSave({
		serviceSupabase: store,
		before: store.tables.group_membership_programs[0],
		existingTiers: store.tables.group_membership_tiers,
		existingFields: store.tables.group_membership_form_fields,
		now: '2026-11-30T10:02:00.000Z',
		payload: savePayload,
		onTierCreated: () => {
			retryAudits += 1;
		}
	});

	assert.equal(retriedSave.ok, true);
	assert.equal(retryAudits, 1);
	const neighborTiers = store.tables.group_membership_tiers.filter((t) => t.name === 'Neighbor');
	assert.equal(neighborTiers.length, 1);
	assert.equal(neighborTiers[0].is_default, true);
	assert.equal(store.tables.group_membership_programs[0].default_tier_id, neighborTiers[0].id);
	assert.equal(store.tables.group_membership_tiers.length, 2);

	// Historical application answers are retained; answered field is soft-deactivated, unused field is hard-deleted.
	assert.equal(store.tables.group_membership_application_answers.length, 1);
	assert.equal(
		store.tables.group_membership_application_answers[0].value_json,
		'Safe bike lanes across Tempe'
	);
	const retiredAnsweredField = store.tables.group_membership_form_fields.find(
		(f) => f.id === 'field-answered'
	);
	assert.ok(retiredAnsweredField);
	assert.equal(retiredAnsweredField.active, false);
	assert.equal(retiredAnsweredField.required, false);
	assert.equal(retiredAnsweredField.label, 'Why do you ride with us?');
	assert.equal(
		store.tables.group_membership_form_fields.some((f) => f.id === 'field-unused'),
		false
	);
});

test('disposable magic-link handoff purges storage on failed submission or email mismatch while supporting same-browser cross-tab auto-join', async () => {
	/**
	 * @param {Map<string, string>} map
	 */
	function createStorage(map) {
		return {
			/** @param {string} key */
			getItem: (key) => map.get(key) ?? null,
			/**
			 * @param {string} key
			 * @param {string} value
			 */
			setItem: (key, value) => {
				map.set(key, value);
			},
			/** @param {string} key */
			removeItem: (key) => {
				map.delete(key);
			}
		};
	}

	const sharedLocalBacking = new Map();
	const tabASessionBacking = new Map();
	const tabBSessionBacking = new Map();
	const otherBrowserBacking = new Map();

	const slug = 'tempe-bicycle-action-group';
	const tierId = '7acb25f1-ff8a-4ff5-9f1e-fcef0e5ea358';
	const contactKey = `3fp:membership_handoff_contact:${slug}`;
	const autoJoinKey = `3fp:membership_handoff_auto_join:${slug}`;
	const now = 1_701_000_000_000;

	assert.equal(
		extractMembershipSlugFromPath(`/groups/${slug}/membership?tier=${tierId}&auto_join=1#join`),
		slug
	);
	assert.equal(extractMembershipSlugFromPath('/ride'), '');

	const previousWindow = globalThis.window;
	try {
		// Tab A in Browser 1: seed stale handoff, then simulate a FAILED magic-link login (HTTP 400).
		globalThis.window = /** @type {any} */ ({
			localStorage: createStorage(sharedLocalBacking),
			sessionStorage: createStorage(tabASessionBacking)
		});

		stashMembershipContactHandoff(
			slug,
			{ fullName: 'Stale Rider', email: 'stale@example.org', phone: '480-555-0100' },
			{ now }
		);
		stashMembershipAutoJoinHandoff(slug, { tierId, email: 'stale@example.org' }, { now });
		assert.equal(sharedLocalBacking.has(contactKey), true);
		assert.equal(sharedLocalBacking.has(autoJoinKey), true);

		const failedLogin = await submitMembershipMagicLinkHandoff({
			slug,
			tierId,
			autoJoin: true,
			contact: {
				full_name: 'Jordan Rider',
				email: 'jordan@example.org',
				phone: '480-555-0199'
			},
			turnstileToken: 'bad-token',
			now,
			fetchImpl: async () =>
				new Response(JSON.stringify({ error: 'Verification failed. Please try again.' }), {
					status: 400,
					headers: { 'content-type': 'application/json' }
				})
		});

		assert.equal(failedLogin.ok, false);
		assert.equal(sharedLocalBacking.size, 0);
		assert.equal(tabASessionBacking.size, 0);

		// Network exception during magic-link submission also leaves zero handoff state in storage.
		const networkFailure = await submitMembershipMagicLinkHandoff({
			slug,
			tierId,
			autoJoin: true,
			contact: {
				full_name: 'Jordan Rider',
				email: 'jordan@example.org',
				phone: '480-555-0199'
			},
			now,
			fetchImpl: async () => {
				throw new Error('Network offline');
			}
		});
		assert.equal(networkFailure.ok, false);
		assert.equal(sharedLocalBacking.size, 0);
		assert.equal(tabASessionBacking.size, 0);

		// Successful magic-link submission in Tab A stashes handoff in localStorage + sessionStorage.
		/** @type {any} */
		let capturedLoginBody = null;
		const okLogin = await submitMembershipMagicLinkHandoff({
			slug,
			tierId,
			autoJoin: true,
			contact: {
				full_name: 'Jordan Rider',
				email: 'Jordan@Example.org',
				phone: '480-555-0199'
			},
			turnstileToken: 'ok-token',
			now,
			fetchImpl: async (_url, init) => {
				capturedLoginBody = JSON.parse(String(init?.body || '{}'));
				return new Response(JSON.stringify({ message: 'Magic link sent.' }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
		});
		assert.equal(okLogin.ok, true);
		assert.equal(
			capturedLoginBody.returnTo,
			`/groups/${slug}/membership?tier=${tierId}&auto_join=1`
		);
		assert.equal(sharedLocalBacking.has(contactKey), true);
		assert.equal(sharedLocalBacking.has(autoJoinKey), true);

		// Different browser (e.g. phone or separate profile with empty localStorage): cannot auto-join.
		globalThis.window = /** @type {any} */ ({
			localStorage: createStorage(otherBrowserBacking),
			sessionStorage: createStorage(new Map())
		});
		assert.equal(
			consumeMembershipAutoJoinHandoff(slug, {
				now: now + 5_000,
				expectedTierId: tierId,
				expectedEmail: 'jordan@example.org',
				clearOnMismatch: true
			}),
			null
		);

		// New Tab B in the SAME browser (shares localStorage, fresh empty sessionStorage):
		// verified rider automatically restores contact + auto_join once, disposing storage immediately.
		globalThis.window = /** @type {any} */ ({
			localStorage: createStorage(sharedLocalBacking),
			sessionStorage: createStorage(tabBSessionBacking)
		});
		assert.equal(tabBSessionBacking.size, 0);
		assert.deepEqual(
			consumeMembershipContactHandoff(slug, {
				now: now + 5_000,
				consume: true,
				expectedEmail: 'jordan@example.org',
				clearOnMismatch: true
			}),
			{
				full_name: 'Jordan Rider',
				email: 'jordan@example.org',
				phone: '480-555-0199'
			}
		);
		assert.deepEqual(
			consumeMembershipAutoJoinHandoff(slug, {
				now: now + 5_000,
				expectedTierId: tierId,
				expectedEmail: 'jordan@example.org',
				clearOnMismatch: true
			}),
			{
				tier_id: tierId,
				email: 'jordan@example.org'
			}
		);
		assert.equal(sharedLocalBacking.size, 0);
		assert.equal(tabBSessionBacking.size, 0);

		// Shared-browser safety: if another user signs in while a handoff is stashed, clearOnMismatch purges PII.
		stashMembershipContactHandoff(
			slug,
			{
				fullName: 'Private Rider',
				email: 'private@example.org',
				phone: '480-555-0177',
				authEmail: 'private@example.org'
			},
			{ now }
		);
		stashMembershipAutoJoinHandoff(slug, { tierId, email: 'private@example.org' }, { now });
		assert.equal(
			consumeMembershipContactHandoff(slug, {
				now: now + 1_000,
				consume: true,
				expectedEmail: 'different-user@example.org',
				clearOnMismatch: true
			}),
			null
		);
		assert.equal(
			consumeMembershipAutoJoinHandoff(slug, {
				now: now + 1_000,
				expectedTierId: tierId,
				expectedEmail: 'different-user@example.org',
				clearOnMismatch: true
			}),
			null
		);
		assert.equal(sharedLocalBacking.size, 0);

		// Explicit disposal helpers also purge any remaining keys cleanly.
		stashMembershipAutoJoinHandoff(slug, { tierId, email: 'temp@example.org' }, { now });
		clearMembershipAutoJoinHandoff(slug);
		assert.equal(sharedLocalBacking.size, 0);
		stashMembershipContactHandoff(slug, { fullName: 'Temp', email: 'temp@example.org' }, { now });
		stashMembershipAutoJoinHandoff(slug, { tierId, email: 'temp@example.org' }, { now });
		clearMembershipHandoff(slug);
		assert.equal(sharedLocalBacking.size, 0);
	} finally {
		globalThis.window = previousWindow;
	}
});
