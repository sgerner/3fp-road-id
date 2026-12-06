import { json } from '@sveltejs/kit';
import { getCronSecretVerifier } from '#lib/server/activities';
import {
	reconcileLegacyDuplicateDomainCheckoutOrders,
	recoverStaleDomainOrders
} from '#lib/server/groupSiteDomains';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient';
import { getDomainConfigForProject, verifyMicrositeProjectDomain } from '#lib/server/vercelDomains';

export const config = { maxDuration: 60 };

/**
 * @param {any} value
 */
function cleanText(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

/**
 * @param {any} param0
 */
function derivePolledStatus({ domainRow, verification, config, verifyError, configError }) {
	const isVerified = verification?.verified === true;
	const isConfigured = config?.misconfigured === false;
	if (isVerified && isConfigured) {
		return {
			status: 'active',
			errorMessage: ''
		};
	}

	if (verification || config) {
		const isRegisteredDomain = cleanText(domainRow?.source) === 'registered';
		return {
			status: isRegisteredDomain ? 'provisioning' : 'pending_dns',
			errorMessage: ''
		};
	}

	const reasons = [verifyError, configError].filter(Boolean);
	return {
		status: 'failed',
		errorMessage: reasons.join(' | ') || 'Unable to verify domain DNS ownership.'
	};
}

/**
 * @param {any} request
 */
async function verifyCronRequest(request) {
	const providedSecret =
		request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ||
		request.headers.get('x-cron-secret') ||
		request.headers.get('x-vercel-secret') ||
		'';
	if (!providedSecret) return false;
	return getCronSecretVerifier('domain_status_poll', providedSecret);
}

/**
 * @param {any} serviceSupabase
 * @param {any} domainRow
 */
async function pollDomainStatus(serviceSupabase, domainRow) {
	const domain = cleanText(domainRow?.domain).toLowerCase();
	if (!domain) throw new Error('Domain is missing.');

	const verifyOptions = {
		groupId: domainRow?.group_id || null,
		verification: Array.isArray(domainRow?.verification) ? domainRow.verification : []
	};
	const verifyResult = await Promise.allSettled([
		verifyMicrositeProjectDomain(domain, verifyOptions)
	]).then((items) => items[0]);
	const verification = verifyResult.status === 'fulfilled' ? verifyResult.value : null;
	const configResult = await Promise.allSettled([
		getDomainConfigForProject(domain, {
			...verifyOptions,
			...(verification ? { verified: verification.verified === true } : {})
		})
	]).then((items) => items[0]);

	const config = configResult.status === 'fulfilled' ? configResult.value : null;
	const verifyError =
		verifyResult.status === 'rejected' ? cleanText(verifyResult.reason?.message) : '';
	const configError =
		configResult.status === 'rejected' ? cleanText(configResult.reason?.message) : '';

	const next = derivePolledStatus({
		domainRow,
		verification,
		config,
		verifyError,
		configError
	});

	/** @type {any} */
	const updates = {
		status: next.status,
		vercel_verified: next.status === 'active',
		last_error: next.status === 'failed' ? next.errorMessage : null,
		updated_at: new Date().toISOString()
	};

	if (verification) {
		updates.verification = Array.isArray(verification.verification)
			? verification.verification
			: [];
	}
	if (config) {
		updates.dns_config = config;
	}

	const { error: updateError } = await serviceSupabase
		.from('group_site_domains')
		.update(updates)
		.eq('id', domainRow.id);
	if (updateError) throw updateError;

	if (cleanText(domainRow.status) !== next.status) {
		await serviceSupabase.from('group_site_domain_events').insert({
			group_id: domainRow.group_id || null,
			domain_id: domainRow.id,
			provider: 'system',
			event_type: 'domain_status_polled',
			payload: {
				domain,
				previous_status: domainRow.status,
				next_status: next.status
			}
		});
	}

	return {
		domain,
		previousStatus: domainRow.status,
		status: next.status
	};
}

/**
 * @param {any} event
 */
async function handleCron(event) {
	const authorized = await verifyCronRequest(event.request);
	if (!authorized) {
		return json({ error: 'Unauthorized cron request' }, { status: 401 });
	}

	const serviceSupabase = createServiceSupabaseClient();
	if (!serviceSupabase) {
		return json({ error: 'SUPABASE_SERVICE_ROLE_KEY is not configured.' }, { status: 500 });
	}

	const legacyDuplicateReconciliation = await reconcileLegacyDuplicateDomainCheckoutOrders({
		serviceSupabase,
		fetch: event.fetch
	}).catch((error) => ({
		scanned: 0,
		groupsInspected: 0,
		paidFinalized: 0,
		refunded: 0,
		cancelled: 0,
		skippedInFlight: 0,
		failed: 1,
		error: cleanText(error?.message) || 'Unable to reconcile duplicate domain checkout orders.',
		results: []
	}));

	const orderRecovery = await recoverStaleDomainOrders({
		serviceSupabase,
		fetch: event.fetch
	}).catch((error) => ({
		processed: 0,
		recovered: 0,
		refunded: 0,
		pending: 0,
		failed: 1,
		error: cleanText(error?.message) || 'Unable to sweep stale domain orders.',
		results: []
	}));

	const { data: domains, error: fetchError } = await serviceSupabase
		.from('group_site_domains')
		.select('id,group_id,domain,source,status,verification,updated_at')
		.neq('status', 'active')
		.order('updated_at', { ascending: true });
	if (fetchError) {
		return json(
			{
				error: fetchError.message || 'Unable to load domains for polling.',
				legacyDuplicateReconciliation,
				orderRecovery
			},
			{ status: 500 }
		);
	}

	/** @type {any} */
	const summary = {
		polled: 0,
		active: 0,
		provisioning: 0,
		pending_dns: 0,
		failed: 0,
		results: [],
		legacyDuplicateReconciliation,
		orderRecovery
	};

	for (const domainRow of Array.isArray(domains) ? domains : []) {
		try {
			const result = await pollDomainStatus(serviceSupabase, domainRow);
			summary.polled += 1;
			if (result.status === 'active') summary.active += 1;
			else if (result.status === 'provisioning') summary.provisioning += 1;
			else if (result.status === 'pending_dns') summary.pending_dns += 1;
			else if (result.status === 'failed') summary.failed += 1;
			summary.results.push({
				domain: result.domain,
				previous_status: result.previousStatus,
				status: result.status
			});
		} catch (error) {
			const message = cleanText(error?.message) || 'Unable to poll domain status.';
			await serviceSupabase
				.from('group_site_domains')
				.update({
					status: 'failed',
					last_error: message,
					updated_at: new Date().toISOString()
				})
				.eq('id', domainRow.id)
				.catch(() => null);
			summary.polled += 1;
			summary.failed += 1;
			summary.results.push({
				domain: cleanText(domainRow?.domain).toLowerCase(),
				previous_status: domainRow?.status || null,
				status: 'failed',
				error: message
			});
		}
	}

	return json({
		ok: true,
		selection: 'status != active',
		...summary
	});
}

export const GET = handleCron;
export const POST = handleCron;
