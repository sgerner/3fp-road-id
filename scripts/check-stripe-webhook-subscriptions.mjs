#!/usr/bin/env node
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import Stripe from 'stripe';

export const REQUIRED_MERCH_REFUND_WEBHOOK_EVENTS = Object.freeze([
	'refund.created',
	'refund.updated',
	'refund.failed',
	'charge.refund.updated',
	'charge.refunded'
]);

const WEBHOOK_ENDPOINT_PAGE_SIZE = 100;
const WEBHOOK_ENDPOINT_MAX_PAGES = 50;

/**
 * Normalizes a webhook URL so minor trailing-slash differences do not cause false mismatches.
 *
 * @param {string} rawUrl
 * @returns {string}
 */
export function normalizeWebhookUrl(rawUrl) {
	const trimmed = String(rawUrl || '').trim();
	if (!trimmed) return '';
	try {
		const parsed = new URL(trimmed);
		parsed.hash = '';
		const cleanPath = parsed.pathname.replace(/\/+$/, '') || '/';
		return `${parsed.origin.toLowerCase()}${cleanPath}${parsed.search}`;
	} catch {
		return trimmed.replace(/\/+$/, '');
	}
}

/**
 * Lists every Stripe `webhookEndpoint` across all pages without exposing any signing secrets.
 *
 * @param {{ webhookEndpoints: { list: (params: { limit: number, starting_after?: string }) => Promise<{ data?: any[], has_more?: boolean }> } }} stripe
 * @returns {Promise<any[]>}
 */
export async function listAllStripeWebhookEndpoints(stripe) {
	/** @type {any[]} */
	const endpoints = [];
	/** @type {string | undefined} */
	let startingAfter = undefined;

	for (let page = 0; page < WEBHOOK_ENDPOINT_MAX_PAGES; page += 1) {
		const response = await stripe.webhookEndpoints.list({
			limit: WEBHOOK_ENDPOINT_PAGE_SIZE,
			...(startingAfter ? { starting_after: startingAfter } : {})
		});
		const batch = Array.isArray(response?.data) ? response.data : [];
		if (!batch.length) {
			if (response?.has_more) {
				throw new Error('Stripe webhookEndpoints.list reported has_more with an empty page.');
			}
			return endpoints;
		}
		endpoints.push(...batch);
		if (!response?.has_more) {
			return endpoints;
		}
		const lastId = String(batch[batch.length - 1]?.id || '').trim();
		if (!lastId) {
			throw new Error('Stripe webhookEndpoints.list returned an entry without an id.');
		}
		startingAfter = lastId;
	}

	throw new Error('Exceeded maximum pagination depth while listing Stripe webhook endpoints.');
}

/**
 * Audits enabled Stripe webhook endpoints targeting `webhookUrl` to verify that both
 * platform (`application === null`) and Connect (`application !== null`, when required)
 * endpoints subscribe to every required merch refund event (or `'*'`).
 *
 * @param {{
 * 	endpoints: any[],
 * 	webhookUrl?: string,
 * 	requiredEvents?: readonly string[],
 * 	requirePlatform?: boolean,
 * 	requireConnect?: boolean
 * }} params
 */
