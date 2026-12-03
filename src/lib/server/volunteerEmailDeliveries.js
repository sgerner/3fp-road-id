export const VOLUNTEER_DELIVERY_STALE_MS = 15 * 60 * 1000;

const RECONCILIATION_JOURNAL_TTL_MS = 24 * 60 * 60 * 1000;
const RECONCILIATION_JOURNAL_MAX_ENTRIES = 5000;
const AMBIGUOUS_VOLUNTEER_DELIVERY_PREFIX = 'ambiguous_delivery:';

export const AMBIGUOUS_VOLUNTEER_DELIVERY_MESSAGE =
	'ambiguous_delivery: Delivery outcome could not be confirmed before claim expiration; automatic retry skipped to prevent duplicate email.';

/**
 * @typedef {{
 *   deliveryId: string,
 *   templateId: string,
 *   volunteerSignupId: string,
 *   recipientEmail: string,
 *   sentAt: string,
 *   recordedAtMs: number
 * }} VolunteerAcceptedDeliveryRecord
 */

/** @type {Map<string, VolunteerAcceptedDeliveryRecord>} */
const pendingAcceptedVolunteerDeliveries = new Map();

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
 * @param {unknown} templateId
 * @param {unknown} volunteerSignupId
 * @returns {string}
 */
function buildDeliveryCompositeKey(templateId, volunteerSignupId) {
	const normalizedTemplateId =
		typeof templateId === 'string' ? templateId.trim().toLowerCase() : '';
	const normalizedSignupId =
		typeof volunteerSignupId === 'string' ? volunteerSignupId.trim().toLowerCase() : '';
	if (!normalizedTemplateId || !normalizedSignupId) return '';
	return `${normalizedTemplateId}:${normalizedSignupId}`;
}

/**
 * @param {Map<string, VolunteerAcceptedDeliveryRecord>} journal
 * @param {number} nowMs
 */
function pruneReconciliationJournal(journal, nowMs) {
	for (const [key, entry] of journal.entries()) {
		if (
			typeof entry?.recordedAtMs === 'number' &&
			Number.isFinite(entry.recordedAtMs) &&
			nowMs - entry.recordedAtMs > RECONCILIATION_JOURNAL_TTL_MS
		) {
			journal.delete(key);
		}
	}
	while (journal.size > RECONCILIATION_JOURNAL_MAX_ENTRIES) {
		const oldestKey = journal.keys().next().value;
		if (!oldestKey) break;
		journal.delete(oldestKey);
	}
}

/**
 * Checks whether a stored `error_text` represents a fail-closed ambiguous delivery
 * outcome that must never be automatically reclaimed or resent.
 *
 * @param {unknown} errorText
 * @returns {boolean}
 */
export function isAmbiguousVolunteerDeliveryError(errorText) {
	return (
		typeof errorText === 'string' &&
		errorText.trim().toLowerCase().startsWith(AMBIGUOUS_VOLUNTEER_DELIVERY_PREFIX)
	);
}

/**
 * Reconciles a confirmed provider-accepted delivery entry from `journal` into
 * `public.volunteer_event_email_deliveries` without ever repeating a provider send.
 *
 * @param {any} supabase
 * @param {Map<string, VolunteerAcceptedDeliveryRecord>} journal
 * @param {string} compositeKey
 * @param {VolunteerAcceptedDeliveryRecord} confirmed
 * @param {string} nowIso
 * @returns {Promise<{ id: string, state: 'sent', sentAt: string, reconciled: boolean }>}
 */
async function reconcileConfirmedVolunteerDelivery(
	supabase,
	journal,
	compositeKey,
	confirmed,
	nowIso
) {
	try {
		const { data: updated, error: updateError } = await supabase
			.from('volunteer_event_email_deliveries')
			.update({
				send_state: 'sent',
				sent_at: confirmed.sentAt,
				error_text: null,
				updated_at: nowIso
			})
			.eq('id', confirmed.deliveryId)
			.select('id')
			.maybeSingle();

		if (!updateError && updated?.id) {
			journal.delete(compositeKey);
			return {
				id: String(updated.id),
				state: 'sent',
				sentAt: confirmed.sentAt,
				reconciled: true
			};
		}

		if (!updateError && !updated) {
			const { data: existing, error: existingError } = await supabase
				.from('volunteer_event_email_deliveries')
				.select('id,send_state,sent_at')
				.eq('template_id', confirmed.templateId)
				.eq('volunteer_signup_id', confirmed.volunteerSignupId)
				.maybeSingle();

			if (!existingError && existing?.id) {
				if (existing.send_state === 'sent') {
					journal.delete(compositeKey);
					return {
						id: String(existing.id),
						state: 'sent',
						sentAt: existing.sent_at ?? confirmed.sentAt,
						reconciled: true
					};
				}
				const { data: retried, error: retryError } = await supabase
					.from('volunteer_event_email_deliveries')
					.update({
						send_state: 'sent',
						sent_at: confirmed.sentAt,
						error_text: null,
						updated_at: nowIso
					})
					.eq('id', existing.id)
					.select('id')
					.maybeSingle();
				if (!retryError && retried?.id) {
					journal.delete(compositeKey);
					return {
						id: String(retried.id),
						state: 'sent',
						sentAt: confirmed.sentAt,
						reconciled: true
					};
				}
			}
		}
	} catch {
		// Retain the confirmed entry in journal and return 'sent' so the caller never resends.
	}

	return {
		id: confirmed.deliveryId,
		state: 'sent',
		sentAt: confirmed.sentAt,
		reconciled: false
	};
}

