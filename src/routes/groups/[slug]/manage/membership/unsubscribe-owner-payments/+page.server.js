import { error, fail } from '@sveltejs/kit';
import {
	loadGroupOwnerPaymentEmailStatus,
	setGroupOwnerPaymentEmailsPreference
} from '#lib/server/memberships';

/**
 * @param {FormData | null} formData
 * @returns {boolean | null}
 */
function parseRequestedEnabledState(formData) {
	if (!formData) return null;
	const rawEnabled = formData.get('enabled');
	if (typeof rawEnabled === 'string') {
		const normalized = rawEnabled.trim().toLowerCase();
		if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
		if (['false', '0', 'no', 'off'].includes(normalized)) return false;
	}
	const rawIntent = formData.get('intent');
	if (typeof rawIntent === 'string') {
		const normalizedIntent = rawIntent.trim().toLowerCase();
		if (normalizedIntent === 'enable' || normalizedIntent === 'resubscribe') return true;
		if (normalizedIntent === 'disable' || normalizedIntent === 'unsubscribe') return false;
	}
	return null;
}

export async function load({ params, cookies, setHeaders }) {
	setHeaders({
		'cache-control': 'private, no-store',
		'referrer-policy': 'same-origin'
	});

	const result = await loadGroupOwnerPaymentEmailStatus({
		cookies,
		groupSlug: params.slug
	});
	if (!result.ok) {
		throw error(result.status, result.error);
	}
	return result.data;
}

async function toggleOwnerPayments({ params, cookies, request }) {
	const formData = await request?.formData?.().catch(() => null);
	const requestedEnabled = parseRequestedEnabledState(formData ?? null);

	const result = await setGroupOwnerPaymentEmailsPreference({
		cookies,
		groupSlug: params.slug,
		enabled: requestedEnabled
	});
	if (!result.ok) {
		return fail(result.status, { error: result.error });
	}
	return {
		updated: true,
		unsubscribed: result.data.unsubscribed,
		enabled: result.data.enabled,
		paymentEmailsEnabled: result.data.paymentEmailsEnabled
	};
}

export const actions = { default: toggleOwnerPayments };
