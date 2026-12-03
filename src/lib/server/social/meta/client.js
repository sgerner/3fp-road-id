import * as env from '$app/env/private';
import { normalizeMetaError } from '#lib/server/social/meta/normalize';
import { cleanSocialText } from '#lib/server/social/types';

const DEFAULT_META_GRAPH_VERSION = 'v25.0';
const FACEBOOK_GRAPH_HOST = 'https://graph.facebook.com';
const INSTAGRAM_GRAPH_HOST = 'https://graph.instagram.com';
const META_API_TIMEOUT_MS = 30_000;

function buildGraphBaseUrl() {
	const version = cleanSocialText(env.META_GRAPH_API_VERSION, 32) || DEFAULT_META_GRAPH_VERSION;
	return `${FACEBOOK_GRAPH_HOST}/${version}`;
}

function buildInstagramGraphBaseUrl() {
	const version = cleanSocialText(env.META_GRAPH_API_VERSION, 32) || DEFAULT_META_GRAPH_VERSION;
	return `${INSTAGRAM_GRAPH_HOST}/${version}`;
}

function normalizePath(path) {
	const cleaned = cleanSocialText(path, 1000);
	if (!cleaned) return '';
	return cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
}

/**
 * Parse a Meta HTTP response body as JSON (falling back to `{ raw }` on
 * non-JSON text) and throw a normalized `Error` when `!response.ok`.
 *
 * @param {Response} response
 * @param {{
 *   failurePrefix?: string,
 *   emptyPayload?: any,
 *   attachErrorMetadata?: boolean
 * }} [options]
 * @returns {Promise<any>}
 */
export async function parseMetaJsonResponse(
	response,
	{
		failurePrefix = 'Meta API request failed',
		emptyPayload = null,
		attachErrorMetadata = false
	} = {}
) {
	const raw = await response.text();
	/** @type {any} */
	let parsed = null;
	if (raw) {
		try {
			parsed = JSON.parse(raw);
		} catch {
			parsed = { raw };
		}
	}
	if (!response.ok) {
		const prefix = cleanSocialText(failurePrefix, 200) || 'Meta API request failed';
		const error = /** @type {Error & { status?: number, payload?: any }} */ (
			new Error(normalizeMetaError(parsed, `${prefix} (${response.status}).`))
		);
		if (attachErrorMetadata) {
			error.status = response.status;
			error.payload = parsed ?? emptyPayload;
		}
		throw error;
	}
	return parsed ?? emptyPayload;
}

/**
 * @typedef {Object} MetaApiCallOptions
 * @property {string} [baseUrl]
 * @property {string} [path]
 * @property {string} [method]
 * @property {string | null} [accessToken]
 * @property {Record<string, any>} [query]
 * @property {any} [body]
 * @property {number} [timeoutMs]
 */

/** @param {MetaApiCallOptions} [options] */
export async function callMetaApi({
	path,
	method = 'GET',
	accessToken,
	query = {},
	body = null,
	timeoutMs = META_API_TIMEOUT_MS
} = {}) {
	return callGraphApi({
		baseUrl: buildGraphBaseUrl(),
		path,
		method,
		accessToken,
		query,
		body,
		timeoutMs
	});
}

/** @param {MetaApiCallOptions} [options] */
export async function callInstagramApi({
	path,
	method = 'GET',
	accessToken,
	query = {},
	body = null,
	timeoutMs = META_API_TIMEOUT_MS
} = {}) {
	return callGraphApi({
		baseUrl: buildInstagramGraphBaseUrl(),
		path,
		method,
		accessToken,
		query,
		body,
		timeoutMs
	});
}

/** @param {MetaApiCallOptions} [options] */
async function callGraphApi({
	baseUrl,
	path,
	method = 'GET',
	accessToken,
	query = {},
	body = null,
	timeoutMs = META_API_TIMEOUT_MS
} = {}) {
	const token = cleanSocialText(accessToken, 5000);
	if (!token) throw new Error('Meta access token is required.');
	const normalizedPath = normalizePath(path);
	if (!normalizedPath) throw new Error('Meta API path is required.');

	const params = new URLSearchParams();
	for (const [key, value] of Object.entries(query || {})) {
		if (value === null || value === undefined) continue;
		params.set(key, String(value));
	}
	params.set('access_token', token);

	const url = `${baseUrl}${normalizedPath}?${params.toString()}`;
	const response = await fetch(url, {
		method,
		redirect: 'error',
		headers: {
			Accept: 'application/json',
			...(body ? { 'Content-Type': 'application/json' } : {})
		},
		body: body ? JSON.stringify(body) : undefined,
		signal: AbortSignal.timeout(timeoutMs)
	});

	return parseMetaJsonResponse(response, {
		failurePrefix: 'Meta API request failed',
		emptyPayload: null,
		attachErrorMetadata: true
	});
}

/**
 * Resolve a Page-scoped access token from `/me/accounts` for a connected
 * Facebook Page, returning `''` when missing or unavailable.
 *
 * @param {{ pageId?: any, accessToken?: any }} [options]
 * @param {{ callMetaApi?: typeof callMetaApi }} [dependencies]
 * @returns {Promise<string>}
 */
export async function resolveFacebookPageAccessToken(
	{ pageId, accessToken } = {},
	dependencies = {}
) {
	const normalizedPageId = cleanSocialText(pageId, 120);
	const token = cleanSocialText(accessToken, 5000);
	if (!normalizedPageId || !token) return '';
	const callMetaApiFn = dependencies.callMetaApi ?? callMetaApi;
	try {
		const payload = await callMetaApiFn({
			path: '/me/accounts',
			accessToken: token,
			query: {
				fields: 'id,access_token',
				limit: 50
			}
		});
		const pages = Array.isArray(payload?.data) ? payload.data : [];
		const selected = pages.find((entry) => cleanSocialText(entry?.id, 120) === normalizedPageId);
		return cleanSocialText(selected?.access_token, 5000);
	} catch {
		return '';
	}
}

export function requireMetaAppCredentials() {
	const appId = cleanSocialText(env.META_APP_ID, 200);
	const appSecret = cleanSocialText(env.META_APP_SECRET, 400);
	if (!appId || !appSecret) {
		throw new Error('META_APP_ID and META_APP_SECRET must be configured.');
	}
	return { appId, appSecret };
}
