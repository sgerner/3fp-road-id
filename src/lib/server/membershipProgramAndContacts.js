const PROGRAM_ACCESS_MODES = new Set(['public', 'private_request']);
const PROGRAM_CONTRIBUTION_MODES = new Set(['paid', 'donation']);
const ALLOWED_FORM_FIELD_TYPES = new Set([
	'text',
	'textarea',
	'email',
	'phone',
	'number',
	'select',
	'multiselect',
	'checkbox',
	'date'
]);
const MAX_AMOUNT_CENTS = 2_147_483_647;

/**
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string}
 */
function cleanText(value, maxLength = 0) {
	if (value === null || value === undefined) return '';
	const trimmed = String(value).trim();
	if (!maxLength) return trimmed;
	return trimmed.slice(0, maxLength);
}

/**
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string | null}
 */
function cleanNullableText(value, maxLength = 0) {
	const cleaned = cleanText(value, maxLength);
	return cleaned || null;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function sanitizeEmail(value) {
	const cleaned = cleanText(value, 320).toLowerCase();
	if (!cleaned) return '';
	return /^\S+@\S+\.\S+$/.test(cleaned) ? cleaned : '';
}

/**
 * @param {unknown} value
 * @param {boolean} [fallback]
 * @returns {boolean}
 */
function normalizeBoolean(value, fallback = false) {
	if (typeof value === 'boolean') return value;
	if (value === 'true' || value === '1' || value === 1) return true;
	if (value === 'false' || value === '0' || value === 0) return false;
	return fallback;
}

/**
 * @param {unknown} value
 * @param {number | null} [fallback]
 * @returns {number | null}
 */
function normalizeInteger(value, fallback = null) {
	if (value === null || value === undefined || value === '') return fallback;
	const parsed = Number.parseInt(String(value), 10);
	return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function normalizeNullableAmountCents(value) {
	if (value === null || value === undefined || value === '') return null;
	const parsed = Number.parseInt(String(value), 10);
	if (!Number.isFinite(parsed) || parsed < 0) return null;
	return parsed;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function normalizeCurrency(value) {
	const cleaned = cleanText(value || 'usd', 10).toLowerCase();
	return cleaned || 'usd';
}

/**
 * @param {unknown} value
 * @param {string} [fallback]
 * @returns {string}
 */
function normalizeContributionMode(value, fallback = 'donation') {
	const cleaned = cleanText(value || '', 32).toLowerCase();
	if (cleaned === 'none') return 'donation';
	if (cleaned === 'required_fee') return 'paid';
	if (PROGRAM_CONTRIBUTION_MODES.has(cleaned)) return cleaned;
	return fallback;
}

/**
 * @param {Record<string, any> | null | undefined} profile
 */
function normalizeProfilePayload(profile) {
	if (!profile || typeof profile !== 'object') return null;
	const fullName = cleanText(profile.full_name || profile.fullName || '', 120);
	const email = sanitizeEmail(profile.email || '');
	const phone = cleanText(profile.phone || '', 40);
	if (!fullName && !email && !phone) return null;
	return {
		full_name: fullName || null,
		email: email || null,
		phone: phone || null
	};
}

const SCOPED_CONTACT_COLUMNS = ['contact_full_name', 'contact_email', 'contact_phone'];
const APPLICATION_BILLING_COLUMNS = ['billing_interval', 'custom_amount_cents'];

/**
 * @param {Record<string, any> | null | undefined} payload
 * @param {string[]} columns
 */
function stripColumns(payload, columns) {
	if (!payload || typeof payload !== 'object') return payload;
	const next = { ...payload };
	for (const column of columns) {
		delete next[column];
	}
	return next;
}

/**
 * @param {Record<string, any> | null | undefined} payload
 */
export function stripScopedContactColumns(payload) {
	return stripColumns(payload, SCOPED_CONTACT_COLUMNS);
}

/**
 * @param {Record<string, any> | null | undefined} payload
 */
export function stripApplicationBillingColumns(payload) {
	return stripColumns(payload, APPLICATION_BILLING_COLUMNS);
}

/**
 * @param {any} error
 * @param {string[]} columns
 * @returns {boolean}
 */
function isMissingColumnsError(error, columns) {
	if (!error) return false;
	const code = cleanText(error?.code || '', 32).toUpperCase();
	const text = [error?.message, error?.details, error?.hint]
		.filter((part) => typeof part === 'string' && part.trim())
		.join(' ')
		.toLowerCase();
	const mentionsColumn = columns.some((column) => text.includes(column));
	if (!mentionsColumn) return false;
	if (code === 'PGRST204' || code === '42703') return true;
	return (
		text.includes('schema cache') ||
		text.includes('does not exist') ||
		text.includes('could not find')
	);
}

/**
 * @param {any} error
 * @returns {boolean}
 */
export function isMissingScopedContactColumnError(error) {
	return isMissingColumnsError(error, SCOPED_CONTACT_COLUMNS);
}

/**
 * @param {any} error
 * @returns {boolean}
 */
export function isMissingApplicationBillingColumnError(error) {
	return isMissingColumnsError(error, APPLICATION_BILLING_COLUMNS);
}

/**
 * @param {any} serviceSupabase
 * @param {string} tableName
 * @param {Record<string, any>} payload
 */
export async function insertWithScopedContactFallback(serviceSupabase, tableName, payload) {
	let currentPayload = payload;
	let result = await serviceSupabase.from(tableName).insert(currentPayload).select('*').single();
	for (let attempt = 0; attempt < 2 && result.error; attempt += 1) {
		const missingApplicationBilling =
			tableName === 'group_membership_applications' &&
			isMissingApplicationBillingColumnError(result.error);
		const missingScopedContact = isMissingScopedContactColumnError(result.error);
		if (!missingApplicationBilling && !missingScopedContact) {
			break;
		}
		if (missingApplicationBilling) {
			currentPayload = stripApplicationBillingColumns(currentPayload) || {};
		}
		if (missingScopedContact) {
			currentPayload = stripScopedContactColumns(currentPayload) || {};
		}
		result = await serviceSupabase.from(tableName).insert(currentPayload).select('*').single();
	}
	return result;
}

/**
 * @param {any} serviceSupabase
 * @param {Record<string, any>} existingRow
 * @param {Record<string, any>} contactUpdates
 * @param {string} updatedAt
 */
export async function updateExistingMembershipContactWithFallback(
	serviceSupabase,
	existingRow,
	contactUpdates,
	updatedAt
) {
	const result = await serviceSupabase
		.from('group_memberships')
		.update({
			...contactUpdates,
			updated_at: updatedAt
		})
		.eq('id', existingRow.id)
		.select('*')
		.single();
	if (result.error && isMissingScopedContactColumnError(result.error)) {
		return { data: existingRow, error: null, skippedScopedContactColumns: true };
	}
	return result;
}

/**
 * @param {Record<string, any> | null | undefined} profilePayload
 * @param {Record<string, any> | null} [fallbackContact]
 */
export function extractScopedContactColumns(profilePayload, fallbackContact = null) {
	const normalized = normalizeProfilePayload(profilePayload);
	const fallbackName = cleanNullableText(
		fallbackContact?.contact_full_name ?? fallbackContact?.full_name,
		120
	);
	const fallbackEmail =
		sanitizeEmail(fallbackContact?.contact_email || fallbackContact?.email || '') || null;
	const fallbackPhone = cleanNullableText(
		fallbackContact?.contact_phone ?? fallbackContact?.phone,
		40
	);

	return {
		contact_full_name: normalized?.full_name ?? fallbackName ?? null,
		contact_email: normalized?.email ?? fallbackEmail ?? null,
		contact_phone: normalized?.phone ?? fallbackPhone ?? null
	};
}

/**
 * @param {Record<string, any> | null | undefined} existingProfile
 * @param {{ currentEmail?: string | null; profilePayload?: Record<string, any> | null }} [options]
 */
export function computeGlobalProfileBackfill(
	existingProfile,
	{ currentEmail = null, profilePayload = null } = {}
) {
	const normalized = normalizeProfilePayload(profilePayload);
	const existingFullName = cleanNullableText(existingProfile?.full_name, 120);
	const existingEmail = sanitizeEmail(existingProfile?.email || '') || null;
	const existingPhone = cleanNullableText(existingProfile?.phone, 40);

	const nextFullName = existingFullName || normalized?.full_name || null;
	const nextEmail = existingEmail || sanitizeEmail(currentEmail || '') || normalized?.email || null;

	const hasExistingRow = Boolean(existingProfile?.user_id);
	const needsNameBackfill = !existingFullName && Boolean(nextFullName);
	const needsEmailBackfill = !existingEmail && Boolean(nextEmail);
	const shouldUpdate = hasExistingRow
		? needsNameBackfill || needsEmailBackfill
		: Boolean(nextFullName || nextEmail);

	return {
		shouldUpdate,
		updates: {
			email: nextEmail,
			full_name: nextFullName,
			phone: existingPhone
		}
	};
}

/**
 * @param {Record<string, any> | null | undefined} record
 * @param {Record<string, any> | null} [globalProfile]
 */
export function mergeScopedMemberContact(record, globalProfile = null) {
	const scopedName = cleanNullableText(record?.contact_full_name, 120);
	const scopedEmail = sanitizeEmail(record?.contact_email || '') || null;
	const scopedPhone = cleanNullableText(record?.contact_phone, 40);

	const fallbackName = cleanNullableText(globalProfile?.full_name, 120);
	const fallbackEmail = sanitizeEmail(globalProfile?.email || '') || null;
	const fallbackPhone = cleanNullableText(globalProfile?.phone, 40);

	if (!scopedName && !scopedEmail && !scopedPhone && !globalProfile) {
		return null;
	}

	return {
		...(globalProfile || {}),
		user_id: record?.user_id || globalProfile?.user_id || null,
		full_name: scopedName || fallbackName || null,
		email: scopedEmail || fallbackEmail || null,
		phone: scopedPhone || fallbackPhone || null,
		avatar_url: globalProfile?.avatar_url ?? null
	};
}

/**
 * @param {{
 *   serviceSupabase: any;
 *   userId: string | null | undefined;
 *   currentEmail?: string | null;
 *   profilePayload?: Record<string, any> | null;
 * }} params
 */
export async function ensureUserGlobalProfileDefaults({
	serviceSupabase,
	userId,
	currentEmail = null,
	profilePayload = null
}) {
	if (!userId) return { updated: false };
	const { data: existing, error: existingError } = await serviceSupabase
		.from('profiles')
		.select('user_id,email,full_name,phone,avatar_url,bio,metadata')
		.eq('user_id', userId)
		.maybeSingle();
	if (existingError) throw new Error(existingError.message);

	const backfill = computeGlobalProfileBackfill(existing, {
		currentEmail,
		profilePayload
	});
	if (!backfill.shouldUpdate) return { updated: false };

	const payload = {
		user_id: userId,
		email: backfill.updates.email,
		full_name: backfill.updates.full_name,
		phone: existing?.phone ?? null,
		avatar_url: existing?.avatar_url ?? null,
		bio: existing?.bio ?? null,
		metadata: existing?.metadata ?? {}
	};

	const { error: upsertError } = await serviceSupabase
		.from('profiles')
		.upsert(payload, { onConflict: 'user_id' });
	if (upsertError) throw new Error(upsertError.message);
	return { updated: true, payload };
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isDraftEntityId(value) {
	const cleaned = cleanText(value, 64);
	return !cleaned || cleaned.startsWith('draft-');
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {{ ok: true; provided: boolean; value: number | null } | { ok: false; error: string }}
 */
function validateNullableNonNegativeCents(value, label) {
	if (value === undefined) {
		return { ok: true, provided: false, value: null };
	}
	if (value === null || value === '') {
		return { ok: true, provided: true, value: null };
	}
	const raw = String(value).trim();
	if (!/^\d+$/.test(raw)) {
		return { ok: false, error: `${label} must be zero or a positive whole-cent amount.` };
	}
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_AMOUNT_CENTS) {
		return { ok: false, error: `${label} is out of range.` };
	}
	return { ok: true, provided: true, value: parsed };
}

/**
 * @param {unknown} rawOptions
 * @returns {string[]}
 */
export function normalizeFormFieldOptions(rawOptions) {
	if (Array.isArray(rawOptions)) {
		return rawOptions.map((entry) => cleanText(entry, 200)).filter(Boolean);
	}
	if (typeof rawOptions === 'string' && rawOptions.trim()) {
		return rawOptions
			.split(/\r?\n/)
			.map((entry) => cleanText(entry, 200))
			.filter(Boolean);
	}
	return [];
}

/**
 * @param {string} programId
 * @param {Record<string, any>} payload
 * @param {string} [now]
 */
export function buildTierCreatePayload(programId, payload, now = new Date().toISOString()) {
	const allowCustomAmount = normalizeBoolean(payload?.allow_custom_amount, false);
	const monthlyAmountCents =
		payload?.monthly_amount_cents !== undefined
			? normalizeNullableAmountCents(payload.monthly_amount_cents)
			: payload?.amount_cents !== undefined
				? payload?.billing_type === 'one_time' && Number(payload.amount_cents) === 0
					? null
					: normalizeNullableAmountCents(payload.amount_cents)
				: null;
	const annualAmountCents = normalizeNullableAmountCents(payload?.annual_amount_cents);
	const hasRecurringRates =
		monthlyAmountCents !== null || annualAmountCents !== null || allowCustomAmount === true;
	const billingType = hasRecurringRates ? 'recurring' : 'one_time';
	const rawMinAmountCents = normalizeNullableAmountCents(payload?.min_amount_cents);
	const minAmountCents = allowCustomAmount ? (rawMinAmountCents ?? 0) : rawMinAmountCents;

	return {
		program_id: programId,
		name: cleanText(payload?.name || '', 80),
		description: cleanNullableText(payload?.description, 1000),
		amount_cents: monthlyAmountCents ?? 0,
		monthly_amount_cents: monthlyAmountCents,
		annual_amount_cents: annualAmountCents,
		currency: normalizeCurrency(payload?.currency),
		billing_type: billingType,
		interval_unit: billingType === 'recurring' ? 'month' : null,
		interval_count: billingType === 'recurring' ? 1 : null,
		is_default: normalizeBoolean(payload?.is_default, false),
		is_active: normalizeBoolean(payload?.is_active, true),
		sort_order: normalizeInteger(payload?.sort_order, 0) ?? 0,
		allow_custom_amount: allowCustomAmount,
		min_amount_cents: minAmountCents,
		stripe_price_id: cleanNullableText(payload?.stripe_price_id, 255),
		stripe_product_id: cleanNullableText(payload?.stripe_product_id, 255),
		stripe_monthly_price_id: cleanNullableText(payload?.stripe_monthly_price_id, 255),
		stripe_annual_price_id: cleanNullableText(payload?.stripe_annual_price_id, 255),
		stripe_account_id: cleanNullableText(payload?.stripe_account_id, 255),
		created_at: now,
		updated_at: now
	};
}

/**
 * @param {Record<string, any>} before
 * @param {Record<string, any>} payload
 * @param {string} [now]
 */
export function buildTierUpdatePayload(before, payload, now = new Date().toISOString()) {
	const beforeMonthlyAmount =
		before.monthly_amount_cents !== undefined
			? normalizeNullableAmountCents(before.monthly_amount_cents)
			: before.billing_type === 'one_time'
				? null
				: normalizeNullableAmountCents(before.amount_cents);
	const nextMonthlyAmount =
		payload?.monthly_amount_cents !== undefined
			? normalizeNullableAmountCents(payload.monthly_amount_cents)
			: payload?.amount_cents !== undefined
				? payload?.billing_type === 'one_time' && Number(payload.amount_cents) === 0
					? null
					: normalizeNullableAmountCents(payload.amount_cents)
				: beforeMonthlyAmount;
	const nextAnnualAmount =
		payload?.annual_amount_cents !== undefined
			? normalizeNullableAmountCents(payload.annual_amount_cents)
			: normalizeNullableAmountCents(before.annual_amount_cents);
	const nextAllowCustom =
		payload?.allow_custom_amount !== undefined
			? normalizeBoolean(payload.allow_custom_amount, before.allow_custom_amount === true)
			: before.allow_custom_amount === true;
	const nextBillingType =
		nextMonthlyAmount !== null || nextAnnualAmount !== null || nextAllowCustom
			? 'recurring'
			: 'one_time';
	const rawMinAmountCents =
		payload?.min_amount_cents !== undefined
			? normalizeNullableAmountCents(payload.min_amount_cents)
			: normalizeNullableAmountCents(before.min_amount_cents);
	const nextMinAmountCents = nextAllowCustom ? (rawMinAmountCents ?? 0) : rawMinAmountCents;
	const pricingChanged =
		nextMonthlyAmount !== beforeMonthlyAmount ||
		nextAnnualAmount !== normalizeNullableAmountCents(before.annual_amount_cents) ||
		nextBillingType !== before.billing_type ||
		nextAllowCustom !== (before.allow_custom_amount === true) ||
		(payload?.currency !== undefined ? normalizeCurrency(payload.currency) : before.currency) !==
			before.currency;

	return {
		name: payload?.name !== undefined ? cleanText(payload?.name, 80) : before.name,
		description:
			payload?.description !== undefined
				? cleanNullableText(payload?.description, 1000)
				: before.description,
		amount_cents: nextMonthlyAmount ?? 0,
		monthly_amount_cents: nextMonthlyAmount,
		annual_amount_cents: nextAnnualAmount,
		currency:
			payload?.currency !== undefined ? normalizeCurrency(payload.currency) : before.currency,
		billing_type: nextBillingType,
		interval_unit: nextBillingType === 'recurring' ? 'month' : null,
		interval_count: nextBillingType === 'recurring' ? 1 : null,
		is_default:
			payload?.is_default !== undefined
				? normalizeBoolean(payload.is_default, false)
				: before.is_default,
		is_active:
			payload?.is_active !== undefined
				? normalizeBoolean(payload.is_active, before.is_active !== false)
				: before.is_active,
		sort_order:
			payload?.sort_order !== undefined
				? normalizeInteger(payload.sort_order, before.sort_order || 0)
				: before.sort_order,
		allow_custom_amount: nextAllowCustom,
		min_amount_cents: nextMinAmountCents,
		stripe_price_id: pricingChanged
			? null
			: payload?.stripe_price_id !== undefined
				? cleanNullableText(payload.stripe_price_id, 255)
				: before.stripe_price_id,
		stripe_product_id:
			payload?.stripe_product_id !== undefined
				? cleanNullableText(payload.stripe_product_id, 255)
				: before.stripe_product_id,
		stripe_monthly_price_id: pricingChanged
			? null
			: payload?.stripe_monthly_price_id !== undefined
				? cleanNullableText(payload.stripe_monthly_price_id, 255)
				: before.stripe_monthly_price_id,
		stripe_annual_price_id: pricingChanged
			? null
			: payload?.stripe_annual_price_id !== undefined
				? cleanNullableText(payload.stripe_annual_price_id, 255)
				: before.stripe_annual_price_id,
		stripe_account_id: pricingChanged ? null : before.stripe_account_id,
		updated_at: now
	};
}

/**
 * @param {any} serviceSupabase
 * @param {string} programId
 * @param {string | null} [desiredDefaultTierId]
 * @param {string} [now]
 */
export async function syncProgramDefaultTier(
	serviceSupabase,
	programId,
	desiredDefaultTierId = null,
	now = new Date().toISOString()
) {
	const { data: tierRows, error: tierError } = await serviceSupabase
		.from('group_membership_tiers')
		.select('id,program_id,is_active,is_default')
		.eq('program_id', programId);
	if (tierError) return { ok: false, status: 400, error: tierError.message };

	const tiers = /** @type {Array<Record<string, any>>} */ (tierRows || []);
	const tierById = new Map(tiers.map((tier) => [tier.id, tier]));
	let resolvedDefaultTierId = cleanNullableText(desiredDefaultTierId, 64);

	if (resolvedDefaultTierId) {
		const targetTier = tierById.get(resolvedDefaultTierId);
		if (!targetTier || targetTier.program_id !== programId) {
			return {
				ok: false,
				status: 400,
				error: 'Default tier must belong to this membership program.'
			};
		}
		if (targetTier.is_active === false) {
			resolvedDefaultTierId = null;
		}
	}

	let clearQuery = serviceSupabase
		.from('group_membership_tiers')
		.update({ is_default: false, updated_at: now })
		.eq('program_id', programId)
		.eq('is_default', true);
	if (resolvedDefaultTierId) {
		clearQuery = clearQuery.neq('id', resolvedDefaultTierId);
	}
	const { error: clearError } = await clearQuery;
	if (clearError) return { ok: false, status: 400, error: clearError.message };

	if (resolvedDefaultTierId) {
		const { error: setDefaultError } = await serviceSupabase
			.from('group_membership_tiers')
			.update({ is_default: true, updated_at: now })
			.eq('id', resolvedDefaultTierId)
			.eq('program_id', programId);
		if (setDefaultError) return { ok: false, status: 400, error: setDefaultError.message };
	}

	const { data: updatedProgram, error: programError } = await serviceSupabase
		.from('group_membership_programs')
		.update({ default_tier_id: resolvedDefaultTierId, updated_at: now })
		.eq('id', programId)
		.select('*')
		.single();
	if (programError) return { ok: false, status: 400, error: programError.message };

	return {
		ok: true,
		defaultTierId: resolvedDefaultTierId,
		program: updatedProgram
	};
}

const UUID_V4ISH_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isUuidString(value) {
	return typeof value === 'string' && UUID_V4ISH_PATTERN.test(value.trim());
}

/**
 * @template T
 * @param {T} row
 * @returns {T}
 */
function cloneRowSnapshot(row) {
	if (!row || typeof row !== 'object') return row;
	return JSON.parse(JSON.stringify(row));
}

/**
 * @param {any} error
 * @returns {boolean}
 */
function isMissingSaveProgramBundleRpcError(error) {
	if (!error || typeof error !== 'object') return false;
	const code = String(error.code || '').toUpperCase();
	const message = `${error.message || ''} ${error.details || ''} ${error.hint || ''}`;
	if (code === 'PGRST202' || code === '42883') {
		return /save_group_membership_program_bundle/i.test(message) || !message.trim();
	}
	return (
		/save_group_membership_program_bundle/i.test(message) &&
		/(could not find|does not exist|schema cache)/i.test(message)
	);
}

/**
 * @param {string} message
 * @param {number} [status]
 * @returns {Error & { status: number }}
 */
function createSaveStepError(message, status = 400) {
	const err = /** @type {Error & { status: number }} */ (
		new Error(message || 'Unable to save membership program.')
	);
	err.status = status;
	return err;
}

/**
 * Best-effort compensating rollback for pre-migration / mock sequential saves when
 * `public.save_group_membership_program_bundle` is not available.
 *
 * @param {{
 *   serviceSupabase: any;
 *   beforeProgram: Record<string, any>;
 *   existingTiers: Array<Record<string, any>>;
 *   createdFieldIds: string[];
 *   mutatedBeforeFields: Array<Record<string, any>>;
 *   hardDeletedFields: Array<Record<string, any>>;
 *   createdTierIds: string[];
 *   mutatedBeforeTiers: Array<Record<string, any>>;
 *   hardDeletedTiers: Array<Record<string, any>>;
 *   touchedProgram: boolean;
 * }} state
 * @returns {Promise<{ ok: boolean; errors: string[] }>}
 */
async function rollbackUnifiedSaveMutations({
	serviceSupabase,
	beforeProgram,
	existingTiers,
	createdFieldIds,
	mutatedBeforeFields,
	hardDeletedFields,
	createdTierIds,
	mutatedBeforeTiers,
	hardDeletedTiers,
	touchedProgram
}) {
	/** @type {string[]} */
	const errors = [];

	if (createdFieldIds.length > 0) {
		const { error } = await serviceSupabase
			.from('group_membership_form_fields')
			.delete()
			.in('id', createdFieldIds);
		if (error)
			errors.push(error.message || 'Failed to remove created form fields during rollback.');
	}

	for (const fieldSnap of [...mutatedBeforeFields].reverse()) {
		const { id, ...rest } = fieldSnap;
		const { error } = await serviceSupabase
			.from('group_membership_form_fields')
			.update(rest)
			.eq('id', id);
		if (error) errors.push(error.message || `Failed to restore form field ${id}.`);
	}

	for (const deletedFieldSnap of [...hardDeletedFields].reverse()) {
		const { error } = await serviceSupabase
			.from('group_membership_form_fields')
			.insert(deletedFieldSnap);
		if (error)
			errors.push(error.message || `Failed to re-insert form field ${deletedFieldSnap.id}.`);
	}

	if (touchedProgram || hardDeletedTiers.length > 0 || createdTierIds.length > 0) {
		const { error: detachDefaultErr } = await serviceSupabase
			.from('group_membership_programs')
			.update({ default_tier_id: null, updated_at: beforeProgram.updated_at })
			.eq('id', beforeProgram.id);
		if (detachDefaultErr) {
			errors.push(detachDefaultErr.message || 'Failed to detach default_tier_id during rollback.');
		}
	}

	if (createdTierIds.length > 0) {
		const { error } = await serviceSupabase
			.from('group_membership_tiers')
			.delete()
			.in('id', createdTierIds);
		if (error) errors.push(error.message || 'Failed to remove created tiers during rollback.');
	}

	if (mutatedBeforeTiers.length > 0 || hardDeletedTiers.length > 0 || touchedProgram) {
		const { error: clearDefaultsErr } = await serviceSupabase
			.from('group_membership_tiers')
			.update({ is_default: false })
			.eq('program_id', beforeProgram.id)
			.eq('is_default', true);
		if (clearDefaultsErr) {
			errors.push(clearDefaultsErr.message || 'Failed to reset tier defaults during rollback.');
		}
	}

	for (const tierSnap of [...mutatedBeforeTiers].reverse()) {
		const { id, ...rest } = tierSnap;
		const { error } = await serviceSupabase
			.from('group_membership_tiers')
			.update({ ...rest, is_default: false })
			.eq('id', id);
		if (error) errors.push(error.message || `Failed to restore tier ${id}.`);
	}

	for (const deletedTierSnap of [...hardDeletedTiers].reverse()) {
		const { error } = await serviceSupabase
			.from('group_membership_tiers')
			.insert({ ...deletedTierSnap, is_default: false });
		if (error) errors.push(error.message || `Failed to re-insert tier ${deletedTierSnap.id}.`);
	}

	if (
		touchedProgram ||
		mutatedBeforeTiers.length > 0 ||
		hardDeletedTiers.length > 0 ||
		createdTierIds.length > 0
	) {
		const originalDefaultTierIds = new Set(
			(existingTiers || [])
				.filter((tier) => tier?.is_default === true && tier?.is_active !== false)
				.map((tier) => tier.id)
		);
		if (beforeProgram.default_tier_id) {
			const matchingOriginal = (existingTiers || []).find(
				(tier) => tier?.id === beforeProgram.default_tier_id && tier?.is_active !== false
			);
			if (matchingOriginal) {
				originalDefaultTierIds.add(matchingOriginal.id);
			}
		}
		for (const defaultId of originalDefaultTierIds) {
			const origTier = (existingTiers || []).find((tier) => tier?.id === defaultId);
			const { error } = await serviceSupabase
				.from('group_membership_tiers')
				.update({
					is_default: true,
					...(origTier?.updated_at !== undefined ? { updated_at: origTier.updated_at } : {})
				})
				.eq('id', defaultId)
				.eq('program_id', beforeProgram.id);
			if (error)
				errors.push(error.message || `Failed to restore default flag on tier ${defaultId}.`);
		}
	}

	if (touchedProgram || hardDeletedTiers.length > 0 || createdTierIds.length > 0) {
		const { id, ...programRest } = beforeProgram;
		const { error: restoreProgErr } = await serviceSupabase
			.from('group_membership_programs')
			.update(programRest)
			.eq('id', id);
		if (restoreProgErr) {
			errors.push(restoreProgErr.message || 'Failed to restore program row during rollback.');
		}
	}

	return { ok: errors.length === 0, errors };
}

/**
 * Executes a unified membership program, tier, default-tier, policy, and form-field setup save.
 *
 * Historical answer retention contract:
 * - Removing a custom form field (`deleted_field_ids`) NEVER deletes historical rows in
 *   `group_membership_application_answers`. Any field referenced by submitted/historical
 *   answers is soft-deactivated (`active: false, required: false`) so existing application
 *   reviews preserve both the answer value and its question label; only unreferenced fields
 *   are hard-deleted.
 *
 * Atomicity & retry durability contract:
 * - Uses `public.save_group_membership_program_bundle` when available so all deletes, updates,
 *   inserts, and `default_tier_id` updates commit or roll back in one PostgreSQL transaction.
 * - Falls back to durable compensating rollback when the RPC is not yet deployed (`PGRST202` /
 *   `42883`) or in lightweight mocks, ensuring mid-save failures restore `default_tier_id`,
 *   deleted rows, and created draft rows so retries do not duplicate tiers or lose defaults.
 *
 * @param {{
 *   serviceSupabase: any;
 *   before: Record<string, any>;
 *   existingTiers?: Array<Record<string, any>>;
 *   existingFields?: Array<Record<string, any>>;
 *   payload?: Record<string, any>;
 *   now?: string;
 *   onTierCreated?: ((createdTier: Record<string, any>) => Promise<void> | void) | null;
 *   onTierUpdated?: ((beforeTier: Record<string, any>, updatedTier: Record<string, any>) => Promise<void> | void) | null;
 *   onTierDeleted?: ((deletedTier: Record<string, any>) => Promise<void> | void) | null;
 *   onFieldCreated?: ((createdField: Record<string, any>) => Promise<void> | void) | null;
 *   onFieldUpdated?: ((beforeField: Record<string, any>, updatedField: Record<string, any>) => Promise<void> | void) | null;
 *   onFieldDeleted?: ((deletedField: Record<string, any>) => Promise<void> | void) | null;
 * }} params
 */
export async function executeUnifiedProgramAndTiersSave({
	serviceSupabase,
	before,
	existingTiers = [],
	existingFields = [],
	payload = {},
	now = new Date().toISOString(),
	onTierCreated = null,
	onTierUpdated = null,
	onTierDeleted = null,
	onFieldCreated = null,
	onFieldUpdated = null,
	onFieldDeleted = null
}) {
	const existingTierById = new Map((existingTiers || []).map((tier) => [tier.id, tier]));
	const existingFieldById = new Map((existingFields || []).map((field) => [field.id, field]));
	const accessMode = PROGRAM_ACCESS_MODES.has(cleanText(payload?.access_mode, 32))
		? cleanText(payload?.access_mode, 32)
		: before.access_mode || 'public';
	const contributionMode = normalizeContributionMode(
		payload?.contribution_mode,
		normalizeContributionMode(before.contribution_mode, 'donation')
	);

	// 1. Validate staged tier deletions before mutating rows.
	const deletedTierIdInputs = Array.isArray(payload?.deleted_tier_ids)
		? payload.deleted_tier_ids
		: [];
	/** @type {Set<string>} */
	const deletedTierIdSet = new Set();
	/** @type {Array<{ tier: Record<string, any>; softDelete: boolean }>} */
	const validatedTierDeletes = [];
	for (const rawId of deletedTierIdInputs) {
		const tierId = cleanNullableText(rawId, 64);
		if (!tierId || isDraftEntityId(tierId) || deletedTierIdSet.has(tierId)) continue;
		const existingTier = existingTierById.get(tierId) || null;
		if (!existingTier || existingTier.program_id !== before.id) {
			return {
				ok: false,
				status: 400,
				error: 'All deleted tiers must belong to this membership program.'
			};
		}
		deletedTierIdSet.add(tierId);
		validatedTierDeletes.push({ tier: existingTier, softDelete: false });
	}

	if (validatedTierDeletes.length > 0) {
		const deletedIds = Array.from(deletedTierIdSet);
		const [
			{ data: referencedMemberships, error: referencedMembershipsError },
			{ data: referencedApplications, error: referencedApplicationsError },
			{ data: referencedTierChanges, error: referencedTierChangesError },
			{ data: referencedTransitions, error: referencedTransitionsError }
		] = await Promise.all([
			serviceSupabase
				.from('group_memberships')
				.select('id,tier_id,status')
				.in('tier_id', deletedIds),
			serviceSupabase
				.from('group_membership_applications')
				.select('id,selected_tier_id')
				.in('selected_tier_id', deletedIds),
			serviceSupabase
				.from('group_membership_tier_change_requests')
				.select('id,requested_tier_id')
				.in('requested_tier_id', deletedIds),
			serviceSupabase
				.from('group_membership_payment_transitions')
				.select('id,tier_id')
				.in('tier_id', deletedIds)
		]);
		if (referencedMembershipsError) {
			return { ok: false, status: 400, error: referencedMembershipsError.message };
		}
		if (referencedApplicationsError) {
			return { ok: false, status: 400, error: referencedApplicationsError.message };
		}
		if (referencedTierChangesError) {
			return { ok: false, status: 400, error: referencedTierChangesError.message };
		}
		if (
			referencedTransitionsError &&
			!['42P01', 'PGRST205'].includes(String(referencedTransitionsError.code || '').toUpperCase())
		) {
			return { ok: false, status: 503, error: referencedTransitionsError.message };
		}
		const liveStatuses = new Set(['active', 'past_due', 'paused']);
		/** @type {Set<string>} */
		const historicalTierIds = new Set();
		for (const row of referencedMemberships || []) {
			const status = String(row?.status || '').toLowerCase();
			if (liveStatuses.has(status)) {
				return {
					ok: false,
					status: 409,
					error:
						'Cannot delete a tier while members are actively assigned to it. Deactivate the tier instead.'
				};
			}
			if (row?.tier_id) {
				historicalTierIds.add(String(row.tier_id));
			}
		}
		for (const appRow of referencedApplications || []) {
			if (appRow?.selected_tier_id) {
				historicalTierIds.add(String(appRow.selected_tier_id));
			}
		}
		for (const changeRow of referencedTierChanges || []) {
			if (changeRow?.requested_tier_id) {
				historicalTierIds.add(String(changeRow.requested_tier_id));
			}
		}
		for (const transitionRow of referencedTransitions || []) {
			if (transitionRow?.tier_id) {
				historicalTierIds.add(String(transitionRow.tier_id));
			}
		}
		for (const entry of validatedTierDeletes) {
			if (historicalTierIds.has(entry.tier.id)) {
				entry.softDelete = true;
			}
		}
	}

	// 2. Validate staged tier updates and creates before mutating rows.
	const tierBatchInputs = Array.isArray(payload?.tiers) ? payload.tiers : null;
	/** @type {Array<{ before: Record<string, any>; updates: Record<string, any>; requestedDefault: boolean | null }>} */
	const validatedTierUpdates = [];
	/** @type {Array<{ clientId: string | null; insertPayload: Record<string, any>; requestedDefault: boolean | null }>} */
	const validatedTierCreates = [];
	/** @type {Map<string, { insertPayload: Record<string, any>; requestedDefault: boolean | null }>} */
	const stagedCreateByClientId = new Map();
	/** @type {Set<string>} */
	const seenTierIds = new Set();

	if (tierBatchInputs) {
		for (let index = 0; index < tierBatchInputs.length; index += 1) {
			const tierInput = tierBatchInputs[index];
			if (!tierInput || typeof tierInput !== 'object') {
				return { ok: false, status: 400, error: 'Invalid tier payload.' };
			}

			const monthlyCheck = validateNullableNonNegativeCents(
				tierInput.monthly_amount_cents,
				'Monthly tier amount'
			);
			if (!monthlyCheck.ok) return { ok: false, status: 400, error: monthlyCheck.error };
			const amountCheck = validateNullableNonNegativeCents(tierInput.amount_cents, 'Tier amount');
			if (!amountCheck.ok) return { ok: false, status: 400, error: amountCheck.error };
			const annualCheck = validateNullableNonNegativeCents(
				tierInput.annual_amount_cents,
				'Annual tier amount'
			);
			if (!annualCheck.ok) return { ok: false, status: 400, error: annualCheck.error };
			const minCheck = validateNullableNonNegativeCents(
				tierInput.min_amount_cents,
				'Minimum custom amount'
			);
			if (!minCheck.ok) return { ok: false, status: 400, error: minCheck.error };

			const rawTierId = cleanNullableText(tierInput.id, 64);

			if (!rawTierId || isDraftEntityId(rawTierId)) {
				if (rawTierId && stagedCreateByClientId.has(rawTierId)) {
					return { ok: false, status: 400, error: 'Duplicate staged tier identifier.' };
				}
				const insertPayload = buildTierCreatePayload(
					before.id,
					{
						...tierInput,
						sort_order: tierInput.sort_order ?? index
					},
					now
				);
				if (!insertPayload.name) {
					return { ok: false, status: 400, error: 'Tier name is required.' };
				}
				const requestedDefault =
					tierInput.is_default !== undefined ? normalizeBoolean(tierInput.is_default, false) : null;
				const entry = {
					clientId: rawTierId,
					insertPayload,
					requestedDefault
				};
				validatedTierCreates.push(entry);
				if (rawTierId) {
					stagedCreateByClientId.set(rawTierId, entry);
				}
				continue;
			}

			if (deletedTierIdSet.has(rawTierId)) {
				return {
					ok: false,
					status: 400,
					error: 'Cannot update and delete the same tier in one save.'
				};
			}
			if (seenTierIds.has(rawTierId)) {
				return { ok: false, status: 400, error: 'Duplicate tier identifier in save payload.' };
			}
			seenTierIds.add(rawTierId);

			const existingTier = existingTierById.get(rawTierId) || null;
			if (!existingTier || existingTier.program_id !== before.id) {
				return {
					ok: false,
					status: 400,
					error: 'All edited tiers must belong to this membership program.'
				};
			}
			const nextUpdates = buildTierUpdatePayload(existingTier, tierInput, now);
			if (!nextUpdates.name) {
				return { ok: false, status: 400, error: 'Tier name is required.' };
			}
			validatedTierUpdates.push({
				before: existingTier,
				updates: {
					...nextUpdates,
					// Synchronize is_default in syncProgramDefaultTier to avoid unique index conflicts.
					is_default:
						nextUpdates.is_active === false || existingTier.is_active === false
							? false
							: existingTier.is_default
				},
				requestedDefault:
					tierInput.is_default !== undefined ? normalizeBoolean(tierInput.is_default, false) : null
			});
		}
	}

	// 3. Validate staged custom question deletions, updates, and creates before mutating rows.
	const deletedFieldIdInputs = Array.isArray(payload?.deleted_field_ids)
		? payload.deleted_field_ids
		: [];
	/** @type {Set<string>} */
	const deletedFieldIdSet = new Set();
	/** @type {Array<{ field: Record<string, any>; softDelete: boolean }>} */
	const validatedFieldDeletes = [];
	for (const rawId of deletedFieldIdInputs) {
		const fieldId = cleanNullableText(rawId, 64);
		if (!fieldId || isDraftEntityId(fieldId) || deletedFieldIdSet.has(fieldId)) continue;
		const existingField = existingFieldById.get(fieldId) || null;
		if (!existingField || existingField.program_id !== before.id) {
			return {
				ok: false,
				status: 400,
				error: 'All deleted form fields must belong to this membership program.'
			};
		}
		deletedFieldIdSet.add(fieldId);
		validatedFieldDeletes.push({ field: existingField, softDelete: false });
	}

	if (validatedFieldDeletes.length > 0) {
		const { data: referencedAnswers, error: referencedAnswersError } = await serviceSupabase
			.from('group_membership_application_answers')
			.select('id,field_id')
			.in('field_id', Array.from(deletedFieldIdSet));
		if (referencedAnswersError) {
			return { ok: false, status: 400, error: referencedAnswersError.message };
		}
		/** @type {Set<string>} */
		const answeredFieldIds = new Set();
		for (const answerRow of referencedAnswers || []) {
			if (answerRow?.field_id) {
				answeredFieldIds.add(String(answerRow.field_id));
			}
		}
		for (const entry of validatedFieldDeletes) {
			if (answeredFieldIds.has(entry.field.id)) {
				entry.softDelete = true;
			}
		}
	}

	const fieldBatchInputs = Array.isArray(payload?.form_fields) ? payload.form_fields : null;
	/** @type {Array<{ before: Record<string, any>; updates: Record<string, any> }>} */
	const validatedFieldUpdates = [];
	/** @type {Array<{ clientId: string | null; insertPayload: Record<string, any> }>} */
	const validatedFieldCreates = [];
	/** @type {Set<string>} */
	const seenFieldIds = new Set();

	if (fieldBatchInputs) {
		for (let index = 0; index < fieldBatchInputs.length; index += 1) {
			const fieldInput = fieldBatchInputs[index];
			if (!fieldInput || typeof fieldInput !== 'object') {
				return { ok: false, status: 400, error: 'Invalid form field payload.' };
			}
			const rawFieldId = cleanNullableText(fieldInput.id, 64);

			if (!rawFieldId || isDraftEntityId(rawFieldId)) {
				const fieldType = cleanText(fieldInput.field_type || 'text', 32).toLowerCase();
				if (!ALLOWED_FORM_FIELD_TYPES.has(fieldType)) {
					return { ok: false, status: 400, error: 'Unsupported field_type.' };
				}
				const label = cleanText(fieldInput.label || '', 120);
				if (!label) {
					return { ok: false, status: 400, error: 'Field label is required.' };
				}
				validatedFieldCreates.push({
					clientId: rawFieldId,
					insertPayload: {
						program_id: before.id,
						field_type: fieldType,
						label,
						help_text: cleanNullableText(fieldInput.help_text, 1000),
						required: normalizeBoolean(fieldInput.required, false),
						options_json: normalizeFormFieldOptions(fieldInput.options_json),
						sort_order: normalizeInteger(fieldInput.sort_order, index * 10) ?? index * 10,
						active: normalizeBoolean(fieldInput.active, true),
						created_at: now,
						updated_at: now
					}
				});
				continue;
			}

			if (deletedFieldIdSet.has(rawFieldId)) {
				return {
					ok: false,
					status: 400,
					error: 'Cannot update and delete the same form field in one save.'
				};
			}
			if (seenFieldIds.has(rawFieldId)) {
				return {
					ok: false,
					status: 400,
					error: 'Duplicate form field identifier in save payload.'
				};
			}
			seenFieldIds.add(rawFieldId);

			const existingField = existingFieldById.get(rawFieldId) || null;
			if (!existingField || existingField.program_id !== before.id) {
				return {
					ok: false,
					status: 400,
					error: 'All edited form fields must belong to this membership program.'
				};
			}

			const nextFieldType =
				fieldInput.field_type !== undefined
					? cleanText(fieldInput.field_type, 32).toLowerCase()
					: existingField.field_type;
			if (!ALLOWED_FORM_FIELD_TYPES.has(nextFieldType)) {
				return { ok: false, status: 400, error: 'Unsupported field_type.' };
			}
			const nextLabel =
				fieldInput.label !== undefined ? cleanText(fieldInput.label, 120) : existingField.label;
			if (!nextLabel) {
				return { ok: false, status: 400, error: 'Field label is required.' };
			}

			validatedFieldUpdates.push({
				before: existingField,
				updates: {
					field_type: nextFieldType,
					label: nextLabel,
					help_text:
						fieldInput.help_text !== undefined
							? cleanNullableText(fieldInput.help_text, 1000)
							: existingField.help_text,
					required:
						fieldInput.required !== undefined
							? normalizeBoolean(fieldInput.required, existingField.required === true)
							: existingField.required,
					options_json:
						fieldInput.options_json !== undefined
							? normalizeFormFieldOptions(fieldInput.options_json)
							: existingField.options_json || [],
					sort_order:
						fieldInput.sort_order !== undefined
							? normalizeInteger(fieldInput.sort_order, existingField.sort_order ?? index * 10)
							: existingField.sort_order,
					active:
						fieldInput.active !== undefined
							? normalizeBoolean(fieldInput.active, existingField.active !== false)
							: existingField.active,
					updated_at: now
				}
			});
		}
	}

	// 4. Validate desired default tier (supporting both existing tiers and newly staged draft tiers).
	let desiredDefaultTierId = before.default_tier_id || null;
	/** @type {number} */
	let fallbackDefaultCreatedIndex = -1;
	if (payload?.default_tier_id !== undefined) {
		desiredDefaultTierId = cleanNullableText(payload.default_tier_id, 64);
	} else if (validatedTierUpdates.some((entry) => entry.requestedDefault === true)) {
		desiredDefaultTierId =
			validatedTierUpdates.find((entry) => entry.requestedDefault === true)?.before.id || null;
	} else if (validatedTierCreates.some((entry) => entry.requestedDefault === true)) {
		const idx = validatedTierCreates.findIndex((entry) => entry.requestedDefault === true);
		if (idx >= 0) {
			desiredDefaultTierId = validatedTierCreates[idx].clientId || null;
			fallbackDefaultCreatedIndex = idx;
		}
	}

	if (desiredDefaultTierId && deletedTierIdSet.has(desiredDefaultTierId)) {
		desiredDefaultTierId = null;
	}

	if (desiredDefaultTierId) {
		const stagedTarget = stagedCreateByClientId.get(desiredDefaultTierId) || null;
		if (stagedTarget) {
			if (stagedTarget.insertPayload.is_active === false) {
				desiredDefaultTierId = null;
			}
		} else {
			const targetTier = existingTierById.get(desiredDefaultTierId) || null;
			if (!targetTier || targetTier.program_id !== before.id) {
				return {
					ok: false,
					status: 400,
					error: 'Default tier must belong to this membership program.'
				};
			}
			const updatedEntry =
				validatedTierUpdates.find((entry) => entry.before.id === desiredDefaultTierId) || null;
			const effectiveActive = updatedEntry
				? updatedEntry.updates.is_active !== false
				: targetTier.is_active !== false;
			if (!effectiveActive) {
				desiredDefaultTierId = null;
			}
		}
	}

	const hasPolicyMarkdown = payload?.policy_markdown !== undefined;
	const nextPolicyMarkdown = hasPolicyMarkdown
		? cleanText(payload.policy_markdown ?? '', 50000)
		: before.policy_markdown;
	const policyChanged =
		hasPolicyMarkdown && nextPolicyMarkdown !== cleanText(before.policy_markdown ?? '', 50000);
	const explicitBump =
		payload?.bump_policy_version !== undefined
			? normalizeBoolean(payload.bump_policy_version, policyChanged)
			: payload?.bump_version !== undefined
				? normalizeBoolean(payload.bump_version, policyChanged)
				: null;
	const shouldBumpPolicyVersion =
		hasPolicyMarkdown && (explicitBump !== null ? explicitBump : policyChanged);
	const nextPolicyVersion = shouldBumpPolicyVersion
		? (normalizeInteger(before.policy_version, 1) || 1) + 1
		: before.policy_version;
	const enabled = normalizeBoolean(payload?.enabled, before.enabled !== false);
	const ctaLabel = cleanText(payload?.cta_label || before.cta_label || 'Follow', 80);

	// 5A. Primary execution path: single PostgreSQL transaction via RPC when available.
	if (typeof serviceSupabase?.rpc === 'function' && isUuidString(before?.id)) {
		const desiredDefaultIsClientDraft = Boolean(
			desiredDefaultTierId && stagedCreateByClientId.has(desiredDefaultTierId)
		);
		const mutationPlan = {
			tier_deletes: validatedTierDeletes.map((entry) => ({
				id: entry.tier.id,
				soft_delete: entry.softDelete
			})),
			tier_updates: validatedTierUpdates.map((entry) => ({
				id: entry.before.id,
				updates: entry.updates
			})),
			tier_creates: validatedTierCreates.map((entry) => ({
				client_id: entry.clientId,
				insert: entry.insertPayload
			})),
			field_deletes: validatedFieldDeletes.map((entry) => ({
				id: entry.field.id,
				soft_delete: entry.softDelete
			})),
			field_updates: validatedFieldUpdates.map((entry) => ({
				id: entry.before.id,
				updates: entry.updates
			})),
			field_creates: validatedFieldCreates.map((entry) => ({
				client_id: entry.clientId,
				insert: entry.insertPayload
			})),
			desired_default_tier_id:
				desiredDefaultTierId && !desiredDefaultIsClientDraft ? desiredDefaultTierId : null,
			desired_default_client_id: desiredDefaultIsClientDraft ? desiredDefaultTierId : null,
			desired_default_create_index:
				!desiredDefaultTierId && fallbackDefaultCreatedIndex >= 0
					? fallbackDefaultCreatedIndex
					: -1,
			program_updates: {
				enabled,
				access_mode: accessMode,
				cta_label: ctaLabel,
				contribution_mode: contributionMode,
				has_policy_markdown: hasPolicyMarkdown,
				policy_markdown: nextPolicyMarkdown,
				update_policy_timestamp: Boolean(
					hasPolicyMarkdown && (policyChanged || shouldBumpPolicyVersion)
				),
				policy_version: nextPolicyVersion
			}
		};

		const rpcRes = await serviceSupabase.rpc('save_group_membership_program_bundle', {
			p_program_id: before.id,
			p_mutation_plan: mutationPlan,
			p_now: now
		});

		if (!rpcRes?.error) {
			const bundle = Array.isArray(rpcRes?.data) ? rpcRes.data[0] : rpcRes?.data;
			if (!bundle?.program) {
				return {
					ok: false,
					status: 500,
					error: 'Membership program save returned an empty result.'
				};
			}

			if (typeof onTierDeleted === 'function') {
				for (const item of bundle.deleted_tiers || []) {
					if (item?.before) await onTierDeleted(item.before);
				}
			}
			if (typeof onTierUpdated === 'function') {
				for (const item of bundle.updated_tiers || []) {
					if (item?.before && item?.after) await onTierUpdated(item.before, item.after);
				}
			}
			if (typeof onTierCreated === 'function') {
				for (const item of bundle.created_tiers || []) {
					if (item) await onTierCreated(item);
				}
			}
			if (typeof onFieldDeleted === 'function') {
				for (const item of bundle.deleted_fields || []) {
					if (item?.before) await onFieldDeleted(item.before);
				}
			}
			if (typeof onFieldUpdated === 'function') {
				for (const item of bundle.updated_fields || []) {
					if (item?.before && item?.after) await onFieldUpdated(item.before, item.after);
				}
			}
			if (typeof onFieldCreated === 'function') {
				for (const item of bundle.created_fields || []) {
					if (item) await onFieldCreated(item);
				}
			}

			return {
				ok: true,
				program: bundle.program,
				hasPolicyMarkdown,
				policyChanged,
				shouldBumpPolicyVersion
			};
		}

		if (!isMissingSaveProgramBundleRpcError(rpcRes.error)) {
			const rpcMessage = rpcRes.error.message || 'Unable to save membership program.';
			const rpcDetails = String(rpcRes.error.details || '');
			const rpcCode = String(rpcRes.error.code || '');
			const status =
				rpcDetails === 'live_membership_conflict' || /actively assigned to it/i.test(rpcMessage)
					? 409
					: rpcCode === 'P0002'
						? 404
						: 400;
			return { ok: false, status, error: rpcMessage };
		}
	}

	// 5B. Pre-migration / mock fallback path with durable compensating rollback.
	const beforeProgramSnapshot = cloneRowSnapshot(before);
	/** @type {Array<Record<string, any>>} */
	const hardDeletedTiers = [];
	/** @type {Array<Record<string, any>>} */
	const mutatedBeforeTiers = [];
	/** @type {string[]} */
	const createdTierIds = [];
	/** @type {Array<Record<string, any>>} */
	const hardDeletedFields = [];
	/** @type {Array<Record<string, any>>} */
	const mutatedBeforeFields = [];
	/** @type {string[]} */
	const createdFieldIds = [];
	let touchedProgram = false;

	/** @type {Array<Record<string, any>>} */
	const deletedTiersForAudit = [];
	/** @type {Array<{ before: Record<string, any>; after: Record<string, any> }>} */
	const updatedTiersForAudit = [];
	/** @type {Array<Record<string, any>>} */
	const createdTiersForAudit = [];
	/** @type {Array<Record<string, any>>} */
	const deletedFieldsForAudit = [];
	/** @type {Array<{ before: Record<string, any>; after: Record<string, any> }>} */
	const updatedFieldsForAudit = [];
	/** @type {Array<Record<string, any>>} */
	const createdFieldsForAudit = [];

	let resolvedDefaultTierId = desiredDefaultTierId;

	try {
		if (before.default_tier_id && deletedTierIdSet.has(before.default_tier_id)) {
			const { error: clearProgramDefaultError } = await serviceSupabase
				.from('group_membership_programs')
				.update({ default_tier_id: null, updated_at: now })
				.eq('id', before.id);
			if (clearProgramDefaultError) {
				throw createSaveStepError(clearProgramDefaultError.message, 400);
			}
			touchedProgram = true;
		}

		for (const deleteEntry of validatedTierDeletes) {
			const beforeTier = deleteEntry.tier;
			const tierSnapshot = cloneRowSnapshot(beforeTier);
			if (deleteEntry.softDelete) {
				const { error: softDeleteError } = await serviceSupabase
					.from('group_membership_tiers')
					.update({ is_active: false, is_default: false, updated_at: now })
					.eq('id', beforeTier.id)
					.eq('program_id', before.id);
				if (softDeleteError) {
					throw createSaveStepError(softDeleteError.message, 400);
				}
				mutatedBeforeTiers.push(tierSnapshot);
			} else {
				const { error: tierDeleteError } = await serviceSupabase
					.from('group_membership_tiers')
					.delete()
					.eq('id', beforeTier.id)
					.eq('program_id', before.id);
				if (tierDeleteError) {
					if (String(tierDeleteError.code || '') === '23503') {
						const { error: fallbackDeactivateError } = await serviceSupabase
							.from('group_membership_tiers')
							.update({ is_active: false, is_default: false, updated_at: now })
							.eq('id', beforeTier.id)
							.eq('program_id', before.id);
						if (fallbackDeactivateError) {
							throw createSaveStepError(fallbackDeactivateError.message, 400);
						}
						mutatedBeforeTiers.push(tierSnapshot);
					} else {
						throw createSaveStepError(tierDeleteError.message, 400);
					}
				} else {
					hardDeletedTiers.push(tierSnapshot);
				}
			}
			deletedTiersForAudit.push(beforeTier);
		}

		for (const entry of validatedTierUpdates) {
			const beforeTierSnapshot = cloneRowSnapshot(entry.before);
			const { data: updatedTier, error: tierUpdateError } = await serviceSupabase
				.from('group_membership_tiers')
				.update(entry.updates)
				.eq('id', entry.before.id)
				.select('*')
				.single();
			if (tierUpdateError) {
				throw createSaveStepError(tierUpdateError.message, 400);
			}
			mutatedBeforeTiers.push(beforeTierSnapshot);
			updatedTiersForAudit.push({ before: entry.before, after: updatedTier });
		}

		/** @type {Map<string, string>} */
		const createdTierIdByClientId = new Map();
		for (let index = 0; index < validatedTierCreates.length; index += 1) {
			const entry = validatedTierCreates[index];
			const { data: createdTier, error: tierCreateError } = await serviceSupabase
				.from('group_membership_tiers')
				.insert({
					...entry.insertPayload,
					// Synchronize is_default in syncProgramDefaultTier to avoid unique index conflicts.
					is_default: false
				})
				.select('*')
				.single();
			if (tierCreateError) {
				throw createSaveStepError(tierCreateError.message, 400);
			}
			if (createdTier?.id) {
				createdTierIds.push(createdTier.id);
			}
			if (entry.clientId && createdTier?.id) {
				createdTierIdByClientId.set(entry.clientId, createdTier.id);
			}
			if (!resolvedDefaultTierId && fallbackDefaultCreatedIndex === index && createdTier?.id) {
				resolvedDefaultTierId = entry.insertPayload.is_active !== false ? createdTier.id : null;
			}
			createdTiersForAudit.push(createdTier);
		}

		if (resolvedDefaultTierId && createdTierIdByClientId.has(resolvedDefaultTierId)) {
			resolvedDefaultTierId = createdTierIdByClientId.get(resolvedDefaultTierId) || null;
		}

		for (const deleteFieldEntry of validatedFieldDeletes) {
			const beforeField = deleteFieldEntry.field;
			const fieldSnapshot = cloneRowSnapshot(beforeField);
			if (deleteFieldEntry.softDelete) {
				const { error: softFieldError } = await serviceSupabase
					.from('group_membership_form_fields')
					.update({ active: false, required: false, updated_at: now })
					.eq('id', beforeField.id)
					.eq('program_id', before.id);
				if (softFieldError) {
					throw createSaveStepError(softFieldError.message, 400);
				}
				mutatedBeforeFields.push(fieldSnapshot);
			} else {
				const { error: fieldDeleteError } = await serviceSupabase
					.from('group_membership_form_fields')
					.delete()
					.eq('id', beforeField.id)
					.eq('program_id', before.id);
				if (fieldDeleteError) {
					if (String(fieldDeleteError.code || '') === '23503') {
						const { error: fallbackFieldError } = await serviceSupabase
							.from('group_membership_form_fields')
							.update({ active: false, required: false, updated_at: now })
							.eq('id', beforeField.id)
							.eq('program_id', before.id);
						if (fallbackFieldError) {
							throw createSaveStepError(fallbackFieldError.message, 400);
						}
						mutatedBeforeFields.push(fieldSnapshot);
					} else {
						throw createSaveStepError(fieldDeleteError.message, 400);
					}
				} else {
					hardDeletedFields.push(fieldSnapshot);
				}
			}
			deletedFieldsForAudit.push(beforeField);
		}

		for (const entry of validatedFieldUpdates) {
			const beforeFieldSnapshot = cloneRowSnapshot(entry.before);
			const { data: updatedField, error: fieldUpdateError } = await serviceSupabase
				.from('group_membership_form_fields')
				.update(entry.updates)
				.eq('id', entry.before.id)
				.select('*')
				.single();
			if (fieldUpdateError) {
				throw createSaveStepError(fieldUpdateError.message, 400);
			}
			mutatedBeforeFields.push(beforeFieldSnapshot);
			updatedFieldsForAudit.push({ before: entry.before, after: updatedField });
		}

		for (const entry of validatedFieldCreates) {
			const { data: createdField, error: fieldCreateError } = await serviceSupabase
				.from('group_membership_form_fields')
				.insert(entry.insertPayload)
				.select('*')
				.single();
			if (fieldCreateError) {
				throw createSaveStepError(fieldCreateError.message, 400);
			}
			if (createdField?.id) {
				createdFieldIds.push(createdField.id);
			}
			createdFieldsForAudit.push(createdField);
		}

		/** @type {Record<string, any>} */
		const updates = {
			enabled,
			access_mode: accessMode,
			cta_label: ctaLabel,
			contribution_mode: contributionMode,
			default_tier_id: resolvedDefaultTierId,
			updated_at: now
		};

		if (hasPolicyMarkdown) {
			updates.policy_markdown = nextPolicyMarkdown;
			if (policyChanged || shouldBumpPolicyVersion) {
				updates.policy_updated_at = now;
			}
			updates.policy_version = nextPolicyVersion;
		}

		const { error: programError } = await serviceSupabase
			.from('group_membership_programs')
			.update(updates)
			.eq('id', before.id);
		if (programError) {
			throw createSaveStepError(programError.message, 400);
		}
		touchedProgram = true;

		const syncResult = await syncProgramDefaultTier(
			serviceSupabase,
			before.id,
			resolvedDefaultTierId,
			now
		);
		if (!syncResult.ok) {
			throw createSaveStepError(
				syncResult.error || 'Unable to synchronize default tier.',
				syncResult.status || 400
			);
		}

		const finalDefaultId = syncResult.defaultTierId || null;

		if (typeof onTierDeleted === 'function') {
			for (const deletedTier of deletedTiersForAudit) {
				await onTierDeleted(deletedTier);
			}
		}
		if (typeof onTierUpdated === 'function') {
			for (const item of updatedTiersForAudit) {
				await onTierUpdated(item.before, {
					...item.after,
					is_default: Boolean(finalDefaultId && item.after?.id === finalDefaultId)
				});
			}
		}
		if (typeof onTierCreated === 'function') {
			for (const createdTier of createdTiersForAudit) {
				await onTierCreated({
					...createdTier,
					is_default: Boolean(finalDefaultId && createdTier?.id === finalDefaultId)
				});
			}
		}
		if (typeof onFieldDeleted === 'function') {
			for (const deletedField of deletedFieldsForAudit) {
				await onFieldDeleted(deletedField);
			}
		}
		if (typeof onFieldUpdated === 'function') {
			for (const item of updatedFieldsForAudit) {
				await onFieldUpdated(item.before, item.after);
			}
		}
		if (typeof onFieldCreated === 'function') {
			for (const createdField of createdFieldsForAudit) {
				await onFieldCreated(createdField);
			}
		}

		return {
			ok: true,
			program: syncResult.program,
			hasPolicyMarkdown,
			policyChanged,
			shouldBumpPolicyVersion
		};
	} catch (/** @type {any} */ saveErr) {
		const rollbackResult = await rollbackUnifiedSaveMutations({
			serviceSupabase,
			beforeProgram: beforeProgramSnapshot,
			existingTiers,
			createdFieldIds,
			mutatedBeforeFields,
			hardDeletedFields,
			createdTierIds,
			mutatedBeforeTiers,
			hardDeletedTiers,
			touchedProgram
		});
		const status = !rollbackResult.ok ? 500 : Number(saveErr?.status) || 400;
		return {
			ok: false,
			status,
			error: saveErr?.message || 'Unable to save membership program.',
			rolledBack: rollbackResult.ok
		};
	}
}
