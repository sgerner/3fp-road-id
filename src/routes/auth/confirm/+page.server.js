import { extractGroupConfirmationContext } from '#lib/groups/ownerInviteHint';
import {
	resolveOwnerInviteTtlMinutes,
	verifyOwnerInviteEnvelope
} from '#lib/server/groupOwnerInvites';
import {
	createRequestSupabaseClient,
	createServiceSupabaseClient
} from '#lib/server/supabaseClient';

export const load = async ({ url }) => {
	const ownerInviteTtlMinutes = resolveOwnerInviteTtlMinutes();
	const returnTo = url.searchParams.get('return_to') || '';
	const initialContext = extractGroupConfirmationContext(returnTo, {
		defaultTtlMinutes: ownerInviteTtlMinutes
	});
	if (!initialContext.groupSlug) {
		return { contextGroup: null, ownerInviteTtlMinutes, ownerInviteTerminalCode: null };
	}

	/** @type {{ slug: string, name: string } | null} */
	let contextGroup = null;
	/** @type {'invite_consumed' | 'invite_revoked' | 'invite_superseded' | null} */
	let ownerInviteTerminalCode = null;

	try {
		const publicSupabase = createRequestSupabaseClient(null);
		const { data: group } = await publicSupabase
			.from('groups')
			.select('id, slug, name')
			.eq('slug', initialContext.groupSlug)
			.maybeSingle();
		if (group?.slug) {
			contextGroup = {
				slug: String(group.slug),
				name: String(group.name || '').trim()
			};
		}

		if (
			initialContext.mode === 'owner_invite' &&
			initialContext.ownerInviteToken &&
			initialContext.invitedEmail
		) {
			const envelope = verifyOwnerInviteEnvelope(initialContext.ownerInviteToken, {
				...(group?.id ? { groupId: String(group.id) } : {}),
				groupSlug: initialContext.groupSlug,
				userEmail: initialContext.invitedEmail
			});
			const serviceSupabase = envelope.ok ? createServiceSupabaseClient() : null;
			if (envelope.ok && serviceSupabase) {
				const { data: inviteRow } = await serviceSupabase
					.from('group_owner_invites')
					.select('consumed_at, revoked_at, active_nonce')
					.eq('id', envelope.inviteId)
					.maybeSingle();
				if (inviteRow?.revoked_at) {
					ownerInviteTerminalCode = 'invite_revoked';
				} else if (inviteRow?.consumed_at) {
					ownerInviteTerminalCode = 'invite_consumed';
				} else if (
					typeof inviteRow?.active_nonce === 'string' &&
					inviteRow.active_nonce !== envelope.nonce
				) {
					ownerInviteTerminalCode = 'invite_superseded';
				}
			}
		}
	} catch {
		// Non-fatal: client falls back to signed payload hint or API error codes.
	}

	return { contextGroup, ownerInviteTtlMinutes, ownerInviteTerminalCode };
};
