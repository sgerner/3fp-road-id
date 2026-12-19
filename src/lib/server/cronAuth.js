import { getCronSecretVerifier } from '#lib/server/activities';

const cronFirst = ['x-cron-secret', 'authorization'];
const emailHeaders = [...cronFirst, 'x-vercel-secret'];
const authorizationFirst = ['authorization', 'x-cron-secret', 'x-vercel-secret'];
const vercelCronHeaders = ['authorization', 'x-cron-secret', 'x-vercel-cron-secret'];

const headersByJob = {
	group_update_emails: cronFirst,
	ride_emails: cronFirst,
	sms_dispatch: cronFirst,
	membership_emails: emailHeaders,
	volunteer_emails: emailHeaders,
	domain_status_poll: authorizationFirst,
	rides_import_weeklyrides: authorizationFirst,
	social_publish: authorizationFirst,
	storage_media_dedupe: authorizationFirst,
	domain_renewals: vercelCronHeaders,
	group_accounting_sync: vercelCronHeaders,
	merch_sync_printful: vercelCronHeaders
};

// Select exactly one credential. A failed verification must never fall through to another header.
export function readCronSecret(request, job) {
	if (!Object.hasOwn(headersByJob, job)) return '';
	for (const header of headersByJob[job]) {
		let value = request.headers.get(header);
		if (!value) continue;
		if (job === 'domain_renewals') value = value.trim();
		if (header === 'authorization') value = value.replace(/^Bearer\s+/i, '');
		if (value) return value;
	}
	return '';
}

export async function verifyCronRequest(request, job) {
	const secret = readCronSecret(request, job);
	return secret ? getCronSecretVerifier(job, secret) : false;
}
