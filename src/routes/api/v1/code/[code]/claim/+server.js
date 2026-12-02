import { json } from '@sveltejs/kit';
import { claimBraceletForUser, isValidRoadIdCode } from '#lib/server/roadIdProfile';
import { enforceRateLimit } from '#lib/server/security';
import { resolveVerifiedSession } from '#lib/server/session';
import {
	createRequestSupabaseClient,
	createServiceSupabaseClient
} from '#lib/server/supabaseClient';

export async function POST(event) {
	const { accessToken, user } = await resolveVerifiedSession(event.cookies);
	if (!accessToken || !user?.id) {
		return json({ error: 'Authentication required.' }, { status: 401 });
	}

	const limited = enforceRateLimit(event, {
		name: 'road-id-code-claim',
		limit: 20,
		windowMs: 15 * 60 * 1000,
		key: user.id
	});
	if (limited) return limited;

	const code = event.params.code || '';
	if (!isValidRoadIdCode(code)) {
		return json({ error: 'Invalid bracelet code.' }, { status: 400 });
	}

	const queryTargets = event.url?.searchParams
		? [
				event.url.searchParams.get('user_id'),
				event.url.searchParams.get('profile_id'),
				event.url.searchParams.get('claimant_user_id')
			]
		: [];
	if (queryTargets.some((candidate) => candidate !== null && candidate !== user.id)) {
		return json(
			{ error: 'You can only claim bracelet codes for your own profile.' },
			{ status: 403 }
		);
	}
	if (event.request) {
		const rawBody = await event.request
			.clone()
			.text()
			.catch(() => '');
		if (rawBody.trim()) {
			let body = null;
			try {
				body = JSON.parse(rawBody);
			} catch {
				return json({ error: 'Invalid request body.' }, { status: 400 });
			}
			if (!body || typeof body !== 'object' || Array.isArray(body)) {
				return json({ error: 'Invalid request body.' }, { status: 400 });
			}
			const foreignBodyTarget = [body.user_id, body.profile_id, body.claimant_user_id].find(
				(candidate) => candidate !== undefined && candidate !== null && candidate !== user.id
			);
			if (foreignBodyTarget !== undefined) {
				return json(
					{ error: 'You can only claim bracelet codes for your own profile.' },
					{ status: 403 }
				);
			}
		}
	}

	const serviceSupabase = createServiceSupabaseClient();
	const userSupabase = createRequestSupabaseClient(accessToken);

	const result = await claimBraceletForUser({
		serviceSupabase,
		userSupabase,
		userId: user.id,
		code,
		seedFullName:
			typeof user.user_metadata?.full_name === 'string'
				? user.user_metadata.full_name.trim().slice(0, 200)
				: null
	});

	if (!result.ok) {
		return json({ error: result.error }, { status: result.status || 400 });
	}

	return json({
		code: result.code,
		claimed: true,
		redirectTo: `/profile?claimed=${encodeURIComponent(result.code)}#safety`
	});
}
