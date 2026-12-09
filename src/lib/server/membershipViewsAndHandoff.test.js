import assert from 'node:assert/strict';
import { createHash, hkdfSync } from 'node:crypto';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
	buildMembershipReturnPath,
	canAutoJoinFreeMembershipTier,
	clearMembershipAutoJoinHandoff,
	clearMembershipHandoff,
	consumeMembershipAutoJoinHandoff,
	consumeMembershipContactHandoff,
	extractMembershipReturnGroupSlug,
	extractMembershipSlugFromPath,
	hasMembershipAutoJoinParam,
	isFreeOrOneTimeMembershipTier,
	MEMBERSHIP_CONTACT_HANDOFF_TTL_MS,
	MEMBERSHIP_HANDOFF_QUERY_PARAM,
	normalizeMembershipManageViewParam,
	parseMembershipHandoffParams,
	resolveInitialMembershipManageView,
	resolveRestoredMembershipContact,
	stashMembershipAutoJoinHandoff,
	stashMembershipContactHandoff,
	stripMembershipHandoffTokenFromPath,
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
	resolveRegisteredLoginMembershipContact,
	resolveRegisteredLoginReturnPath
} from '../security/navigation.js';
import {
	buildMembershipHandoffEnvSource,
	computeMembershipHandoffKeyFingerprint,
	HANDOFF_DOMAIN_CONTEXT,
	inspectMembershipHandoffKeyConfig,
	openMembershipContactHandoff,
	resolveMembershipHandoffEncryptionKey,
	resolveMembershipHandoffEncryptionKeys,
	resolveMembershipViewerContactState,
	sanitizeAndSealMembershipReturnPath,
	sealMembershipContactHandoff
} from './membershipHandoffCrypto.js';
import { respond } from './groupApiResponse.js';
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
		 * @param {string} fnName
		 * @param {Record<string, any>} [args]
		 */
		async rpc(fnName, args = {}) {
			assert.equal(fnName, 'save_group_membership_program_bundle', `Unexpected RPC ${fnName}`);
			const programId = args.p_program_id;
			const plan = args.p_mutation_plan || {};
			const now = args.p_now || new Date().toISOString();
			const program = tables.group_membership_programs.find((row) => row.id === programId);
			if (!program) {
				return {
					data: null,
					error: { code: 'P0002', message: 'Membership program not found.' }
				};
			}

			/** @type {Array<{ before: Record<string, any> }>} */
			const deletedTiers = [];
			/** @type {Array<{ before: Record<string, any>; after: Record<string, any> }>} */
			const updatedTiers = [];
			/** @type {Array<Record<string, any>>} */
			const createdTiers = [];
			/** @type {Array<{ before: Record<string, any> }>} */
			const deletedFields = [];
			/** @type {Array<{ before: Record<string, any>; after: Record<string, any> }>} */
			const updatedFields = [];
			/** @type {Array<Record<string, any>>} */
			const createdFields = [];

			const tierDeletes = Array.isArray(plan.tier_deletes) ? plan.tier_deletes : [];
			const deletedTierIds = new Set(tierDeletes.map((entry) => entry.id));
			if (program.default_tier_id && deletedTierIds.has(program.default_tier_id)) {
				program.default_tier_id = null;
				program.updated_at = now;
			}

			const liveStatuses = new Set(['active', 'past_due', 'paused']);
			for (const entry of tierDeletes) {
				const target = tables.group_membership_tiers.find(
					(row) => row.id === entry.id && row.program_id === programId
				);
				if (!target) continue;
				const hasLiveMember = tables.group_memberships.some(
					(m) => m.tier_id === target.id && liveStatuses.has(String(m.status || '').toLowerCase())
				);
				if (hasLiveMember) {
					return {
						data: null,
						error: {
							code: 'P0001',
							details: 'live_membership_conflict',
							message:
								'Cannot delete a tier while members are actively assigned to it. Deactivate the tier instead.'
						}
					};
				}
				const beforeSnap = { ...target };
				const isReferenced =
					Boolean(entry.soft_delete) ||
					tables.group_memberships.some((m) => m.tier_id === target.id) ||
					tables.group_membership_applications.some((a) => a.selected_tier_id === target.id) ||
					tables.group_membership_tier_change_requests.some(
						(r) => r.requested_tier_id === target.id
					) ||
					tables.group_membership_payment_transitions.some((t) => t.tier_id === target.id);
				if (isReferenced) {
					Object.assign(target, { is_active: false, is_default: false, updated_at: now });
				} else {
					const idx = tables.group_membership_tiers.indexOf(target);
					if (idx >= 0) tables.group_membership_tiers.splice(idx, 1);
				}
				deletedTiers.push({ before: beforeSnap });
			}

			for (const entry of Array.isArray(plan.tier_updates) ? plan.tier_updates : []) {
				const target = tables.group_membership_tiers.find(
					(row) => row.id === entry.id && row.program_id === programId
				);
				if (!target) continue;
				const beforeSnap = { ...target };
				Object.assign(target, entry.updates || {}, { updated_at: now });
				updatedTiers.push({ before: beforeSnap, after: { ...target } });
			}

			/** @type {Map<string, string>} */
			const createdTierIdByClientId = new Map();
			let resolvedDefaultTierId = plan.desired_default_tier_id || null;
			const desiredDefaultClientId = plan.desired_default_client_id || null;
			const desiredDefaultCreateIndex =
				typeof plan.desired_default_create_index === 'number'
					? plan.desired_default_create_index
					: -1;

			const tierCreates = Array.isArray(plan.tier_creates) ? plan.tier_creates : [];
			for (let index = 0; index < tierCreates.length; index += 1) {
				const entry = tierCreates[index];
				generatedSeq += 1;
				const created = {
					id: `group_membership_tiers-gen-${generatedSeq}`,
					...(entry.insert || {}),
					program_id: programId,
					is_default: false,
					created_at: now,
					updated_at: now
				};
				tables.group_membership_tiers.push(created);
				if (entry.client_id) {
					createdTierIdByClientId.set(entry.client_id, created.id);
				}
				if (
					!resolvedDefaultTierId &&
					!desiredDefaultClientId &&
					desiredDefaultCreateIndex === index &&
					created.is_active !== false
				) {
					resolvedDefaultTierId = created.id;
				}
				createdTiers.push({ ...created });
			}

			if (desiredDefaultClientId && createdTierIdByClientId.has(desiredDefaultClientId)) {
				resolvedDefaultTierId = createdTierIdByClientId.get(desiredDefaultClientId) || null;
			}

			for (const entry of Array.isArray(plan.field_deletes) ? plan.field_deletes : []) {
				const target = tables.group_membership_form_fields.find(
					(row) => row.id === entry.id && row.program_id === programId
				);
				if (!target) continue;
				const beforeSnap = { ...target };
				const hasAnswers =
					Boolean(entry.soft_delete) ||
					tables.group_membership_application_answers.some((ans) => ans.field_id === target.id);
				if (hasAnswers) {
					Object.assign(target, { active: false, required: false, updated_at: now });
				} else {
					const idx = tables.group_membership_form_fields.indexOf(target);
					if (idx >= 0) tables.group_membership_form_fields.splice(idx, 1);
				}
				deletedFields.push({ before: beforeSnap });
			}

			for (const entry of Array.isArray(plan.field_updates) ? plan.field_updates : []) {
				const target = tables.group_membership_form_fields.find(
					(row) => row.id === entry.id && row.program_id === programId
				);
				if (!target) continue;
				const beforeSnap = { ...target };
				Object.assign(target, entry.updates || {}, { updated_at: now });
				updatedFields.push({ before: beforeSnap, after: { ...target } });
			}

			for (const entry of Array.isArray(plan.field_creates) ? plan.field_creates : []) {
				generatedSeq += 1;
				const created = {
					id: `group_membership_form_fields-gen-${generatedSeq}`,
					...(entry.insert || {}),
					program_id: programId,
					created_at: now,
					updated_at: now
				};
				tables.group_membership_form_fields.push(created);
				createdFields.push({ ...created });
			}

			if (resolvedDefaultTierId) {
				const targetDefault = tables.group_membership_tiers.find(
					(row) => row.id === resolvedDefaultTierId && row.program_id === programId
				);
				if (!targetDefault) {
					return {
						data: null,
						error: {
							code: '22023',
							message: 'Default tier must belong to this membership program.'
						}
					};
				}
				if (targetDefault.is_active === false) {
					resolvedDefaultTierId = null;
				}
			}

			for (const tier of tables.group_membership_tiers) {
				if (tier.program_id !== programId) continue;
				tier.is_default = Boolean(resolvedDefaultTierId && tier.id === resolvedDefaultTierId);
				tier.updated_at = now;
			}
			for (const item of createdTiers) {
				item.is_default = Boolean(resolvedDefaultTierId && item.id === resolvedDefaultTierId);
			}
			for (const item of updatedTiers) {
				item.after.is_default = Boolean(
					resolvedDefaultTierId && item.after.id === resolvedDefaultTierId
				);
			}

			const progUpd = plan.program_updates || {};
			if (progUpd.enabled !== undefined) program.enabled = progUpd.enabled;
			if (progUpd.access_mode !== undefined) program.access_mode = progUpd.access_mode;
			if (progUpd.cta_label !== undefined) program.cta_label = progUpd.cta_label;
			if (progUpd.contribution_mode !== undefined)
				program.contribution_mode = progUpd.contribution_mode;
			program.default_tier_id = resolvedDefaultTierId;
			if (progUpd.has_policy_markdown) {
				program.policy_markdown = progUpd.policy_markdown;
				if (progUpd.update_policy_timestamp) {
					program.policy_updated_at = now;
				}
				if (progUpd.policy_version !== undefined) {
					program.policy_version = progUpd.policy_version;
				}
			}
			program.updated_at = now;

			return {
				data: {
					program: { ...program },
					default_tier_id: resolvedDefaultTierId,
					created_tiers: createdTiers,
					updated_tiers: updatedTiers,
					deleted_tiers: deletedTiers,
					created_fields: createdFields,
					updated_fields: updatedFields,
					deleted_fields: deletedFields
				},
				error: null
			};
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
		getGroupClaimStatusFn: async () => true,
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
	assert.equal(
		(publicMembershipSource.match(/data-testid="membership-policy-section"/g) || []).length,
		1
	);
	assert.equal((publicMembershipSource.match(/bind:this=\{paymentElementHost\}/g) || []).length, 1);
	assert.equal((publicMembershipSource.match(/class="billing-toggle"/g) || []).length, 1);
	assert.equal((publicMembershipSource.match(/class="tiers-grid"/g) || []).length, 1);
	assert.equal((publicMembershipSource.match(/class="custom-amount-wrapper"/g) || []).length, 1);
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

test('RPC errors surface directly without partial writes or audit callbacks and healthy RPC retries retain historical answers', async () => {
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

	const defaultRpc = store.rpc.bind(store);
	let nonRpcTableWrites = 0;
	store.setFaultInjector(({ tableName, action }) => {
		if (action !== 'select') {
			nonRpcTableWrites += 1;
			return {
				code: 'XX000',
				message: `Unexpected non-RPC table write to ${tableName}`
			};
		}
		return null;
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

	const rpcErrorCases = [
		{
			label: 'constraint violation (23514)',
			response: {
				data: null,
				error: { code: '23514', message: 'new row violates check constraint' }
			},
			expectedStatus: 400,
			expectedError: 'new row violates check constraint'
		},
		{
			label: 'missing PostgREST RPC (PGRST202)',
			response: {
				data: null,
				error: {
					code: 'PGRST202',
					message:
						'Could not find the function public.save_group_membership_program_bundle in the schema cache'
				}
			},
			expectedStatus: 400,
			expectedError:
				'Could not find the function public.save_group_membership_program_bundle in the schema cache'
		},
		{
			label: 'missing PostgreSQL function (42883)',
			response: {
				data: null,
				error: {
					code: '42883',
					message: 'function public.save_group_membership_program_bundle does not exist'
				}
			},
			expectedStatus: 400,
			expectedError: 'function public.save_group_membership_program_bundle does not exist'
		},
		{
			label: 'not found (P0002)',
			response: {
				data: null,
				error: { code: 'P0002', message: 'Membership program not found.' }
			},
			expectedStatus: 404,
			expectedError: 'Membership program not found.'
		},
		{
			label: 'live membership conflict (409)',
			response: {
				data: null,
				error: {
					code: 'P0001',
					details: 'live_membership_conflict',
					message:
						'Cannot delete a tier while members are actively assigned to it. Deactivate the tier instead.'
				}
			},
			expectedStatus: 409,
			expectedError:
				'Cannot delete a tier while members are actively assigned to it. Deactivate the tier instead.'
		},
		{
			label: 'empty RPC bundle (500)',
			response: { data: {}, error: null },
			expectedStatus: 500,
			expectedError: 'Membership program save returned an empty result.'
		}
	];

	for (const errorCase of rpcErrorCases) {
		/** @type {any} */ (store).rpc = async () => errorCase.response;
		let auditCount = 0;
		const failedSave = await executeUnifiedProgramAndTiersSave({
			serviceSupabase: store,
			before: store.tables.group_membership_programs[0],
			existingTiers: store.tables.group_membership_tiers,
			existingFields: store.tables.group_membership_form_fields,
			now: '2026-11-30T10:00:00.000Z',
			payload: savePayload,
			onTierCreated: () => {
				auditCount += 1;
			},
			onTierUpdated: () => {
				auditCount += 1;
			},
			onTierDeleted: () => {
				auditCount += 1;
			},
			onFieldCreated: () => {
				auditCount += 1;
			},
			onFieldUpdated: () => {
				auditCount += 1;
			},
			onFieldDeleted: () => {
				auditCount += 1;
			}
		});

		assert.equal(failedSave.ok, false, errorCase.label);
		assert.equal(failedSave.status, errorCase.expectedStatus, errorCase.label);
		assert.equal(failedSave.error, errorCase.expectedError, errorCase.label);
		assert.equal(auditCount, 0, errorCase.label);
		assert.equal(nonRpcTableWrites, 0, errorCase.label);
		assert.equal(store.tables.group_membership_programs[0].default_tier_id, 'tier-old-default');
		assert.equal(store.tables.group_membership_programs[0].policy_markdown, 'Original policy v1');
		assert.equal(store.tables.group_membership_programs[0].policy_version, 1);
		assert.equal(store.tables.group_membership_tiers.length, 2);
		assert.equal(store.tables.group_membership_form_fields.length, 2);
		assert.equal(store.tables.group_membership_application_answers.length, 1);
	}

	// Restore the healthy RPC handler and retry the exact same save payload: must succeed cleanly
	// with zero duplicate tiers, valid default_tier_id, hard-deleted unused field, and soft-deactivated answered field.
	/** @type {any} */ (store).rpc = defaultRpc;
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
	assert.equal(nonRpcTableWrites, 0);
	const neighborTiers = store.tables.group_membership_tiers.filter((t) => t.name === 'Neighbor');
	assert.equal(neighborTiers.length, 1);
	assert.equal(neighborTiers[0].is_default, true);
	assert.equal(store.tables.group_membership_programs[0].default_tier_id, neighborTiers[0].id);
	assert.equal(store.tables.group_membership_tiers.length, 2);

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

test('encrypted magic-link handoff seals contacts cross-tab without URL PII and restores ahead of profile defaults', () => {
	const testEnv = {
		SOCIAL_TOKEN_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
	};
	const now = 1_710_000_000_000;
	const baseReturn = `${buildMembershipReturnPath({
		slug: 'metro-velo',
		tierId: 'tier-paid',
		billingInterval: 'year',
		customAmount: '45.00'
	})}&${MEMBERSHIP_HANDOFF_QUERY_PARAM}=mh1.forged.caller.token`;

	const sealedReturn = sanitizeAndSealMembershipReturnPath({
		returnPath: baseReturn,
		requestOrigin: 'https://3fp.org',
		authEmail: 'Alex.Rider@Example.com',
		contact: {
			full_name: 'Alex\nTrack\\Alias',
			email: 'Alex.Rider@Example.com',
			phone: '(555) 867-5309'
		},
		now,
		env: testEnv
	});

	assert.equal(isSafeInternalPath(sealedReturn), true);
	assert.equal(sealedReturn.includes('forged.caller.token'), false);
	assert.equal(sealedReturn.includes('Alex'), false);
	assert.equal(sealedReturn.includes('Track'), false);
	assert.equal(sealedReturn.includes('Example.com'), false);
	assert.equal(sealedReturn.includes('867-5309'), false);
	assert.equal(extractMembershipReturnGroupSlug(sealedReturn), 'metro-velo');

	const parsedSealedUrl = new URL(sealedReturn, 'https://3fp.org');
	const sealedToken = parsedSealedUrl.searchParams.get(MEMBERSHIP_HANDOFF_QUERY_PARAM);
	assert.ok(sealedToken && sealedToken.startsWith('mh1.'));

	// Simulate clicking the magic link in a fresh browser/device (zero localStorage/sessionStorage)
	const viewerState = resolveMembershipViewerContactState({
		groupSlug: 'metro-velo',
		user: { id: 'user-123', email: 'alex.rider@example.com' },
		handoffToken: sealedToken,
		memberships: [
			{
				contact_full_name: 'Old Club Name',
				contact_email: 'alex.rider@example.com',
				contact_phone: '555-111-2222'
			}
		],
		globalProfile: {
			full_name: 'Alex Global Profile',
			email: 'alex.rider@example.com',
			phone: '555-000-9999'
		},
		now: now + 60_000,
		env: testEnv
	});

	assert.deepEqual(viewerState.handoffContact, {
		full_name: 'AlexTrackAlias',
		email: 'alex.rider@example.com',
		phone: '(555) 867-5309'
	});
	assert.deepEqual(viewerState.currentUserProfile, {
		full_name: 'AlexTrackAlias',
		email: 'alex.rider@example.com',
		phone: '(555) 867-5309'
	});
	assert.equal(viewerState.currentUserEmail, 'alex.rider@example.com');

	// Stripping the token from browser history preserves tier, interval, and amount
	assert.equal(
		stripMembershipHandoffTokenFromPath(sealedReturn),
		'/groups/metro-velo/membership?tier=tier-paid&interval=year&amount=45.00'
	);
});

test('encrypted membership handoff rejects tampered, expired, cross-group, unauthenticated, and mismatched-email tokens', () => {
	const testEnv = {
		SOCIAL_TOKEN_ENCRYPTION_KEY: 'test-social-encryption-passphrase-for-handoff'
	};
	const now = 1_710_000_000_000;
	const token = sealMembershipContactHandoff({
		groupSlug: 'metro-velo',
		authEmail: 'rider@example.com',
		contact: {
			full_name: 'Taylor Rider',
			email: 'rider@example.com',
			phone: '555-234-5678'
		},
		now,
		env: testEnv
	});
	assert.ok(token);

	const parts = token.split('.');
	assert.equal(parts.length, 4);

	// Tampered ciphertext
	const flippedCipherChar = parts[3][0] === 'A' ? 'B' : 'A';
	const tamperedCipherToken = `${parts[0]}.${parts[1]}.${parts[2]}.${flippedCipherChar}${parts[3].slice(1)}`;
	assert.equal(
		openMembershipContactHandoff(tamperedCipherToken, {
			groupSlug: 'metro-velo',
			verifiedEmail: 'rider@example.com',
			now: now + 5_000,
			env: testEnv
		}),
		null
	);

	// Tampered auth tag
	const flippedTagChar = parts[2][0] === 'A' ? 'B' : 'A';
	const tamperedTagToken = `${parts[0]}.${parts[1]}.${flippedTagChar}${parts[2].slice(1)}.${parts[3]}`;
	assert.equal(
		openMembershipContactHandoff(tamperedTagToken, {
			groupSlug: 'metro-velo',
			verifiedEmail: 'rider@example.com',
			now: now + 5_000,
			env: testEnv
		}),
		null
	);

	// Expired (> 30 minutes)
	assert.equal(
		openMembershipContactHandoff(token, {
			groupSlug: 'metro-velo',
			verifiedEmail: 'rider@example.com',
			now: now + MEMBERSHIP_CONTACT_HANDOFF_TTL_MS + 1_000,
			env: testEnv
		}),
		null
	);

	// Cross-group replay
	assert.equal(
		openMembershipContactHandoff(token, {
			groupSlug: 'other-club',
			verifiedEmail: 'rider@example.com',
			now: now + 5_000,
			env: testEnv
		}),
		null
	);

	// Unauthenticated viewer
	const anonViewerState = resolveMembershipViewerContactState({
		groupSlug: 'metro-velo',
		user: null,
		handoffToken: token,
		now: now + 5_000,
		env: testEnv
	});
	assert.equal(anonViewerState.handoffContact, null);
	assert.equal(anonViewerState.currentUserProfile, null);
	assert.equal(anonViewerState.currentUserEmail, null);

	// Signed in as a different email: discards handoff without leaking Taylor's details
	const mismatchedViewerState = resolveMembershipViewerContactState({
		groupSlug: 'metro-velo',
		user: { id: 'user-other', email: 'someone-else@example.com' },
		handoffToken: token,
		globalProfile: {
			full_name: 'Someone Else',
			email: 'someone-else@example.com',
			phone: '555-999-0000'
		},
		now: now + 5_000,
		env: testEnv
	});
	assert.equal(mismatchedViewerState.handoffContact, null);
	assert.deepEqual(mismatchedViewerState.currentUserProfile, {
		full_name: 'Someone Else',
		email: 'someone-else@example.com',
		phone: '555-999-0000'
	});
	assert.equal(mismatchedViewerState.currentUserEmail, 'someone-else@example.com');
});

test('membership handoff key derivation enforces domain separation, falls back across secrets, and degrades cleanly when unset', () => {
	const hexSecret = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
	const rawSocialKey = Buffer.from(hexSecret, 'hex');
	const sha256SocialKey = createHash('sha256').update(hexSecret).digest();

	const keyFromSocial = resolveMembershipHandoffEncryptionKey({
		env: {
			SOCIAL_TOKEN_ENCRYPTION_KEY: hexSecret,
			OWNER_INVITE_SECRET: 'owner-secret',
			SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret'
		}
	});
	assert.ok(keyFromSocial);
	assert.equal(keyFromSocial.length, 32);
	assert.notDeepEqual(keyFromSocial, rawSocialKey);
	assert.notDeepEqual(keyFromSocial, sha256SocialKey);

	const keyFromOwnerInvite = resolveMembershipHandoffEncryptionKey({
		env: {
			SOCIAL_TOKEN_ENCRYPTION_KEY: '',
			OWNER_INVITE_SECRET: 'owner-secret',
			SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret'
		}
	});
	const keyFromServiceRole = resolveMembershipHandoffEncryptionKey({
		env: {
			SOCIAL_TOKEN_ENCRYPTION_KEY: '',
			OWNER_INVITE_SECRET: '',
			SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret'
		}
	});
	assert.ok(keyFromOwnerInvite);
	assert.ok(keyFromServiceRole);
	assert.notDeepEqual(keyFromSocial, keyFromOwnerInvite);
	assert.notDeepEqual(keyFromOwnerInvite, keyFromServiceRole);

	// Fallback round-trip works with SUPABASE_SERVICE_ROLE_KEY alone
	const serviceEnv = { SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret' };
	const now = 1_710_000_000_000;
	const serviceSealed = sealMembershipContactHandoff({
		groupSlug: 'desert-spokes',
		authEmail: 'member@example.com',
		contact: { full_name: 'Desert Rider', phone: '555-321-0000' },
		now,
		env: serviceEnv
	});
	assert.ok(serviceSealed);
	assert.deepEqual(
		openMembershipContactHandoff(serviceSealed, {
			groupSlug: 'desert-spokes',
			verifiedEmail: 'member@example.com',
			now: now + 1_000,
			env: serviceEnv
		}),
		{
			full_name: 'Desert Rider',
			email: 'member@example.com',
			phone: '555-321-0000'
		}
	);

	// Clean degradation when no secret is configured in test environments
	assert.equal(resolveMembershipHandoffEncryptionKey({ env: {} }), null);
	const degradedPath = sanitizeAndSealMembershipReturnPath({
		returnPath: `/groups/desert-spokes/membership?tier=tier-1&${MEMBERSHIP_HANDOFF_QUERY_PARAM}=stale`,
		requestOrigin: 'https://3fp.org',
		authEmail: 'member@example.com',
		contact: { full_name: 'Desert Rider', phone: '555-321-0000' },
		now,
		env: {}
	});
	assert.equal(degradedPath, '/groups/desert-spokes/membership?tier=tier-1');
});

test('header login forwards contact through encrypted handoff without localStorage PII while isolating anonymous and different-email tabs', () => {
	/**
	 * @param {Map<string, string>} map
	 * @param {{ forbidSet?: boolean; forbidGet?: boolean }} [guards]
	 */
	const makeStorage = (map, guards = {}) => ({
		/** @param {string} k */
		getItem: (k) => {
			if (guards.forbidGet) {
				throw new Error(`Unexpected getItem("${k}") on origin-wide localStorage`);
			}
			return map.get(k) ?? null;
		},
		/**
		 * @param {string} k
		 * @param {string} v
		 */
		setItem: (k, v) => {
			if (guards.forbidSet) {
				throw new Error(`Unexpected setItem("${k}") on origin-wide localStorage`);
			}
			map.set(k, v);
		},
		/** @param {string} k */
		removeItem: (k) => {
			map.delete(k);
		}
	});

	const sharedLocalMap = new Map([
		[
			'3fp:membership_handoff_contact:metro-velo',
			JSON.stringify({
				full_name: 'Legacy LocalStorage Leak',
				email: 'legacy@example.com',
				phone: '555-000-9999',
				expires_at: 1_710_001_800_000
			})
		]
	]);
	const tabOneSessionMap = new Map();
	const tabTwoAnonSessionMap = new Map();
	const tabThreeOtherUserSessionMap = new Map();
	const tabFourAuthedSessionMap = new Map();
	const previousWindow = globalThis.window;
	const handoffEnv = {
		SOCIAL_TOKEN_ENCRYPTION_KEY: 'farin-header-handoff-unit-key',
		OWNER_INVITE_SECRET: '',
		SUPABASE_SERVICE_ROLE_KEY: 'farin-header-service-role-unit-key'
	};
	const now = 1_710_000_000_000;

	try {
		// Tab 1: Guest types name + phone on /groups/metro-velo/membership and signs in via Header Login.
		// localStorage forbids both getItem and setItem (only removeItem cleanup is permitted).
		Object.defineProperty(globalThis, 'window', {
			configurable: true,
			writable: true,
			value: {
				localStorage: makeStorage(sharedLocalMap, { forbidSet: true, forbidGet: true }),
				sessionStorage: makeStorage(tabOneSessionMap)
			}
		});

		const draftFormState = {
			full_name: 'Jordan Header Login',
			email: '',
			phone: '555-404-2020'
		};

		const buildContactForHeader = (/** @type {{ email?: string } | undefined} */ loginContext) => {
			const typedEmail = draftFormState.email.trim().toLowerCase();
			const contextualEmail = String(loginContext?.email || '')
				.trim()
				.toLowerCase();
			if (typedEmail && contextualEmail && typedEmail !== contextualEmail) {
				return null;
			}
			return {
				full_name: draftFormState.full_name,
				email: typedEmail || contextualEmail,
				phone: draftFormState.phone
			};
		};

		const unregister = registerLoginReturnPathBuilder(
			'/groups/metro-velo/membership',
			(loginContext) => {
				const contact = buildContactForHeader(loginContext);
				if (contact) {
					stashMembershipContactHandoff('metro-velo', contact, { now });
				}
				return '/groups/metro-velo/membership?tier=tier-header&interval=year';
			},
			{
				buildMembershipContact: buildContactForHeader
			}
		);

		const builtPath = resolveRegisteredLoginReturnPath('/groups/metro-velo/membership', {
			email: 'Jordan@Example.com'
		});
		const headerMembershipContact = resolveRegisteredLoginMembershipContact(
			'/groups/metro-velo/membership',
			{ email: 'Jordan@Example.com' }
		);
		assert.equal(
			resolveRegisteredLoginMembershipContact('/groups/other-club/membership', {
				email: 'Jordan@Example.com'
			}),
			null
		);

		// Mismatched typed email vs header login email refuses to attach another person's draft contact
		draftFormState.email = 'someone-else@example.com';
		assert.equal(
			resolveRegisteredLoginMembershipContact('/groups/metro-velo/membership', {
				email: 'Jordan@Example.com'
			}),
			null
		);
		unregister();
		assert.equal(
			resolveRegisteredLoginMembershipContact('/groups/metro-velo/membership', {
				email: 'Jordan@Example.com'
			}),
			null
		);

		assert.equal(builtPath, '/groups/metro-velo/membership?tier=tier-header&interval=year');
		assert.deepEqual(headerMembershipContact, {
			full_name: 'Jordan Header Login',
			email: 'jordan@example.com',
			phone: '555-404-2020'
		});
		// Legacy localStorage entry was purged and zero plaintext PII was written to localStorage
		assert.equal(sharedLocalMap.size, 0);
		assert.equal(tabOneSessionMap.size, 1);

		// Server /api/v1/auth/login seals header login membershipContact into encrypted mh1.* handoff
		const sealedHeaderReturnPath = sanitizeAndSealMembershipReturnPath({
			returnPath: builtPath,
			requestOrigin: 'https://3fp.org',
			authEmail: 'Jordan@Example.com',
			contact: headerMembershipContact,
			now,
			env: handoffEnv
		});
		const sealedHeaderUrl = new URL(sealedHeaderReturnPath, 'https://3fp.org');
		const headerHandoffToken = sealedHeaderUrl.searchParams.get(MEMBERSHIP_HANDOFF_QUERY_PARAM);
		assert.ok(headerHandoffToken && headerHandoffToken.startsWith('mh1.'));
		assert.equal(sealedHeaderReturnPath.includes('Jordan'), false);
		assert.equal(sealedHeaderReturnPath.includes('404-2020'), false);

		// Tab 2 (anonymous same-origin tab): never receives or displays stashed or encrypted contact PII
		Object.defineProperty(globalThis, 'window', {
			configurable: true,
			writable: true,
			value: {
				localStorage: makeStorage(sharedLocalMap, { forbidSet: true, forbidGet: true }),
				sessionStorage: makeStorage(tabTwoAnonSessionMap)
			}
		});
		assert.equal(
			consumeMembershipContactHandoff('metro-velo', {
				now: now + 2_000,
				consume: false,
				verifiedEmail: ''
			}),
			null
		);
		assert.deepEqual(
			resolveMembershipViewerContactState({
				groupSlug: 'metro-velo',
				user: null,
				handoffToken: headerHandoffToken,
				now: now + 2_000,
				env: handoffEnv
			}),
			{
				currentUserEmail: null,
				currentUserProfile: null,
				handoffContact: null
			}
		);

		// Even in Tab 1 itself while still unauthenticated, verifiedEmail check blocks unauthenticated display
		Object.defineProperty(globalThis, 'window', {
			configurable: true,
			writable: true,
			value: {
				localStorage: makeStorage(sharedLocalMap, { forbidSet: true, forbidGet: true }),
				sessionStorage: makeStorage(tabOneSessionMap)
			}
		});
		assert.equal(
			consumeMembershipContactHandoff('metro-velo', {
				now: now + 3_000,
				consume: false,
				verifiedEmail: ''
			}),
			null
		);

		// Tab 3 (signed in as a different email): rejects both encrypted mh1.* token and mismatched tab storage
		Object.defineProperty(globalThis, 'window', {
			configurable: true,
			writable: true,
			value: {
				localStorage: makeStorage(sharedLocalMap, { forbidSet: true, forbidGet: true }),
				sessionStorage: makeStorage(tabThreeOtherUserSessionMap)
			}
		});
		assert.deepEqual(
			resolveMembershipViewerContactState({
				groupSlug: 'metro-velo',
				user: { id: 'user-other', email: 'other@example.com' },
				handoffToken: headerHandoffToken,
				now: now + 4_000,
				env: handoffEnv
			}),
			{
				currentUserEmail: 'other@example.com',
				currentUserProfile: {
					full_name: null,
					email: 'other@example.com',
					phone: null
				},
				handoffContact: null
			}
		);
		assert.equal(
			consumeMembershipContactHandoff('metro-velo', {
				now: now + 4_000,
				consume: true,
				verifiedEmail: 'other@example.com'
			}),
			null
		);

		// If a different user signs into Tab 1 itself, consume: true rejects AND purges Tab 1's sessionStorage
		const tabOneCopyMap = new Map(tabOneSessionMap);
		Object.defineProperty(globalThis, 'window', {
			configurable: true,
			writable: true,
			value: {
				localStorage: makeStorage(sharedLocalMap, { forbidSet: true, forbidGet: true }),
				sessionStorage: makeStorage(tabOneCopyMap)
			}
		});
		assert.equal(
			consumeMembershipContactHandoff('metro-velo', {
				now: now + 4_500,
				consume: true,
				verifiedEmail: 'other@example.com'
			}),
			null
		);
		assert.equal(tabOneCopyMap.size, 0);

		// Tab 4 (fresh cross-tab magic-link tab authenticated as jordan@example.com):
		// restores contact via encrypted server handoff without any shared browser storage!
		Object.defineProperty(globalThis, 'window', {
			configurable: true,
			writable: true,
			value: {
				localStorage: makeStorage(sharedLocalMap, { forbidSet: true, forbidGet: true }),
				sessionStorage: makeStorage(tabFourAuthedSessionMap)
			}
		});
		assert.equal(
			consumeMembershipContactHandoff('metro-velo', {
				now: now + 5_000,
				consume: true,
				verifiedEmail: 'jordan@example.com'
			}),
			null
		);
		const serverRestoredInTabFour = resolveMembershipViewerContactState({
			groupSlug: 'metro-velo',
			user: { id: 'user-jordan', email: 'Jordan@Example.com' },
			handoffToken: headerHandoffToken,
			now: now + 5_000,
			env: handoffEnv
		});
		assert.deepEqual(serverRestoredInTabFour, {
			currentUserEmail: 'jordan@example.com',
			currentUserProfile: {
				full_name: 'Jordan Header Login',
				email: 'jordan@example.com',
				phone: '555-404-2020'
			},
			handoffContact: {
				full_name: 'Jordan Header Login',
				email: 'jordan@example.com',
				phone: '555-404-2020'
			}
		});
		assert.deepEqual(
			resolveRestoredMembershipContact({
				stashedContact: serverRestoredInTabFour.handoffContact,
				globalProfile: {
					full_name: 'Jordan Global',
					email: 'jordan@example.com',
					phone: '555-000-0000'
				}
			}),
			{
				full_name: 'Jordan Header Login',
				email: 'jordan@example.com',
				phone: '555-404-2020'
			}
		);

		// Verify membership/+page.svelte never calls consumeMembershipContactHandoff for unauthenticated viewers
		const membershipPageSource = fs.readFileSync(
			path.resolve('src/routes/groups/[slug]/membership/+page.svelte'),
			'utf8'
		);
		assert.equal(
			membershipPageSource.includes('if (!slug || !currentUserId || !currentUserEmail) return;'),
			true
		);
		assert.equal(membershipPageSource.includes('{ consume: false }'), false);
	} finally {
		if (previousWindow === undefined) {
			delete (/** @type {any} */ (globalThis).window);
		} else {
			Object.defineProperty(globalThis, 'window', {
				configurable: true,
				writable: true,
				value: previousWindow
			});
		}
	}
});

test('deployed runtime key resolution reads dynamic production secrets when build-time static env omits them', () => {
	const envTsSource = fs.readFileSync(path.resolve('src/env.ts'), 'utf8');
	const staticBlocks = Array.from(
		envTsSource.matchAll(
			/variablesFor\(\s*\[([^\]]*)\]\s*,\s*\{[^}]*\bstatic:\s*true\b[^}]*\}\s*\)/g
		),
		(match) => match[1]
	).join('\n');
	assert.ok(staticBlocks.length > 0, 'Expected src/env.ts to contain static public variables');
	for (const runtimeSecretName of [
		'SOCIAL_TOKEN_ENCRYPTION_KEY',
		'OWNER_INVITE_SECRET',
		'SUPABASE_SERVICE_ROLE_KEY',
		'TURNSTILE_ENABLED',
		'TURNSTILE_SECRET_KEY'
	]) {
		assert.equal(
			envTsSource.includes(`'${runtimeSecretName}'`),
			true,
			`Expected src/env.ts to declare ${runtimeSecretName}`
		);
		assert.equal(
			staticBlocks.includes(`'${runtimeSecretName}'`),
			false,
			`Expected ${runtimeSecretName} to remain a dynamic runtime variable, not static build-time`
		);
	}

	const savedEnv = {
		SOCIAL_TOKEN_ENCRYPTION_KEY: process.env.SOCIAL_TOKEN_ENCRYPTION_KEY,
		OWNER_INVITE_SECRET: process.env.OWNER_INVITE_SECRET,
		SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY
	};

	try {
		delete process.env.SOCIAL_TOKEN_ENCRYPTION_KEY;
		delete process.env.OWNER_INVITE_SECRET;
		process.env.SUPABASE_SERVICE_ROLE_KEY = 'farin-runtime-service-role-for-unit-test';

		// Simulate build-only module snapshot with empty static bindings; runtime process.env supplies secrets
		const serviceFallbackEnv = buildMembershipHandoffEnvSource({});
		assert.deepEqual(serviceFallbackEnv, {
			SOCIAL_TOKEN_ENCRYPTION_KEY: '',
			OWNER_INVITE_SECRET: '',
			SUPABASE_SERVICE_ROLE_KEY: 'farin-runtime-service-role-for-unit-test'
		});

		const now = 1_710_000_000_000;
		const sealedWithRuntimeFallback = sanitizeAndSealMembershipReturnPath({
			returnPath: '/groups/metro-velo/membership?tier=tier-annual&interval=year',
			requestOrigin: 'https://3fp.org',
			authEmail: 'rider@example.com',
			contact: {
				full_name: 'Runtime Key Rider',
				email: 'rider@example.com',
				phone: '555-303-9090'
			},
			now,
			env: serviceFallbackEnv
		});
		const token = new URL(sealedWithRuntimeFallback, 'https://3fp.org').searchParams.get(
			MEMBERSHIP_HANDOFF_QUERY_PARAM
		);
		assert.ok(token && token.startsWith('mh1.'));

		const restored = resolveMembershipViewerContactState({
			groupSlug: 'metro-velo',
			user: { id: 'user-runtime', email: 'rider@example.com' },
			handoffToken: token,
			now: now + 5_000,
			env: buildMembershipHandoffEnvSource({})
		});
		assert.deepEqual(restored.handoffContact, {
			full_name: 'Runtime Key Rider',
			email: 'rider@example.com',
			phone: '555-303-9090'
		});

		// Dynamic $app/env/private takes precedence when SOCIAL_TOKEN_ENCRYPTION_KEY is populated in production.env,
		// while retaining SUPABASE_SERVICE_ROLE_KEY in the purpose-derived key ring so in-flight tokens sealed with
		// the shared service-role fallback still open across runtimes/rotations.
		const dynamicPrivateEnv = buildMembershipHandoffEnvSource({
			SOCIAL_TOKEN_ENCRYPTION_KEY: 'farin-runtime-social-key-for-unit-test'
		});
		assert.equal(
			dynamicPrivateEnv.SOCIAL_TOKEN_ENCRYPTION_KEY,
			'farin-runtime-social-key-for-unit-test'
		);
		assert.deepEqual(
			openMembershipContactHandoff(token, {
				groupSlug: 'metro-velo',
				verifiedEmail: 'rider@example.com',
				now: now + 5_000,
				env: dynamicPrivateEnv
			}),
			{
				full_name: 'Runtime Key Rider',
				email: 'rider@example.com',
				phone: '555-303-9090'
			}
		);

		// Disjoint secret ring (neither primary nor fallback matches) fails closed.
		assert.equal(
			openMembershipContactHandoff(token, {
				groupSlug: 'metro-velo',
				verifiedEmail: 'rider@example.com',
				now: now + 5_000,
				env: {
					SOCIAL_TOKEN_ENCRYPTION_KEY: 'unrelated-social-key-for-unit-test',
					OWNER_INVITE_SECRET: '',
					SUPABASE_SERVICE_ROLE_KEY: 'unrelated-service-role-for-unit-test'
				}
			}),
			null
		);

		// Secrets containing backslashes preserve exact raw bytes (matching social/crypto.js & groupOwnerInvites.js)
		// and produce deterministic non-secret mh1-fp fingerprints matching ops/farin/README.md.
		const backslashSecret = 'farin-shared-secret\\with-backslash-v1';
		const ringConfig = inspectMembershipHandoffKeyConfig({
			env: {
				SOCIAL_TOKEN_ENCRYPTION_KEY: `  ${backslashSecret}  `,
				OWNER_INVITE_SECRET: 'farin-owner-invite-secret-v1',
				SUPABASE_SERVICE_ROLE_KEY: 'farin-service-role-secret-v1'
			}
		});
		const expectedPrimaryKey = Buffer.from(
			hkdfSync(
				'sha256',
				Buffer.from(backslashSecret, 'utf8'),
				Buffer.alloc(0),
				HANDOFF_DOMAIN_CONTEXT,
				32
			)
		);
		const strippedBackslashKey = Buffer.from(
			hkdfSync(
				'sha256',
				Buffer.from(backslashSecret.replaceAll('\\', ''), 'utf8'),
				Buffer.alloc(0),
				HANDOFF_DOMAIN_CONTEXT,
				32
			)
		);
		assert.notDeepEqual(expectedPrimaryKey, strippedBackslashKey);
		const keysInRing = resolveMembershipHandoffEncryptionKeys({
			env: {
				SOCIAL_TOKEN_ENCRYPTION_KEY: backslashSecret,
				OWNER_INVITE_SECRET: 'farin-owner-invite-secret-v1',
				SUPABASE_SERVICE_ROLE_KEY: 'farin-service-role-secret-v1'
			}
		});
		assert.equal(keysInRing.length, 3);
		assert.deepEqual(keysInRing[0], expectedPrimaryKey);
		assert.equal(ringConfig.configured, true);
		assert.equal(ringConfig.domain_context, HANDOFF_DOMAIN_CONTEXT);
		assert.equal(ringConfig.primary_source, 'SOCIAL_TOKEN_ENCRYPTION_KEY');
		assert.equal(
			ringConfig.primary_fingerprint,
			computeMembershipHandoffKeyFingerprint(expectedPrimaryKey)
		);
		assert.match(ringConfig.primary_fingerprint || '', /^mh1-fp:[0-9a-f]{16}$/);
		assert.deepEqual(ringConfig.accepted_sources, [
			'SOCIAL_TOKEN_ENCRYPTION_KEY',
			'OWNER_INVITE_SECRET',
			'SUPABASE_SERVICE_ROLE_KEY'
		]);
		assert.equal(JSON.stringify(ringConfig).includes(backslashSecret), false);
	} finally {
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	}
});

test('membership handoff, login, confirm, and program routes enforce private, no-store and no-referrer headers', async () => {
	const defaultOkResponse = respond({ ok: true, data: { enabled: true } });
	assert.equal(defaultOkResponse.status, 200);
	assert.equal(defaultOkResponse.headers.get('cache-control'), 'private, no-store');

	const defaultErrResponse = respond({ ok: false, status: 403, error: 'Forbidden' });
	assert.equal(defaultErrResponse.status, 403);
	assert.equal(defaultErrResponse.headers.get('cache-control'), 'private, no-store');

	const okResponse = respond({ ok: true, data: { enabled: true } }, 200, {
		'x-test-header': '1'
	});
	assert.equal(okResponse.status, 200);
	assert.equal(okResponse.headers.get('cache-control'), 'private, no-store');
	assert.equal(okResponse.headers.get('x-test-header'), '1');

	registerHooks({
		resolve(specifier, context, nextResolve) {
			if (specifier === '$app/env') {
				return {
					shortCircuit: true,
					url: 'data:text/javascript,export const dev = false; export const browser = false;'
				};
			}
			if (specifier === '$app/env/private' || specifier === '$app/env/public') {
				return {
					shortCircuit: true,
					url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = ""; export const PUBLIC_TURNSTILE_SITE_KEY = ""; export const TURNSTILE_ENABLED = "false"; export const TURNSTILE_SECRET_KEY = ""; export const SOCIAL_TOKEN_ENCRYPTION_KEY = "farin-runtime-social-key-for-unit-test"; export const OWNER_INVITE_SECRET = ""; export const SUPABASE_SERVICE_ROLE_KEY = "farin-runtime-service-role-for-unit-test";'
				};
			}
			if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
				const relBase = specifier.slice(5);
				const matchedPath = [`${relBase}.js`, `${relBase}.ts`]
					.map((candidate) => path.resolve('src/lib', candidate))
					.find((candidate) => fs.existsSync(candidate));
				if (matchedPath) {
					return nextResolve(pathToFileURL(matchedPath).href, context);
				}
			}
			return nextResolve(specifier, context);
		}
	});

	const { handle } = await import('../../hooks.server.js');
	const { load: loadMembershipPage } =
		await import('../../routes/groups/[slug]/membership/+page.server.js');
	const { POST: postAuthLogin } = await import('../../routes/api/v1/auth/login/+server.js');

	// 1. /groups/[slug]/membership load sets private, no-store unconditionally and no-referrer on handoff URLs
	/** @type {Record<string, string>} */
	const anonPageHeaders = {};
	await loadMembershipPage(
		/** @type {any} */ ({
			params: { slug: 'canyon-velo' },
			url: new URL('https://3fp.org/groups/canyon-velo/membership'),
			cookies: { get: () => undefined },
			setHeaders: (next) => Object.assign(anonPageHeaders, next),
			fetch: async (input) => {
				const target = String(input);
				if (target.startsWith('/api/v1/groups?')) {
					return new Response(
						JSON.stringify({ data: { id: 'group-1', slug: 'canyon-velo', name: 'Canyon Velo' } }),
						{ status: 200 }
					);
				}
				return new Response(JSON.stringify({ data: { program: { enabled: true }, tiers: [] } }), {
					status: 200
				});
			}
		})
	);
	assert.equal(anonPageHeaders['cache-control'], 'private, no-store');
	assert.equal(anonPageHeaders['referrer-policy'], undefined);

	/** @type {Record<string, string>} */
	const handoffPageHeaders = {};
	await assert.rejects(
		() =>
			loadMembershipPage(
				/** @type {any} */ ({
					params: { slug: 'missing-club' },
					url: new URL(
						'https://3fp.org/groups/missing-club/membership?membership_handoff=mh1.test.token.value'
					),
					cookies: { get: () => undefined },
					setHeaders: (next) => Object.assign(handoffPageHeaders, next),
					fetch: async () => new Response(JSON.stringify({ data: null }), { status: 404 })
				})
			),
		(/** @type {any} */ err) => err?.status === 404
	);
	assert.equal(handoffPageHeaders['cache-control'], 'private, no-store');
	assert.equal(handoffPageHeaders['referrer-policy'], 'no-referrer');

	// 2. /api/v1/auth/login sets private, no-store even on early validation errors
	const loginBadReq = await postAuthLogin({
		request: new Request('https://3fp.org/api/v1/auth/login', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ email: 'not-an-email' })
		}),
		cookies: { get: () => undefined },
		getClientAddress: () => '127.0.0.1',
		url: new URL('https://3fp.org/api/v1/auth/login')
	});
	assert.equal(loginBadReq.status, 400);
	assert.equal(loginBadReq.headers.get('cache-control'), 'private, no-store');

	// 3. hooks.server.js handle enforces private, no-store and route-specific referrer-policy
	/**
	 * @param {string} urlString
	 * @param {string} routeId
	 */
	async function runHandleForRoute(urlString, routeId) {
		const url = new URL(urlString);
		return handle(
			/** @type {any} */ ({
				event: {
					url,
					request: new Request(urlString, { headers: { host: url.host } }),
					route: { id: routeId },
					locals: {}
				},
				resolve: async () => new Response('ok', { status: 200 })
			})
		);
	}

	const confirmRes = await runHandleForRoute(
		'https://3fp.org/auth/confirm?token_hash=test&type=magiclink',
		'/auth/confirm'
	);
	assert.equal(confirmRes.headers.get('cache-control'), 'private, no-store');
	assert.equal(confirmRes.headers.get('referrer-policy'), 'no-referrer');

	const handoffRes = await runHandleForRoute(
		'https://3fp.org/groups/metro-velo/membership?tier=tier-1&membership_handoff=mh1.a.b.c',
		'/groups/[slug]/membership'
	);
	assert.equal(handoffRes.headers.get('cache-control'), 'private, no-store');
	assert.equal(handoffRes.headers.get('referrer-policy'), 'no-referrer');

	const plainMembershipRes = await runHandleForRoute(
		'https://3fp.org/groups/metro-velo/membership',
		'/groups/[slug]/membership'
	);
	assert.equal(plainMembershipRes.headers.get('cache-control'), 'private, no-store');
	assert.equal(
		plainMembershipRes.headers.get('referrer-policy'),
		'strict-origin-when-cross-origin'
	);

	const programApiRes = await runHandleForRoute(
		'https://3fp.org/api/groups/metro-velo/membership/program',
		'/api/groups/[slug]/membership/program'
	);
	assert.equal(programApiRes.headers.get('cache-control'), 'private, no-store');

	const loginApiRes = await runHandleForRoute(
		'https://3fp.org/api/v1/auth/login',
		'/api/v1/auth/login'
	);
	assert.equal(loginApiRes.headers.get('cache-control'), 'private, no-store');

	const unmatchedHandoffRes = await handle(
		/** @type {any} */ ({
			event: {
				url: new URL('https://3fp.org/unknown-path?membership_handoff=mh1.a.b.c'),
				request: new Request('https://3fp.org/unknown-path?membership_handoff=mh1.a.b.c', {
					headers: { host: '3fp.org' }
				}),
				route: { id: null },
				locals: {}
			},
			resolve: async () => new Response('not found', { status: 404 })
		})
	);
	assert.equal(unmatchedHandoffRes.headers.get('cache-control'), 'private, no-store');
	assert.equal(unmatchedHandoffRes.headers.get('referrer-policy'), 'no-referrer');

	const pathMicrositeJoinRes = await runHandleForRoute(
		'https://3fp.org/canyonvelo/join',
		'/[siteSlug]/join'
	);
	assert.equal(pathMicrositeJoinRes.headers.get('cache-control'), 'private, no-store');

	const hostMicrositeJoinRes = await runHandleForRoute(
		'https://canyonvelo.3fp.org/join',
		'/[siteSlug]/join'
	);
	assert.equal(hostMicrositeJoinRes.headers.get('cache-control'), 'private, no-store');
});