export function auditStripeWebhookSubscriptions({
	endpoints,
	webhookUrl = 'https://3fp.org/api/stripe/webhook',
	requiredEvents = REQUIRED_MERCH_REFUND_WEBHOOK_EVENTS,
	requirePlatform = true,
	requireConnect = true
}) {
	const expectedUrl = normalizeWebhookUrl(webhookUrl);
	const matchedEndpoints = (Array.isArray(endpoints) ? endpoints : [])
		.filter((endpoint) => normalizeWebhookUrl(endpoint?.url || '') === expectedUrl)
		.map((endpoint) => {
			const enabledEvents = Array.isArray(endpoint?.enabled_events)
				? endpoint.enabled_events.map((ev) => String(ev || '').trim()).filter(Boolean)
				: [];
			const hasWildcard = enabledEvents.includes('*');
			const missingEvents = hasWildcard
				? []
				: requiredEvents.filter((eventName) => !enabledEvents.includes(eventName));
			const isConnect = Boolean(endpoint?.application);
			const isEnabled = String(endpoint?.status || '').toLowerCase() === 'enabled';
			return {
				id: String(endpoint?.id || ''),
				url: String(endpoint?.url || ''),
				status: String(endpoint?.status || 'unknown'),
				scope: isConnect ? 'connect' : 'platform',
				application: endpoint?.application ? String(endpoint.application) : null,
				hasWildcard,
				enabledEventsCount: enabledEvents.length,
				missingEvents,
				coversRequiredEvents: isEnabled && missingEvents.length === 0
			};
		});

	const platformEndpoints = matchedEndpoints.filter((endpoint) => endpoint.scope === 'platform');
	const connectEndpoints = matchedEndpoints.filter((endpoint) => endpoint.scope === 'connect');

	const platformCovered = platformEndpoints.some((endpoint) => endpoint.coversRequiredEvents);
	const connectCovered = connectEndpoints.some((endpoint) => endpoint.coversRequiredEvents);

	/** @type {string[]} */
	const issues = [];
	if (requirePlatform && !platformCovered) {
		if (!platformEndpoints.length) {
			issues.push(`No enabled platform Stripe webhook endpoint found for ${expectedUrl}.`);
		} else {
			for (const ep of platformEndpoints) {
				issues.push(
					`Platform webhook endpoint ${ep.id || '(unknown)'} (status=${ep.status}) is missing: ${ep.missingEvents.join(', ') || 'enabled status'}.`
				);
			}
		}
	}
	if (requireConnect && !connectCovered) {
		if (!connectEndpoints.length) {
			issues.push(
				`No enabled Connect Stripe webhook endpoint (listen to events on Connected accounts) found for ${expectedUrl}.`
			);
		} else {
			for (const ep of connectEndpoints) {
				issues.push(
					`Connect webhook endpoint ${ep.id || '(unknown)'} (application=${ep.application}, status=${ep.status}) is missing: ${ep.missingEvents.join(', ') || 'enabled status'}.`
				);
			}
		}
	}

	return {
		ok: issues.length === 0,
		webhookUrl: expectedUrl,
		requiredEvents: [...requiredEvents],
		platformCovered,
		connectCovered,
		matchedEndpoints,
		issues
	};
}

/**
 * @param {string[]} argv
 */
function parseCliArgs(argv) {
	let webhookUrl = '';
	let requirePlatform = true;
	let requireConnect = true;
	let jsonOutput = false;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--url' && argv[i + 1]) {
			webhookUrl = argv[i + 1];
			i += 1;
		} else if (arg.startsWith('--url=')) {
			webhookUrl = arg.slice('--url='.length);
		} else if (arg === '--no-require-connect') {
			requireConnect = false;
		} else if (arg === '--require-connect') {
			requireConnect = true;
		} else if (arg === '--no-require-platform') {
			requirePlatform = false;
		} else if (arg === '--json') {
			jsonOutput = true;
		}
	}

	const baseUrl = (process.env.PUBLIC_URL_BASE || 'https://3fp.org').trim().replace(/\/+$/, '');
	return {
		webhookUrl: webhookUrl || `${baseUrl}/api/stripe/webhook`,
		requirePlatform,
		requireConnect,
		jsonOutput
	};
}

async function main() {
	const args = parseCliArgs(process.argv.slice(2));
	const secretKey = String(process.env.STRIPE_SECRET_KEY || '').trim();
	if (!secretKey) {
		console.error(
			'Missing STRIPE_SECRET_KEY. Run on Farin or with production read-capable Stripe credentials to verify live webhook subscriptions.'
		);
		process.exit(2);
	}

	const stripe = new Stripe(secretKey);
	const endpoints = await listAllStripeWebhookEndpoints(stripe);
	const report = auditStripeWebhookSubscriptions({
		endpoints,
		webhookUrl: args.webhookUrl,
		requirePlatform: args.requirePlatform,
		requireConnect: args.requireConnect
	});

	if (args.jsonOutput) {
		console.log(JSON.stringify(report, null, 2));
	} else {
		console.log(`Stripe merch refund webhook audit for ${report.webhookUrl}`);
		console.log(`Required events: ${report.requiredEvents.join(', ')}`);
		for (const ep of report.matchedEndpoints) {
			const missingSummary = ep.missingEvents.length
				? `missing [${ep.missingEvents.join(', ')}]`
				: 'all required refund events enabled';
			console.log(
				`  - ${ep.id} (${ep.scope}${ep.application ? `:${ep.application}` : ''}, status=${ep.status}): ${missingSummary}`
			);
		}
		if (!report.matchedEndpoints.length) {
			console.log('  (no matching webhook endpoints found)');
		}
		if (!report.ok) {
			for (const issue of report.issues) {
				console.error(`ERROR: ${issue}`);
			}
		} else {
			console.log('OK: Platform and Connect merch refund webhook subscriptions verified.');
		}
	}

	if (!report.ok) {
		process.exit(1);
	}
}

const isDirectExecution = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectExecution) {
	main().catch((error) => {
		console.error(
			'Failed to verify Stripe webhook subscriptions:',
			error instanceof Error ? error.message : String(error)
		);
		process.exit(1);
	});
}
