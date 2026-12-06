import assert from 'node:assert/strict';
import test from 'node:test';
import Stripe from 'stripe';
import { isCiEnvironment } from '../../../scripts/test-db.mjs';

/** @type {string} */
const target = /** @type {any} */ (process.env.ACCOUNTING_TEST_WEBHOOK_URL);
/** @type {string} */
const secret = /** @type {any} */ (process.env.ACCOUNTING_TEST_WEBHOOK_SECRET);
/** @type {string} */
const connectSecret = /** @type {any} */ (process.env.ACCOUNTING_TEST_CONNECT_WEBHOOK_SECRET);

test(
	'signed Financial Connections completion reaches accounting handling instead of the ignored-event path',
	{
		skip: !isCiEnvironment() && !target?.trim() && !secret?.trim() && !connectSecret?.trim()
	},
	async () => {
		const trimmedTarget = target?.trim() || '';
		const trimmedSecret = secret?.trim() || '';
		const trimmedConnectSecret = connectSecret?.trim() || '';
		assert.ok(
			trimmedTarget && trimmedSecret && trimmedConnectSecret,
			'ACCOUNTING_TEST_WEBHOOK_URL, ACCOUNTING_TEST_WEBHOOK_SECRET, and ACCOUNTING_TEST_CONNECT_WEBHOOK_SECRET must all be set.'
		);
		assert.notEqual(
			trimmedSecret,
			trimmedConnectSecret,
			'ACCOUNTING_TEST_WEBHOOK_SECRET and ACCOUNTING_TEST_CONNECT_WEBHOOK_SECRET must be distinct.'
		);
		const url = new URL(trimmedTarget);
		assert.ok(
			['localhost', '127.0.0.1', '[::1]'].includes(url.hostname),
			'Webhook smoke tests must use a local development server.'
		);
		const payload = JSON.stringify({
			id: 'evt_accounting_refresh_local_probe',
			object: 'event',
			type: 'financial_connections.account.refreshed_transactions',
			livemode: true,
			data: {
				object: {
					id: 'fca_accounting_local_probe_not_linked',
					transaction_refresh: {
						id: 'fctxnr_local_probe',
						status: 'succeeded',
						last_attempted_at: Math.floor(Date.now() / 1000)
					}
				}
			}
		});
		const signature = Stripe.webhooks.generateTestHeaderString({
			payload,
			secret: trimmedSecret
		});
		const result = await fetch(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'stripe-signature': signature },
			body: payload
		});
		assert.equal(result.status, 200);
		const body = await result.json();
		assert.equal(body.received, true);
		assert.equal(
			body.ignored,
			undefined,
			'The refresh handler must run even when no tenant matches this harmless probe.'
		);

		const connectPayload = JSON.stringify({
			id: 'evt_accounting_refresh_connect_probe',
			object: 'event',
			account: 'acct_accounting_local_probe',
			type: 'financial_connections.account.refreshed_transactions',
			livemode: false,
			data: {
				object: {
					id: 'fca_accounting_connect_probe_not_linked',
					transaction_refresh: {
						id: 'fctxnr_connect_probe',
						status: 'succeeded',
						last_attempted_at: Math.floor(Date.now() / 1000)
					}
				}
			}
		});
		const connectSignature = Stripe.webhooks.generateTestHeaderString({
			payload: connectPayload,
			secret: trimmedConnectSecret
		});
		const connectResult = await fetch(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'stripe-signature': connectSignature },
			body: connectPayload
		});
		assert.equal(connectResult.status, 200);
		const connectBody = await connectResult.json();
		assert.equal(connectBody.received, true);
		assert.equal(
			connectBody.ignored,
			undefined,
			'Events signed with STRIPE_CONNECT_WEBHOOK_SECRET must verify via fallback and reach accounting handling.'
		);

		const rejected = await fetch(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'stripe-signature': signature },
			body: payload + ' '
		});
		assert.equal(rejected.status, 400, 'Changing the signed payload must be rejected.');

		const rejectedConnect = await fetch(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'stripe-signature': connectSignature },
			body: connectPayload + ' '
		});
		assert.equal(
			rejectedConnect.status,
			400,
			'Changing a Connect-signed payload must be rejected.'
		);
	}
);