test('free public tier auto_join helpers, return-path sealing, and hashed same-browser auto-join handoff avoid plaintext PII in localStorage', () => {
	const publicProgram = { enabled: true, access_mode: 'public', contribution_mode: 'donation' };
	const privateProgram = {
		enabled: true,
		access_mode: 'private_request',
		contribution_mode: 'donation'
	};
	const paidProgram = { enabled: true, access_mode: 'public', contribution_mode: 'paid' };

	assert.equal(
		canAutoJoinFreeMembershipTier(publicProgram, {
			id: 'tier-free',
			is_active: true,
			amount_cents: 0
		}),
		true
	);
	assert.equal(
		canAutoJoinFreeMembershipTier(publicProgram, {
			id: 'tier-free-split',
			is_active: true,
			monthly_amount_cents: 0,
			annual_amount_cents: 0
		}),
		true
	);
	assert.equal(
		canAutoJoinFreeMembershipTier(publicProgram, {
			id: 'tier-one-time-free',
			is_active: true,
			billing_type: 'one_time',
			amount_cents: null,
			monthly_amount_cents: null,
			annual_amount_cents: null
		}),
		true
	);
	assert.equal(
		canAutoJoinFreeMembershipTier(privateProgram, {
			id: 'tier-private-free',
			is_active: true,
			amount_cents: 0
		}),
		false
	);
	assert.equal(
		canAutoJoinFreeMembershipTier(paidProgram, {
			id: 'tier-paid-program-free',
			is_active: true,
			amount_cents: 0
		}),
		false
	);
	assert.equal(
		canAutoJoinFreeMembershipTier(publicProgram, {
			id: 'tier-paid',
			is_active: true,
			amount_cents: 2500,
			annual_amount_cents: 2500
		}),
		false
	);
	assert.equal(
		canAutoJoinFreeMembershipTier(publicProgram, {
			id: 'tier-inactive',
			is_active: false,
			amount_cents: 0
		}),
		false
	);

	assert.equal(
		isFreeOrOneTimeMembershipTier({ billing_type: 'one_time', amount_cents: null }),
		true
	);
	assert.equal(isFreeOrOneTimeMembershipTier({ billing_type: 'recurring', amount_cents: 0 }), true);
	assert.equal(
		isFreeOrOneTimeMembershipTier({
			billing_type: 'recurring',
			amount_cents: 2500,
			monthly_amount_cents: 2500
		}),
		false
	);

	const autoJoinReturnPath = buildMembershipReturnPath({
		slug: 'tempe-bicycle-action-group',
		tierId: 'tier-free',
		billingInterval: 'month',
		autoJoin: true
	});
	assert.equal(
		autoJoinReturnPath,
		'/groups/tempe-bicycle-action-group/membership?tier=tier-free&interval=month&auto_join=1'
	);
	assert.equal(hasMembershipAutoJoinParam(autoJoinReturnPath), true);
	assert.equal(extractMembershipSlugFromPath(autoJoinReturnPath), 'tempe-bicycle-action-group');
	assert.equal(
		extractMembershipSlugFromPath(autoJoinReturnPath),
		extractMembershipReturnGroupSlug(autoJoinReturnPath)
	);
	assert.deepEqual(
		parseMembershipHandoffParams(new URL(`https://3fp.org${autoJoinReturnPath}`).searchParams),
		{
			tier: 'tier-free',
			interval: 'month',
			amount: '',
			auto_join: true
		}
	);

	const sealedAutoJoinPath = sanitizeAndSealMembershipReturnPath({
		returnPath: autoJoinReturnPath,
		requestOrigin: 'https://3fp.org',
		authEmail: 'jordan@example.org',
		contact: {
			full_name: 'Jordan Rider',
			email: 'jordan@example.org',
			phone: '480-555-0199'
		},
		env: {
			SOCIAL_TOKEN_ENCRYPTION_KEY: 'unit-test-social-key'
		}
	});
	assert.equal(hasMembershipAutoJoinParam(sealedAutoJoinPath), true);
	assert.equal(
		stripMembershipHandoffTokenFromPath(sealedAutoJoinPath),
		'/groups/tempe-bicycle-action-group/membership?tier=tier-free&interval=month&auto_join=1'
	);

	const createMemoryStorage = () => {
		const map = new Map();
		return {
			get length() {
				return map.size;
			},
			key: (/** @type {number} */ idx) => Array.from(map.keys())[idx] ?? null,
			getItem: (/** @type {string} */ k) => (map.has(k) ? map.get(k) : null),
			setItem: (/** @type {string} */ k, /** @type {string} */ v) => map.set(k, String(v)),
			removeItem: (/** @type {string} */ k) => map.delete(k)
		};
	};

	const previousWindow = globalThis.window;
	try {
		const sessionStorage = createMemoryStorage();
		const localStorage = createMemoryStorage();
		Object.defineProperty(globalThis, 'window', {
			configurable: true,
			writable: true,
			value: { sessionStorage, localStorage }
		});

		const now = 1_710_000_000_000;
		assert.equal(
			stashMembershipAutoJoinHandoff(
				'tempe-bicycle-action-group',
				{ tierId: 'tier-free', email: 'Jordan@Example.org' },
				{ now }
			),
			true
		);

		const rawAutoJoinRecord = localStorage.getItem(
			'3fp:membership_handoff_auto_join:tempe-bicycle-action-group'
		);
		assert.ok(rawAutoJoinRecord);
		assert.equal(rawAutoJoinRecord.toLowerCase().includes('jordan'), false);
		assert.equal(rawAutoJoinRecord.toLowerCase().includes('example.org'), false);
		const parsedRecord = JSON.parse(rawAutoJoinRecord);
		assert.match(parsedRecord.email_digest, /^sha256:[0-9a-f]{64}$/);

		// Mismatched email without clearOnMismatch leaves record intact; clearOnMismatch purges it
		assert.equal(
			consumeMembershipAutoJoinHandoff('tempe-bicycle-action-group', {
				now: now + 1_000,
				expectedEmail: 'other@example.org',
				consume: false
			}),
			null
		);
		assert.deepEqual(
			consumeMembershipAutoJoinHandoff('tempe-bicycle-action-group', {
				now: now + 2_000,
				expectedEmail: 'JORDAN@example.org'
			}),
			{
				tier_id: 'tier-free',
				email: 'jordan@example.org'
			}
		);
		assert.equal(localStorage.length, 0);
		assert.equal(sessionStorage.length, 0);

		stashMembershipAutoJoinHandoff(
			'tempe-bicycle-action-group',
			{ tierId: 'tier-free', email: 'jordan@example.org' },
			{ now }
		);
		assert.equal(
			consumeMembershipAutoJoinHandoff('tempe-bicycle-action-group', {
				now: now + 1_000,
				expectedEmail: 'intruder@example.org',
				clearOnMismatch: true
			}),
			null
		);
		assert.equal(localStorage.length, 0);
		assert.equal(sessionStorage.length, 0);
	} finally {
		if (previousWindow === undefined) {
			delete (/** @type {any} */ (globalThis).window);
		} else {
			Object.defineProperty(globalThis, 'window', {
				configurable: true,
				writable: true,
				value: previousWindow
			});
		}
	}
});

