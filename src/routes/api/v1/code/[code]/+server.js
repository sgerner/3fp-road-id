import { json } from '@sveltejs/kit';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient';
import { enforceRateLimit } from '#lib/server/security';
import { resolveVerifiedSession } from '#lib/server/session';
import { lookupRoadIdCode, ROAD_ID_CODE_PATTERN } from '#lib/server/roadId';

export async function GET(event) {
	const limited = enforceRateLimit(event, {
		name: 'road-id-code-lookup',
		limit: 120,
		windowMs: 60 * 1000
	});
	if (limited) return limited;

	const { code } = event.params;
	if (!ROAD_ID_CODE_PATTERN.test(code || '')) {
		return json(
			{ error: 'Profile not found.' },
			{ status: 404, headers: { 'cache-control': 'no-store' } }
		);
	}
	const supabase = createServiceSupabaseClient();

	if (!supabase) {
		return json(
			{ error: 'Service client is unavailable.' },
			{ status: 500, headers: { 'cache-control': 'no-store' } }
		);
	}

	const result = await lookupRoadIdCode({
		serviceSupabase: supabase,
		rawCode: code,
		resolveViewerUserId: async () => {
			const { user } = await resolveVerifiedSession(event.cookies);
			return user?.id ?? null;
		}
	});

	if (!result.ok) {
		return json(
			{ error: result.error },
			{ status: result.status, headers: { 'cache-control': 'no-store' } }
		);
	}

	return json({
		code: result.code,
		profile: result.profile
	});
}
