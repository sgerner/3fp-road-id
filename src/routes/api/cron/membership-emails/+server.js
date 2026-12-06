import { json } from '@sveltejs/kit';
import * as env from '$app/env/private';
import { getCronSecretVerifier } from '#lib/server/activities';
import { processScheduledMembershipEmails } from '#lib/server/memberships';
import { timingSafeStringEqual } from '#lib/server/security';

const NO_STORE_HEADERS = { 'cache-control': 'no-store' };

async function enforceCronSecret(request) {
	const headerSecret =
		request.headers.get('x-cron-secret') ||
		request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ||
		request.headers.get('x-vercel-secret') ||
		'';
	if (!headerSecret) {
		return json({ error: 'Unauthorized cron request' }, { status: 401, headers: NO_STORE_HEADERS });
	}

	const verifiedByDb = await getCronSecretVerifier('membership_emails', headerSecret);
	if (verifiedByDb) return null;

	const envSecret =
		env.CRON_SECRET || env.MEMBERSHIP_EMAIL_CRON_SECRET || env.VERCEL_CRON_SECRET || null;
	if (envSecret && timingSafeStringEqual(headerSecret, envSecret)) {
		return null;
	}

	return json({ error: 'Unauthorized cron request' }, { status: 401, headers: NO_STORE_HEADERS });
}

export async function POST({ request, fetch, url }) {
	const unauthorized = await enforceCronSecret(request);
	if (unauthorized) return unauthorized;

	const maxCampaignsRaw = Number.parseInt(url?.searchParams?.get('limit') || '25', 10);
	const maxCampaigns =
		Number.isFinite(maxCampaignsRaw) && maxCampaignsRaw > 0 ? Math.min(maxCampaignsRaw, 200) : 25;

	try {
		const result = await processScheduledMembershipEmails({
			fetchImpl: fetch,
			maxCampaigns,
			now: new Date()
		});
		return json({ ok: true, ...result }, { headers: NO_STORE_HEADERS });
	} catch (error) {
		console.error('Unable to process scheduled membership emails', error);
		return json(
			{ error: error?.message || 'Unable to process scheduled membership emails.' },
			{ status: 500, headers: NO_STORE_HEADERS }
		);
	}
}

export const GET = POST;