test('submitMembershipMagicLinkHandoff seals cross-tab server handoff, disposes failed requests, and never writes contact PII to localStorage', async () => {
	const createMemoryStorage = () => {
		const map = new Map();
		return {
			dumpValues: () => Array.from(map.values()).join('\n'),
			get length() {
				return map.size;
			},
			clear: () => {
				map.clear();
			},
			key: (/** @type {number} */ idx) => Array.from(map.keys())[idx] ?? null,
			getItem: (/** @type {string} */ k) => (map.has(k) ? map.get(k) : null),
			setItem: (/** @type {string} */ k, /** @type {string} */ v) => {
				map.set(k, String(v));
			},
			removeItem: (/** @type {string} */ k) => {
				map.delete(k);
			}
		};
	};

	const previousWindow = globalThis.window;
	try {
		const tabASession = createMemoryStorage();
		const sharedBrowserLocal = createMemoryStorage();
		Object.defineProperty(globalThis, 'window', {
			configurable: true,
			writable: true,
			value: { sessionStorage: tabASession, localStorage: sharedBrowserLocal }
		});

		const now = 1_710_000_000_000;
		const slug = 'tempe-bicycle-action-group';

		// Seed stale state and confirm HTTP 400 failure disposes everything cleanly
		stashMembershipContactHandoff(
			slug,
			{ full_name: 'Stale Name', email: 'stale@example.org', phone: '555-0100' },
			{ now }
		);
		stashMembershipAutoJoinHandoff(
			slug,
			{ tierId: 'tier-stale', email: 'stale@example.org' },
			{ now }
		);

		const failedResult = await submitMembershipMagicLinkHandoff({
			slug,
			contact: { full_name: 'Jordan Rider', email: 'jordan@example.org', phone: '480-555-0199' },
			tierId: 'tier-free',
			billingInterval: 'month',
			autoJoin: true,
			now,
			fetchImpl: async () =>
				new Response(JSON.stringify({ error: 'Invalid Turnstile challenge.' }), {
					status: 400,
					headers: { 'Content-Type': 'application/json' }
				})
		});
		assert.equal(failedResult.ok, false);
		assert.equal(failedResult.error, 'Invalid Turnstile challenge.');
		assert.equal(tabASession.length, 0);
		assert.equal(sharedBrowserLocal.length, 0);

		// Seed stale state and confirm network failure also disposes everything cleanly
		stashMembershipAutoJoinHandoff(
			slug,
			{ tierId: 'tier-stale', email: 'stale@example.org' },
			{ now }
		);
		const networkErrorResult = await submitMembershipMagicLinkHandoff({
			slug,
			contact: { full_name: 'Jordan Rider', email: 'jordan@example.org', phone: '480-555-0199' },
			tierId: 'tier-free',
			billingInterval: 'month',
			autoJoin: true,
			now,
			fetchImpl: async () => {
				throw new Error('Network unreachable');
			}
		});
		assert.equal(networkErrorResult.ok, false);
		assert.equal(tabASession.length, 0);
		assert.equal(sharedBrowserLocal.length, 0);

		// Successful submission sends membershipContact to /api/v1/auth/login so server seals mh1.*
		/** @type {any} */
		let capturedRequestBody = null;
		const okResult = await submitMembershipMagicLinkHandoff({
			slug,
			contact: {
				full_name: 'Jordan Rider',
				email: '  Jordan@Example.org ',
				phone: '480-555-0199'
			},
			tierId: 'tier-free',
			billingInterval: 'month',
			autoJoin: true,
			now,
			fetchImpl: async (_url, init) => {
				capturedRequestBody = JSON.parse(String(init?.body || '{}'));
				return new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' }
				});
			}
		});
		assert.equal(okResult.ok, true);
		assert.deepEqual(capturedRequestBody, {
			email: 'jordan@example.org',
			createProfile: true,
			returnTo:
				'/groups/tempe-bicycle-action-group/membership?tier=tier-free&interval=month&auto_join=1',
			membershipContact: {
				full_name: 'Jordan Rider',
				email: 'jordan@example.org',
				phone: '480-555-0199'
			},
			honeypot: '',
			turnstileToken: ''
		});

		// Verify origin-wide localStorage contains ZERO plaintext PII
		const localDump = sharedBrowserLocal.dumpValues();
		assert.equal(localDump.includes('Jordan'), false);
		assert.equal(localDump.includes('jordan@example.org'), false);
		assert.equal(localDump.includes('480-555-0199'), false);

		// Server seals mh1.* token into magic-link return_to
		const testEnv = { SOCIAL_TOKEN_ENCRYPTION_KEY: 'unit-test-social-key' };
		const sealedReturnTo = sanitizeAndSealMembershipReturnPath({
			returnPath: capturedRequestBody.returnTo,
			requestOrigin: 'https://3fp.org',
			authEmail: capturedRequestBody.email,
			contact: capturedRequestBody.membershipContact,
			now,
			env: testEnv
		});
		const sealedUrl = new URL(sealedReturnTo, 'https://3fp.org');
		const mh1Token = sealedUrl.searchParams.get(MEMBERSHIP_HANDOFF_QUERY_PARAM);
		assert.ok(mh1Token && mh1Token.startsWith('mh1.'));

		// Tab B in SAME browser (fresh sessionStorage, shared localStorage):
		// server mh1.* restores contact AND localStorage email_digest authorizes auto_join
		const tabBSession = createMemoryStorage();
		window.sessionStorage = tabBSession;
		const tabBServerContact = resolveMembershipViewerContactState({
			groupSlug: slug,
			user: { id: 'user-jordan', email: 'jordan@example.org' },
			handoffToken: mh1Token,
			now: now + 5_000,
			env: testEnv
		});
		assert.deepEqual(tabBServerContact.handoffContact, {
			full_name: 'Jordan Rider',
			email: 'jordan@example.org',
			phone: '480-555-0199'
		});
		assert.deepEqual(
			consumeMembershipAutoJoinHandoff(slug, {
				now: now + 5_000,
				expectedEmail: 'jordan@example.org',
				clearOnMismatch: true
			}),
			{
				tier_id: 'tier-free',
				email: 'jordan@example.org'
			}
		);

		// Separate browser/device (fresh sessionStorage AND fresh localStorage):
		// server mh1.* still restores contact for verified email, while forged/cross-device auto_join stays blocked
		window.sessionStorage = createMemoryStorage();
		window.localStorage = createMemoryStorage();
		assert.equal(
			consumeMembershipAutoJoinHandoff(slug, {
				now: now + 5_000,
				expectedEmail: 'jordan@example.org',
				clearOnMismatch: true
			}),
			null
		);

		// Explicit clearMembershipHandoff purges remaining Tab A sessionStorage too
		window.sessionStorage = tabASession;
		window.localStorage = sharedBrowserLocal;
		clearMembershipHandoff(slug);
		assert.equal(tabASession.length, 0);
		assert.equal(sharedBrowserLocal.length, 0);
	} finally {
		if (previousWindow === undefined) {
			delete (/** @type {any} */ (globalThis).window);
		} else {
			Object.defineProperty(globalThis, 'window', {
				configurable: true,
				writable: true,
				value: previousWindow
			});
		}
	}
});

