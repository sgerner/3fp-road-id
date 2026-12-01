import { json } from '@sveltejs/kit';
import { updateDonationPaymentIntent } from '#lib/server/donations.js';
import { enforceRateLimit, readJsonBody } from '#lib/server/security.js';

function createRequestDisconnectSignal(event) {
	const controller = new AbortController();
	/** @type {Array<() => void>} */
	const cleanups = [];
	const triggerAbort = () => {
		if (!controller.signal.aborted) {
			controller.abort();
		}
	};

	const requestSignal = event?.request?.signal;
	if (requestSignal?.aborted) {
		triggerAbort();
	} else if (requestSignal) {
		requestSignal.addEventListener('abort', triggerAbort, { once: true });
		cleanups.push(() => requestSignal.removeEventListener('abort', triggerAbort));
	}

	const nodeReq = event?.platform?.req;
	if (nodeReq?.destroyed && !nodeReq?.complete) {
		triggerAbort();
	} else if (typeof nodeReq?.once === 'function') {
		const onReqAborted = () => triggerAbort();
		nodeReq.once('aborted', onReqAborted);
		cleanups.push(() => nodeReq.off?.('aborted', onReqAborted));
	}

	const nodeRes = event?.platform?.res;
	if (nodeRes?.destroyed && !nodeRes?.writableEnded) {
		triggerAbort();
	} else if (typeof nodeRes?.once === 'function') {
		const onResClose = () => {
			if (!nodeRes.writableEnded) {
				triggerAbort();
			}
		};
		nodeRes.once('close', onResClose);
		cleanups.push(() => nodeRes.off?.('close', onResClose));
	}

	return {
		signal: controller.signal,
		cleanup() {
			for (const fn of cleanups) {
				fn();
			}
		}
	};
}

export function _createUpdateDonationPaymentIntentPost({
	supabaseClient = /** @type {any} */ (null),
	stripeClient = /** @type {any} */ (null)
} = {}) {
	return async (event) => {
		const limited = enforceRateLimit(event, {
			name: 'donation-payment-update',
			limit: 30,
			windowMs: 10 * 60 * 1000
		});
		if (limited) return limited;
		const parsedBody = await readJsonBody(event.request, { maxBytes: 16 * 1024 });
		if (!parsedBody.ok) return json({ error: parsedBody.error }, { status: parsedBody.status });
		const payload = parsedBody.value;
		if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
			return json({ error: 'Invalid JSON payload.' }, { status: 400 });
		}

		const disconnect = createRequestDisconnectSignal(event);
		try {
			const result = await updateDonationPaymentIntent({
				paymentIntentId: payload?.paymentIntentId,
				clientSecret: payload?.clientSecret,
				revision: payload?.revision,
				amount: payload?.amount,
				donorName: payload?.donorName,
				donorEmail: payload?.donorEmail,
				donorMessage: payload?.donorMessage,
				requestAnonymity: payload?.requestAnonymity === true,
				signal: disconnect.signal,
				supabaseClient,
				stripeClient
			});

			if (!result?.ok) {
				return json(
					{ error: result?.error || 'Failed to update payment intent.' },
					{ status: result?.status || 400 }
				);
			}

			return json({
				ok: true,
				amountCents: result.amountCents,
				revision: result.revision
			});
		} catch (error) {
			console.error('Donation payment intent update error', error);
			return json({ error: 'Failed to update payment intent.' }, { status: 500 });
		} finally {
			disconnect.cleanup();
		}
	};
}

export const POST = _createUpdateDonationPaymentIntentPost();
