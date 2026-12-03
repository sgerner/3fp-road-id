import { json } from '@sveltejs/kit';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient';
import { resolveVerifiedSession } from '#lib/server/session';
import { enforceRateLimit, readJsonBody } from '#lib/server/security';
import { redeemGroupOwnerInvite } from '#lib/server/groupOwnerInvites';
import { invalidateGroupSnapshotCache } from '#lib/server/groupSnapshots';

// Atomically redeems a durable, single-use co-owner capability issued to an
// existing group manager.
export async function POST(event) {
	const limited = enforceRateLimit(event, {
		name: 'group-owner-invite-redeem',
		limit: 5,
		windowMs: 60 * 60 * 1000
	});
	if (limited) return limited;

	try {
		const parsedBody = await readJsonBody(event.request, { maxBytes: 8 * 1024 });
		if (!parsedBody.ok) {
			return json({ error: parsedBody.error }, { status: parsedBody.status });
		}
		const inviteToken =
			parsedBody.value && typeof parsedBody.value === 'object' && !Array.isArray(parsedBody.value)
				? parsedBody.value.inviteToken
				: '';
		if (typeof inviteToken !== 'string' || !inviteToken.trim()) {
			return json(
				{ error: 'Invitation is invalid or expired.', code: 'invalid_token', canRenew: false },
				{ status: 403 }
			);
		}

		const { user } = await resolveVerifiedSession(event.cookies);
		if (!user?.id || !user.email) {
			return json({ error: 'Not authenticated' }, { status: 401 });
		}
		const serviceSupabase = createServiceSupabaseClient();
		if (!serviceSupabase) {
			return json({ error: 'Owner invitations are temporarily unavailable.' }, { status: 503 });
		}
		const slug = String(event.params.slug || '').trim();

		// Resolve group
		const { data: group, error: ge } = await serviceSupabase
			.from('groups')
			.select('id, slug, name')
			.eq('slug', slug)
			.maybeSingle();
		if (ge || !group) {
			return json({ error: 'Group not found' }, { status: 404 });
		}

		const redemption = await redeemGroupOwnerInvite({
			serviceSupabase,
			group,
			user: { id: user.id, email: user.email },
			inviteToken: inviteToken.trim()
		});
		if (!redemption.ok) {
			return json(redemption.body, { status: redemption.status });
		}

		invalidateGroupSnapshotCache({ groupId: group.id, slug: group.slug });
		return json({ ok: true, slug: group.slug });
	} catch (e) {
		console.error('Add owner error', e);
		return json({ error: 'Unexpected error' }, { status: 500 });
	}
}