test('membership policy markdown sanitizes HTML and coordinated membership, microsite join, and root login sources preserve invariants', () => {
	const renderedPolicy = renderMarkdown(
		'### Club Code\n\n- Wear a helmet\n- Respect the [trail rules](https://3fp.org/rules)\n\n<script>alert(1)</script>'
	);
	assert.equal(renderedPolicy.includes('<h3>Club Code</h3>'), true);
	assert.equal(renderedPolicy.includes('<li>Wear a helmet</li>'), true);
	assert.equal(renderedPolicy.includes('href="https://3fp.org/rules"'), true);
	assert.equal(renderedPolicy.includes('<script>'), false);
	assert.equal(renderMarkdown(''), '');

	const publicMembershipPage = fs.readFileSync(
		path.resolve('src/routes/groups/[slug]/membership/+page.svelte'),
		'utf8'
	);
	assert.equal(publicMembershipPage.includes('preset-tonal-'), false);
	assert.equal(publicMembershipPage.includes('Apply for Membership'), false);
	assert.equal(publicMembershipPage.includes('Email Magic Link to Apply'), false);
	assert.equal(
		publicMembershipPage.includes('if (!slug || !currentUserId || !currentUserEmail) return;'),
		true
	);
	assert.equal(publicMembershipPage.includes('{ consume: false }'), false);
	assert.equal(publicMembershipPage.includes('{@html policyHtml}'), true);
	assert.equal(publicMembershipPage.includes('consumeMembershipAutoJoinHandoff'), true);
	assert.equal(publicMembershipPage.includes('submitMembershipMagicLinkHandoff'), true);
	assert.equal(publicMembershipPage.includes('clearMembershipHandoff'), true);
	assert.equal(publicMembershipPage.includes('data-testid="membership-handoff-panel"'), true);
	assert.equal(publicMembershipPage.includes('No tiers have been published yet'), true);
	assert.ok(
		publicMembershipPage.indexOf('{#if currentMembership}') <
			publicMembershipPage.indexOf('{:else if !hasJoinableProgram}'),
		'existing members must render active membership and cancellation before unclaimed/tierless handoff'
	);

	const groupProfilePage = fs.readFileSync(
		path.resolve('src/routes/groups/[slug]/+page.svelte'),
		'utf8'
	);
	assert.equal(
		groupProfilePage.includes(
			'data?.is_claimed === true && membershipProgram?.enabled === true && membershipTiers.length > 0'
		),
		true
	);
	assert.equal(
		groupProfilePage.includes('(membershipEnabled || hasCurrentMembership) && data.group?.slug'),
		true
	);

	const claimApiRoute = fs.readFileSync(
		path.resolve('src/routes/api/groups/[slug]/claim/+server.js'),
		'utf8'
	);
	assert.equal(claimApiRoute.includes('invalidateGroupSnapshotCache'), true);
	assert.equal(claimApiRoute.includes('invalidateMicrositePageCache(group.id)'), true);

	const micrositeJoinPage = fs.readFileSync(
		path.resolve('src/routes/[siteSlug]/join/+page.svelte'),
		'utf8'
	);
	assert.equal(micrositeJoinPage.includes('let selectedTierId = $state(\n\t\tuntrack('), true);
	assert.equal(micrositeJoinPage.includes('{@html policyHtml}'), true);
	assert.equal(micrositeJoinPage.includes('{#if capabilities.groupProfileHref}'), true);
	assert.equal(micrositeJoinPage.includes('isPrivateMembership'), true);
	assert.equal(
		micrositeJoinPage.includes(
			"{capabilities.hasMembership ? 'Direct channels' : 'Verified club links'}"
		),
		true
	);

	const rootLayout = fs.readFileSync(path.resolve('src/routes/+layout.svelte'), 'utf8');
	assert.equal(rootLayout.includes('resolveRegisteredLoginMembershipContact'), true);
	assert.equal(rootLayout.includes('stashMembershipAutoJoinHandoff'), true);
	assert.equal(rootLayout.includes('clearMembershipHandoff'), true);
});

