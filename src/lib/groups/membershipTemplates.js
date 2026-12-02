/**
 * @typedef {{
 *   name: string;
 *   description: string;
 *   amount_cents: number;
 *   monthly_amount_cents: number | null;
 *   annual_amount_cents: number | null;
 *   currency: string;
 *   billing_type: 'one_time' | 'recurring';
 *   interval_unit: 'month' | 'year' | null;
 *   interval_count: number | null;
 *   is_default: boolean;
 *   is_active: boolean;
 *   allow_custom_amount: boolean;
 *   min_amount_cents: number | null;
 *   sort_order: number;
 * }} MembershipTierTemplate
 */

/** @type {ReadonlyArray<Readonly<MembershipTierTemplate>>} */
export const DEFAULT_MEMBERSHIP_TIER_TEMPLATES = Object.freeze([
	Object.freeze({
		name: 'Neighbor',
		description: 'Low friction entry point. Most members start here.',
		amount_cents: 0,
		monthly_amount_cents: null,
		annual_amount_cents: null,
		currency: 'usd',
		billing_type: 'one_time',
		interval_unit: null,
		interval_count: null,
		is_default: true,
		is_active: true,
		allow_custom_amount: false,
		min_amount_cents: null,
		sort_order: 0
	}),
	Object.freeze({
		name: 'Supporter',
		description: 'A low-cost way to support the group.',
		amount_cents: 500,
		monthly_amount_cents: 500,
		annual_amount_cents: 5000,
		currency: 'usd',
		billing_type: 'recurring',
		interval_unit: 'month',
		interval_count: 1,
		is_default: false,
		is_active: true,
		allow_custom_amount: false,
		min_amount_cents: null,
		sort_order: 1
	}),
	Object.freeze({
		name: 'Advocate',
		description: 'A stronger recurring contribution tier.',
		amount_cents: 1500,
		monthly_amount_cents: 1500,
		annual_amount_cents: 15000,
		currency: 'usd',
		billing_type: 'recurring',
		interval_unit: 'month',
		interval_count: 1,
		is_default: false,
		is_active: true,
		allow_custom_amount: false,
		min_amount_cents: null,
		sort_order: 2
	}),
	Object.freeze({
		name: 'Pay What You Want',
		description: 'Choose a custom monthly or annual amount.',
		amount_cents: 0,
		monthly_amount_cents: 0,
		annual_amount_cents: 0,
		currency: 'usd',
		billing_type: 'recurring',
		interval_unit: 'month',
		interval_count: 1,
		is_default: false,
		is_active: true,
		allow_custom_amount: true,
		min_amount_cents: 0,
		sort_order: 3
	})
]);

/**
 * Builds a deterministic matching key for starter tier templates and existing tiers.
 *
 * @param {Record<string, any> | null | undefined} tier
 * @returns {string}
 */
export function buildMembershipTierTemplateKey(tier) {
	const name = String(tier?.name ?? '')
		.trim()
		.slice(0, 120)
		.toLowerCase();
	const hasRecurringRates =
		(tier?.monthly_amount_cents !== null && tier?.monthly_amount_cents !== undefined) ||
		(tier?.annual_amount_cents !== null && tier?.annual_amount_cents !== undefined) ||
		tier?.allow_custom_amount === true;
	const billingType = tier?.billing_type || (hasRecurringRates ? 'recurring' : 'one_time');
	const intervalUnit = billingType === 'recurring' ? tier?.interval_unit || 'month' : '';
	const intervalCount = billingType === 'recurring' ? String(tier?.interval_count || 1) : '';
	return [name, billingType, intervalUnit, intervalCount].join('::');
}
