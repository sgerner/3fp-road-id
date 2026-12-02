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
	const nodeRes = event?.platform?.res;
	if (nodeReq?.readableAborted || (nodeReq?.destroyed && !nodeReq?.complete)) {
		triggerAbort();
	} else if (typeof nodeReq?.once === 'function') {
		const onReqAborted = () => triggerAbort();
		const onReqClose = () => {
			if (nodeReq.readableAborted) {
				triggerAbort();
			}
		};
		nodeReq.once('aborted', onReqAborted);
		nodeReq.once('close', onReqClose);
		cleanups.push(() => {
			nodeReq.off?.('aborted', onReqAborted);
			nodeReq.off?.('close', onReqClose);
		});
	}

	const nodeSocket = nodeReq?.socket;
	if (nodeSocket?.destroyed && !nodeRes?.writableEnded) {
		triggerAbort();
	} else if (typeof nodeSocket?.once === 'function') {
		const onSocketClose = () => {
			if (!nodeRes?.writableEnded) {
				triggerAbort();
			}
		};
		nodeSocket.once('close', onSocketClose);
		cleanups.push(() => nodeSocket.off?.('close', onSocketClose));
	}

	if ((nodeRes?.destroyed || nodeRes?.closed) && !nodeRes?.writableEnded) {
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

/**
 * @param {Request} request
 * @param {AbortSignal} signal
 */
function readUpdateBodyOrAbort(request, signal) {
	if (signal.aborted) {
		return Promise.resolve(null);
	}
	return new Promise((resolveBody, rejectBody) => {
		const onAbort = () => resolveBody(null);
		signal.addEventListener('abort', onAbort, { once: true });
		readJsonBody(request, { maxBytes: 16 * 1024 }).then(
			(parsed) => {
				signal.removeEventListener('abort', onAbort);
				resolveBody(parsed);
			},
			(error) => {
				signal.removeEventListener('abort', onAbort);
				rejectBody(error);
			}
		);
	});
}

export function _createUpdateDonationPaymentIntentPost({
	supabaseClient = /** @type {any} */ (null),
	stripeClient = /** @type {any} */ (null),
	leaseSeconds = /** @type {number | undefined} */ (undefined),
	leaseWaitTimeoutMs = /** @type {number | undefined} */ (undefined)
} = {}) {
	return async (event) => {
		const limited = enforceRateLimit(event, {
			name: 'donation-payment-update',
			limit: 30,
			windowMs: 10 * 60 * 1000
		});
		if (limited) return limited;

		const disconnect = createRequestDisconnectSignal(event);
		try {
			const parsedBody = await readUpdateBodyOrAbort(event.request, disconnect.signal);
			if (!parsedBody || disconnect.signal.aborted) {
				return json({ error: 'Payment update canceled.' }, { status: 499 });
			}
			if (!parsedBody.ok) return json({ error: parsedBody.error }, { status: parsedBody.status });
			const payload = parsedBody.value;
			if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
				return json({ error: 'Invalid JSON payload.' }, { status: 400 });
			}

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
				stripeClient,
				leaseSeconds,
				leaseWaitTimeoutMs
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