test('insertWithScopedContactFallback strips billing_interval and custom_amount_cents on PGRST204 and 42703 while preserving contact columns when supported', async () => {
	/** @type {Array<{ code: string; payload: Record<string, any> }>} */
	const attempts = [];
	let errorCode = 'PGRST204';
	let alsoFailContactColumns = false;

	const client = {
		from(tableName) {
			assert.equal(tableName, 'group_membership_applications');
			return {
				insert(payload) {
					attempts.push({ code: errorCode, payload: { ...payload } });
					return {
						select() {
							return {
								async single() {
									if ('billing_interval' in payload || 'custom_amount_cents' in payload) {
										return {
											data: null,
											error: {
												code: errorCode,
												message:
													errorCode === '42703'
														? 'column "custom_amount_cents" of relation "group_membership_applications" does not exist'
														: "Could not find the 'billing_interval' column of 'group_membership_applications' in the schema cache"
											}
										};
									}
									if (alsoFailContactColumns && 'contact_email' in payload) {
										return {
											data: null,
											error: {
												code: '42703',
												message:
													'column "contact_email" of relation "group_membership_applications" does not exist'
											}
										};
									}
									return { data: { id: 'app-fallback-1', ...payload }, error: null };
								}
							};
						}
					};
				}
			};
		}
	};

	const baseApplicationPayload = {
		group_id: 'group-1',
		user_id: 'user-1',
		status: 'submitted',
		selected_tier_id: 'tier-custom',
		billing_interval: 'year',
		custom_amount_cents: 6500,
		contact_full_name: 'Jordan Rider',
		contact_email: 'jordan@example.org',
		contact_phone: '555-0199'
	};

	const pgrstRes = await insertWithScopedContactFallback(
		client,
		'group_membership_applications',
		baseApplicationPayload
	);
	assert.equal(pgrstRes.error, null);
	assert.equal(attempts.length, 2);
	assert.equal(attempts[0].payload.billing_interval, 'year');
	assert.equal(attempts[0].payload.custom_amount_cents, 6500);
	assert.equal('billing_interval' in attempts[1].payload, false);
	assert.equal('custom_amount_cents' in attempts[1].payload, false);
	assert.equal(attempts[1].payload.contact_email, 'jordan@example.org');

	attempts.length = 0;
	errorCode = '42703';
	const pgRes = await insertWithScopedContactFallback(
		client,
		'group_membership_applications',
		baseApplicationPayload
	);
	assert.equal(pgRes.error, null);
	assert.equal(attempts.length, 2);
	assert.equal('billing_interval' in attempts[1].payload, false);
	assert.equal('custom_amount_cents' in attempts[1].payload, false);
	assert.equal(attempts[1].payload.contact_full_name, 'Jordan Rider');

	attempts.length = 0;
	errorCode = 'PGRST204';
	alsoFailContactColumns = true;
	const doubleFallbackRes = await insertWithScopedContactFallback(
		client,
		'group_membership_applications',
		baseApplicationPayload
	);
	assert.equal(doubleFallbackRes.error, null);
	assert.equal(attempts.length, 3);
	assert.deepEqual(attempts[2].payload, {
		group_id: 'group-1',
		user_id: 'user-1',
		status: 'submitted',
		selected_tier_id: 'tier-custom'
	});
});