/**
 * Claims a `(template_id, volunteer_signup_id)` delivery slot in
 * `public.volunteer_event_email_deliveries`:
 * - Reconciles confirmed provider-accepted deliveries whose `sent` write failed before
 *   attempting any claim or reclaim.
 * - Fails closed (`state: 'ambiguous'`) when an unconfirmed `'sending'` claim expires past
 *   `staleMs` rather than reclaiming and risking a duplicate email.
 * - Reclaims `'failed'` rows only when they represent a confirmed pre-accept send failure.
 *
 * @param {any} supabase
 * @param {string} templateId
 * @param {string} volunteerSignupId
 * @param {string} recipientEmail
 * @param {{
 *   now?: Date,
 *   staleMs?: number,
 *   reconciliationJournal?: Map<string, VolunteerAcceptedDeliveryRecord>
 * }} [options]
 * @returns {Promise<{
 *   id: string | null,
 *   state: 'claimed' | 'sent' | 'pending' | 'ambiguous',
 *   sentAt?: string | null,
 *   reconciled?: boolean,
 *   errorText?: string | null
 * }>}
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
	const journal =
		options.reconciliationJournal instanceof Map
			? options.reconciliationJournal
			: pendingAcceptedVolunteerDeliveries;
	const nowIso = now.toISOString();
	const compositeKey = buildDeliveryCompositeKey(templateId, volunteerSignupId);
	const confirmedAccepted = compositeKey ? (journal.get(compositeKey) ?? null) : null;

	if (confirmedAccepted) {
		return reconcileConfirmedVolunteerDelivery(
			supabase,
			journal,
			compositeKey,
			confirmedAccepted,
			nowIso
		);
	}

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
		.select('id,send_state,sent_at,error_text,updated_at')
		.eq('template_id', templateId)
		.eq('volunteer_signup_id', volunteerSignupId)
		.maybeSingle();
	if (existingError) throw existingError;
	if (!existing) return { id: null, state: 'pending' };

	const lateAccepted = compositeKey ? (journal.get(compositeKey) ?? null) : null;
	if (lateAccepted) {
		return reconcileConfirmedVolunteerDelivery(
			supabase,
			journal,
			compositeKey,
			lateAccepted,
			nowIso
		);
	}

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

		let failClosedQuery = supabase
			.from('volunteer_event_email_deliveries')
			.update({
				send_state: 'failed',
				sent_at: null,
				error_text: AMBIGUOUS_VOLUNTEER_DELIVERY_MESSAGE,
				updated_at: nowIso
			})
			.eq('id', existing.id)
			.eq('send_state', 'sending');
		if (updatedAt !== null) {
			failClosedQuery = failClosedQuery.lte(
				'updated_at',
				new Date(now.getTime() - staleMs).toISOString()
			);
		}
		const { data: failedClosed, error: failClosedError } = await failClosedQuery
			.select('id')
			.maybeSingle();
		if (failClosedError) throw failClosedError;
		if (failedClosed?.id) {
			return {
				id: String(failedClosed.id),
				state: 'ambiguous',
				errorText: AMBIGUOUS_VOLUNTEER_DELIVERY_MESSAGE
			};
		}

		const { data: refreshed, error: refreshError } = await supabase
			.from('volunteer_event_email_deliveries')
			.select('id,send_state,sent_at,error_text')
			.eq('template_id', templateId)
			.eq('volunteer_signup_id', volunteerSignupId)
			.maybeSingle();
		if (refreshError) throw refreshError;
		if (refreshed?.send_state === 'sent') {
			return {
				id: String(refreshed.id),
				state: 'sent',
				sentAt: refreshed.sent_at ?? null
			};
		}
		if (
			refreshed?.send_state === 'failed' &&
			(refreshed.sent_at || isAmbiguousVolunteerDeliveryError(refreshed.error_text))
		) {
			return {
				id: String(refreshed.id),
				state: 'ambiguous',
				errorText: refreshed.error_text || AMBIGUOUS_VOLUNTEER_DELIVERY_MESSAGE
			};
		}
		return { id: String(existing.id), state: 'pending' };
	}

	if (existing.send_state === 'failed') {
		if (existing.sent_at || isAmbiguousVolunteerDeliveryError(existing.error_text)) {
			return {
				id: String(existing.id),
				state: 'ambiguous',
				errorText: existing.error_text || AMBIGUOUS_VOLUNTEER_DELIVERY_MESSAGE
			};
		}

		let reclaimQuery = supabase
			.from('volunteer_event_email_deliveries')
			.update({
				recipient_email: recipientEmail,
				send_state: 'sending',
				sent_at: null,
				error_text: null,
				updated_at: nowIso
			})
			.eq('id', existing.id)
			.eq('send_state', 'failed');
		if (typeof existing.error_text === 'string') {
			reclaimQuery = reclaimQuery.eq('error_text', existing.error_text);
		}
		const { data: reclaimed, error: reclaimError } = await reclaimQuery.select('id').maybeSingle();
		if (reclaimError) throw reclaimError;
		return reclaimed?.id
			? { id: String(reclaimed.id), state: 'claimed' }
			: { id: String(existing.id), state: 'pending' };
	}

	return {
		id: String(existing.id),
		state: 'ambiguous',
		errorText: AMBIGUOUS_VOLUNTEER_DELIVERY_MESSAGE
	};
}

/**
 * Records a provider-accepted scheduled volunteer email delivery in the reconciliation
 * journal and persists `send_state = 'sent'` with an immediate retry so a post-accept
 * write failure can be reconciled on subsequent manual or cron attempts without resending.
 *
 * @param {any} supabase
 * @param {{
 *   id: string,
 *   templateId: string,
 *   volunteerSignupId: string,
 *   recipientEmail?: string
 * }} delivery
 * @param {{
 *   now?: Date,
 *   sentAt?: string,
 *   reconciliationJournal?: Map<string, VolunteerAcceptedDeliveryRecord>
 * }} [options]
 * @returns {Promise<{ ok: boolean, sentAt: string, error: unknown }>}
 */
