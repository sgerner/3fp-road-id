export const VOLUNTEER_DELIVERY_STALE_MS = 15 * 60 * 1000;

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function parseDeliveryTimestamp(value) {
	if (typeof value !== 'string' || !value.trim()) return null;
	const time = Date.parse(value);
	return Number.isNaN(time) ? null : time;
}

/**
 * Claims a `(template_id, volunteer_signup_id)` delivery slot in
 * `public.volunteer_event_email_deliveries` so neither manual scheduled sends
 * nor `/api/cron/volunteer-emails` resend to a recipient who already received
 * the template (including across a reload after a `last_sent_at` write failure).
 *
 * @param {any} supabase
 * @param {string} templateId
 * @param {string} volunteerSignupId
 * @param {string} recipientEmail
 * @param {{ now?: Date, staleMs?: number }} [options]
 * @returns {Promise<{ id: string | null, state: 'claimed' | 'sent' | 'pending', sentAt?: string | null }>}
 */
export async function claimVolunteerEmailDelivery(
	supabase,
	templateId,
	volunteerSignupId,
	recipientEmail,
	options = {}
) {
	const now = options.now instanceof Date ? options.now : new Date();
	const staleMs =
		typeof options.staleMs === 'number' && Number.isFinite(options.staleMs) && options.staleMs > 0
			? options.staleMs
			: VOLUNTEER_DELIVERY_STALE_MS;
	const nowIso = now.toISOString();

	const { data: inserted, error: insertError } = await supabase
		.from('volunteer_event_email_deliveries')
		.insert({
			template_id: templateId,
			volunteer_signup_id: volunteerSignupId,
			recipient_email: recipientEmail,
			send_state: 'sending',
			updated_at: nowIso
		})
		.select('id')
		.maybeSingle();

	if (!insertError && inserted?.id) {
		return { id: String(inserted.id), state: 'claimed' };
	}
	if (insertError?.code !== '23505') {
		throw insertError || new Error('Unable to reserve volunteer email delivery.');
	}

	const { data: existing, error: existingError } = await supabase
		.from('volunteer_event_email_deliveries')
		.select('id,send_state,sent_at,updated_at')
		.eq('template_id', templateId)
		.eq('volunteer_signup_id', volunteerSignupId)
		.maybeSingle();
	if (existingError) throw existingError;
	if (!existing) return { id: null, state: 'pending' };
	if (existing.send_state === 'sent') {
		return {
			id: String(existing.id),
			state: 'sent',
			sentAt: existing.sent_at ?? null
		};
	}
	if (existing.send_state === 'sending') {
		const updatedAt = parseDeliveryTimestamp(existing.updated_at);
		if (updatedAt !== null && now.getTime() - updatedAt < staleMs) {
			return { id: String(existing.id), state: 'pending' };
		}
	}

	const reclaim = supabase
		.from('volunteer_event_email_deliveries')
		.update({
			recipient_email: recipientEmail,
			send_state: 'sending',
			sent_at: null,
			error_text: null,
			updated_at: nowIso
		})
		.eq('id', existing.id);
	const reclaimQuery =
		existing.send_state === 'sending'
			? reclaim
					.eq('send_state', 'sending')
					.lte('updated_at', new Date(now.getTime() - staleMs).toISOString())
			: reclaim.eq('send_state', 'failed');
	const { data: reclaimed, error: reclaimError } = await reclaimQuery.select('id').maybeSingle();
	if (reclaimError) throw reclaimError;
	return reclaimed?.id
		? { id: String(reclaimed.id), state: 'claimed' }
		: { id: String(existing.id), state: 'pending' };
}

/**
 * Updates a claimed row in `public.volunteer_event_email_deliveries`.
 *
 * @param {any} supabase
 * @param {string} deliveryId
 * @param {{ send_state: 'sending' | 'sent' | 'failed', sent_at?: string | null, error_text?: string | null }} updates
 * @param {{ now?: Date }} [options]
 */
export async function updateVolunteerEmailDelivery(supabase, deliveryId, updates, options = {}) {
	const now = options.now instanceof Date ? options.now : new Date();
	const { error } = await supabase
		.from('volunteer_event_email_deliveries')
		.update({ ...updates, updated_at: now.toISOString() })
		.eq('id', deliveryId);
	if (error) throw error;
}