test('membership page, Stripe payment card, and group profile sources enforce locked approved checkout, pending status card, active billing guard, and zero-tier gating', () => {
	const publicMembershipPage = fs.readFileSync(
		path.resolve('src/routes/groups/[slug]/membership/+page.svelte'),
		'utf8'
	);
	assert.match(publicMembershipPage, /isApplicationTierLocked/);
	assert.match(publicMembershipPage, /isApplicationIntervalLocked/);
	assert.match(publicMembershipPage, /isApplicationCustomAmountLocked/);
	assert.match(publicMembershipPage, /hasPendingPrivateApplication/);
	assert.match(publicMembershipPage, /data-testid="membership-application-pending-card"/);
	assert.match(publicMembershipPage, /selectedTier\.billing_type === 'one_time'/);

	const stripeCardSource = fs.readFileSync(
		path.resolve('src/lib/components/groups/GroupStripePaymentCard.svelte'),
		'utf8'
	);
	assert.match(stripeCardSource, /if \(connected && chargesEnabled && hasActiveBilling\)/);
	assert.match(stripeCardSource, /Stripe account change blocked/);
	assert.match(stripeCardSource, /stripeReason === 'active_membership_billing'/);

	const groupProfileSource = fs.readFileSync(
		path.resolve('src/routes/groups/[slug]/+page.svelte'),
		'utf8'
	);
	assert.match(
		groupProfileSource,
		/data\?\.is_claimed === true && membershipProgram\?\.enabled === true && membershipTiers\.length > 0/
	);
	assert.match(
		groupProfileSource,
		/\(membershipEnabled \|\| hasCurrentMembership\) && data\.group\?\.slug/
	);
});