export async function finalizeAcceptedVolunteerEmailDelivery(supabase, delivery, options = {}) {
	const now = options.now instanceof Date ? options.now : new Date();
	const sentAtIso =
		typeof options.sentAt === 'string' && options.sentAt.trim()
			? options.sentAt.trim()
			: now.toISOString();
	const journal =
		options.reconciliationJournal instanceof Map
			? options.reconciliationJournal
			: pendingAcceptedVolunteerDeliveries;
	const compositeKey = buildDeliveryCompositeKey(delivery.templateId, delivery.volunteerSignupId);

	if (compositeKey) {
		pruneReconciliationJournal(journal, now.getTime());
		journal.set(compositeKey, {
			deliveryId: String(delivery.id),
			templateId: String(delivery.templateId),
			volunteerSignupId: String(delivery.volunteerSignupId),
			recipientEmail: typeof delivery.recipientEmail === 'string' ? delivery.recipientEmail : '',
			sentAt: sentAtIso,
			recordedAtMs: now.getTime()
		});
	}

	/** @type {unknown} */
	let lastError = null;
	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			const { data: updated, error } = await supabase
				.from('volunteer_event_email_deliveries')
				.update({
					send_state: 'sent',
					sent_at: sentAtIso,
					error_text: null,
					updated_at: sentAtIso
				})
				.eq('id', delivery.id)
				.select('id')
				.maybeSingle();

			if (!error && updated?.id) {
				if (compositeKey) journal.delete(compositeKey);
				return { ok: true, sentAt: sentAtIso, error: null };
			}

			if (!error && !updated) {
				const { data: existing, error: readError } = await supabase
					.from('volunteer_event_email_deliveries')
					.select('id,send_state,sent_at')
					.eq('template_id', delivery.templateId)
					.eq('volunteer_signup_id', delivery.volunteerSignupId)
					.maybeSingle();
				if (!readError && existing?.send_state === 'sent') {
					if (compositeKey) journal.delete(compositeKey);
					return { ok: true, sentAt: existing.sent_at ?? sentAtIso, error: null };
				}
				lastError =
					readError ||
					new Error('Volunteer email delivery row was not found when recording sent state.');
				continue;
			}

			lastError = error;
		} catch (caughtError) {
			lastError = caughtError;
		}
	}

	return {
		ok: false,
		sentAt: sentAtIso,
		error: lastError || new Error('Unable to record sent volunteer email delivery.')
	};
}

/**
 * Records a pre-accept provider send failure on a `'sending'` claim so a retry can
 * reclaim it without ever overwriting a `'sent'` or fail-closed ambiguous row.
 *
 * @param {any} supabase
 * @param {string} deliveryId
 * @param {string} errorMessage
 * @param {{ now?: Date }} [options]
 */
export async function recordFailedVolunteerEmailDelivery(
	supabase,
	deliveryId,
	errorMessage,
	options = {}
) {
	const now = options.now instanceof Date ? options.now : new Date();
	const trimmed = typeof errorMessage === 'string' ? errorMessage.trim() : '';
	const normalizedMessage = isAmbiguousVolunteerDeliveryError(trimmed)
		? `send_failed: ${trimmed}`
		: trimmed || 'send_failed';
	const { error } = await supabase
		.from('volunteer_event_email_deliveries')
		.update({
			send_state: 'failed',
			sent_at: null,
			error_text: normalizedMessage.slice(0, 2000),
			updated_at: now.toISOString()
		})
		.eq('id', deliveryId)
		.eq('send_state', 'sending');
	if (error) throw error;
}
