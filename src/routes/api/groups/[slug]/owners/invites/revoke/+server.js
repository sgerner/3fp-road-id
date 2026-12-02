import { json } from '@sveltejs/kit';
import { requireGroupSiteManager } from '#lib/server/groupSiteAuth';
import { enforceRateLimit, readJsonBody } from '#lib/server/security';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(event) {
	const limited = enforceRateLimit(event, {
		name: 'group-owner-invite-revoke',
		limit: 30,
		windowMs: 60 * 60 * 1000
	});
	if (limited) return limited;

	try {
		const parsedBody = await readJsonBody(event.request, { maxBytes: 8 * 1024 });
		if (!parsedBody.ok) {
			return json({ error: parsedBody.error }, { status: parsedBody.status });
		}
		const body =
			parsedBody.value && typeof parsedBody.value === 'object' && !Array.isArray(parsedBody.value)
				? parsedBody.value
				: {};

		const rawInviteId = typeof body.invite_id === 'string' ? body.invite_id.trim() : '';
		const rawEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
		if (!rawInviteId && !rawEmail) {
			return json({ error: 'Provide invite_id or email to revoke.' }, { status: 400 });
		}
		if (rawInviteId && !UUID_PATTERN.test(rawInviteId)) {
			return json({ error: 'Invalid invite_id.' }, { status: 400 });
		}
		if (rawEmail && (rawEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail))) {
			return json({ error: 'Invalid email address.' }, { status: 400 });
		}

		const manager = await requireGroupSiteManager({
			cookies: event.cookies,
			groupSlug: String(event.params.slug || '').trim()
		});
		if (!manager.ok) {
			return json({ error: manager.error }, { status: manager.status });
		}

		if (typeof manager.serviceSupabase?.rpc !== 'function') {
			return json({ error: 'Owner invitations are temporarily unavailable.' }, { status: 503 });
		}

		const { data: revokedCount, error: revokeErr } = await manager.serviceSupabase.rpc(
			'revoke_group_owner_invite',
			{
				target_group_id: manager.group.id,
				actor_user_id: manager.userId,
				target_invite_id: rawInviteId || null,
				target_invited_email: rawEmail || null,
				revoke_reason: 'revoked_by_manager'
			}
		);
		if (revokeErr) {
			console.error('Owner invite revocation failed:', revokeErr);
			const isMissingSchema = ['PGRST202', 'PGRST205', '42883', '42P01'].includes(
				String(revokeErr.code || '')
			);
			const status = isMissingSchema ? 503 : 400;
			return json(
				{
					error:
						status === 503
							? 'Owner invitations are temporarily unavailable.'
							: 'Unable to revoke co-owner invitation.'
				},
				{ status }
			);
		}

		const count = Number(revokedCount || 0);
		if (rawInviteId && count === 0) {
			return json(
				{ error: 'Invitation is already used, revoked, or not found.', code: 'not_active' },
				{ status: 404 }
			);
		}

		return json({ ok: true, revokedCount: count });
	} catch (e) {
		console.error('Revoke owner invite error', e);
		return json({ error: 'Unexpected error' }, { status: 500 });
	}
}
