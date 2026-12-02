import * as env from '$app/env/private';
import {
	callInstagramApi,
	callMetaApi,
	parseMetaJsonResponse,
	requireMetaAppCredentials
} from '#lib/server/social/meta/client';
import {
	normalizeConnectedAccountSummary,
	normalizeMetaScopes
} from '#lib/server/social/meta/normalize';
import { cleanSocialText } from '#lib/server/social/types';

const FACEBOOK_OAUTH_BASE = 'https://www.facebook.com';
const INSTAGRAM_OAUTH_BASE = 'https://www.instagram.com';
const INSTAGRAM_OAUTH_TOKEN_ENDPOINT = 'https://api.instagram.com/oauth/access_token';
const INSTAGRAM_GRAPH_HOST = 'https://graph.instagram.com';
const OAUTH_DEFAULT_VERSION = 'v21.0';
const OAUTH_CALLBACK_URI = 'https://3fp.org/api/groups/social/callback';

const FACEBOOK_SCOPES = [
	'pages_show_list',
	'pages_read_engagement',
	'pages_manage_engagement',
	'pages_manage_posts',
	'pages_manage_metadata',
	'pages_read_user_content'
];

const INSTAGRAM_SCOPES = [
	'instagram_business_basic',
	'instagram_business_manage_messages',
	'instagram_business_manage_comments',
	'instagram_business_content_publish',
	'instagram_business_manage_insights'
];

function resolveMetaOAuthVersion() {
	return (
		cleanSocialText(env.META_OAUTH_VERSION || env.META_GRAPH_API_VERSION, 32) ||
		OAUTH_DEFAULT_VERSION
	);
}

function resolveProviderAppCredentials(provider) {
	const normalized = cleanSocialText(provider, 40).toLowerCase();
	if (normalized === 'instagram') {
		const appId =
			cleanSocialText(env.META_INSTAGRAM_APP_ID, 200) || cleanSocialText(env.META_APP_ID, 200);
		const appSecret =
			cleanSocialText(env.META_INSTAGRAM_APP_SECRET, 400) ||
			cleanSocialText(env.META_APP_SECRET, 400);
		if (!appId || !appSecret) {
			throw new Error(
				'META_INSTAGRAM_APP_ID/META_INSTAGRAM_APP_SECRET (or META_APP_ID/META_APP_SECRET fallback) must be configured.'
			);
		}
		return { appId, appSecret };
	}
	return requireMetaAppCredentials();
}

export function resolveMetaOAuthRedirectUri(url, provider = 'facebook') {
	void url;
	void provider;
	return OAUTH_CALLBACK_URI;
}

export function getMetaOAuthScopes(provider) {
	const normalized = cleanSocialText(provider, 40).toLowerCase();
	if (normalized === 'instagram') return INSTAGRAM_SCOPES;
	return FACEBOOK_SCOPES;
}

export function buildMetaOAuthAuthorizeUrl({ provider, state, redirectUri }) {
	const normalizedProvider = cleanSocialText(provider, 40).toLowerCase();
	const { appId } = resolveProviderAppCredentials(normalizedProvider);
	const scopes = getMetaOAuthScopes(provider);
	const params = new URLSearchParams({
		client_id: appId,
		redirect_uri: redirectUri,
		state: cleanSocialText(state, 300),
		response_type: 'code',
		scope: scopes.join(',')
	});
	if (normalizedProvider === 'instagram') {
		params.set('force_reauth', 'true');
		return `${INSTAGRAM_OAUTH_BASE}/oauth/authorize?${params.toString()}`;
	}
	return `${FACEBOOK_OAUTH_BASE}/${resolveMetaOAuthVersion()}/dialog/oauth?${params.toString()}`;
}

async function callMetaOauthEndpoint(provider, params) {
	const normalizedProvider = cleanSocialText(provider, 40).toLowerCase();
	const { appId, appSecret } = resolveProviderAppCredentials(normalizedProvider);
	/** @type {Response} */
	let response;

	if (normalizedProvider === 'instagram') {
		const form = new URLSearchParams({
			client_id: appId,
			client_secret: appSecret,
			...params
		});
		response = await fetch(INSTAGRAM_OAUTH_TOKEN_ENDPOINT, {
			method: 'POST',
			redirect: 'error',
			headers: {
				Accept: 'application/json',
				'Content-Type': 'application/x-www-form-urlencoded'
			},
			body: form.toString(),
			signal: AbortSignal.timeout(30_000)
		});
	} else {
		const query = new URLSearchParams({
			client_id: appId,
			client_secret: appSecret,
			...params
		});
		response = await fetch(
			`https://graph.facebook.com/${resolveMetaOAuthVersion()}/oauth/access_token?${query.toString()}`,
			{
				method: 'GET',
				redirect: 'error',
				headers: { Accept: 'application/json' },
				signal: AbortSignal.timeout(30_000)
			}
		);
	}

	return parseMetaJsonResponse(response, {
		failurePrefix: 'Meta OAuth exchange failed',
		emptyPayload: {},
		attachErrorMetadata: false
	});
}

export async function exchangeMetaCodeForToken({ provider = 'facebook', code, redirectUri }) {
	const normalizedProvider = cleanSocialText(provider, 40).toLowerCase();
	const params =
		normalizedProvider === 'instagram'
			? {
					grant_type: 'authorization_code',
					redirect_uri: redirectUri,
					code: cleanSocialText(code, 2000)
				}
			: {
					redirect_uri: redirectUri,
					code: cleanSocialText(code, 2000)
				};
	const payload = await callMetaOauthEndpoint(normalizedProvider, params);
	return {
		accessToken: cleanSocialText(payload?.access_token, 5000),
		tokenType: cleanSocialText(payload?.token_type, 80) || 'bearer',
		expiresIn: Number(payload?.expires_in || 0) || null,
		userId: cleanSocialText(payload?.user_id || payload?.id, 120) || null
	};
}

export async function exchangeForLongLivedMetaToken(accessToken, { provider = 'facebook' } = {}) {
	const normalizedProvider = cleanSocialText(provider, 40).toLowerCase();
	const shortToken = cleanSocialText(accessToken, 5000);
	if (!shortToken) throw new Error('Meta access token is required.');
	/** @type {any} */
	let payload = null;
	if (normalizedProvider === 'instagram') {
		const { appSecret } = resolveProviderAppCredentials('instagram');
		const query = new URLSearchParams({
			grant_type: 'ig_exchange_token',
			client_secret: appSecret,
			access_token: shortToken
		});
		const response = await fetch(`${INSTAGRAM_GRAPH_HOST}/access_token?${query.toString()}`, {
			method: 'GET',
			redirect: 'error',
			headers: { Accept: 'application/json' },
			signal: AbortSignal.timeout(30_000)
		});
		payload = await parseMetaJsonResponse(response, {
			failurePrefix: 'Meta OAuth exchange failed',
			emptyPayload: null,
			attachErrorMetadata: false
		});
	} else {
		payload = await callMetaOauthEndpoint('facebook', {
			grant_type: 'fb_exchange_token',
			fb_exchange_token: shortToken
		});
	}
	return {
		accessToken: cleanSocialText(payload?.access_token, 5000) || shortToken,
		tokenType: cleanSocialText(payload?.token_type, 80) || 'bearer',
		expiresIn: Number(payload?.expires_in || 0) || null
	};
}

export async function refreshLongLivedInstagramToken(accessToken) {
	const token = cleanSocialText(accessToken, 5000);
	if (!token) throw new Error('Instagram access token is required.');
	const query = new URLSearchParams({
		grant_type: 'ig_refresh_token',
		access_token: token
	});
	const response = await fetch(`${INSTAGRAM_GRAPH_HOST}/refresh_access_token?${query.toString()}`, {
		method: 'GET',
		redirect: 'error',
		headers: { Accept: 'application/json' },
		signal: AbortSignal.timeout(30_000)
	});
	const payload = await parseMetaJsonResponse(response, {
		failurePrefix: 'Instagram token refresh failed',
		emptyPayload: null,
		attachErrorMetadata: false
	});
	return {
		accessToken: cleanSocialText(payload?.access_token, 5000) || token,
		expiresIn: Number(payload?.expires_in || 0) || null
	};
}

export async function fetchMetaUserProfile(userAccessToken) {
	const profile = await callMetaApi({
		path: '/me',
		accessToken: userAccessToken,
		query: { fields: 'id,name' }
	});
	return {
		id: cleanSocialText(profile?.id, 120) || null,
		name: cleanSocialText(profile?.name, 240) || null
	};
}

export async function fetchInstagramLoginProfile(userAccessToken) {
	const profile = await callInstagramApi({
		path: '/me',
		accessToken: userAccessToken,
		query: { fields: 'user_id,username,name' }
	});
	return {
		id: cleanSocialText(profile?.id || profile?.user_id, 120) || null,
		userId: cleanSocialText(profile?.user_id || profile?.id, 120) || null,
		name: cleanSocialText(profile?.name, 240) || null,
		username: cleanSocialText(profile?.username, 120) || null
	};
}

export async function fetchManagedFacebookPages(userAccessToken) {
	const response = await callMetaApi({
		path: '/me/accounts',
		accessToken: userAccessToken,
		query: {
			fields: 'id,name,access_token,instagram_business_account{id,username}',
			limit: 50
		}
	});
	return Array.isArray(response?.data) ? response.data : [];
}

/**
 * @param {{ userAccessToken?: string, scopes?: string[] }} [options]
 */
export async function listFacebookConnectionOptions({ userAccessToken, scopes = [] } = {}) {
	const userProfile = await fetchMetaUserProfile(userAccessToken);
	const pages = await fetchManagedFacebookPages(userAccessToken);
	return pages
		.map((page) => ({
			option_id: cleanSocialText(page?.id, 120),
			label: cleanSocialText(page?.name, 240) || 'Facebook Page',
			description: 'Facebook Page',
			account: normalizeConnectedAccountSummary(
				{
					meta_user_id: userProfile.id,
					meta_page_id: cleanSocialText(page?.id, 120) || null,
					account_name: cleanSocialText(page?.name, 240) || 'Facebook Page',
					token_expires_at: null,
					scopes,
					metadata: {
						meta_user_name: userProfile.name,
						connected_via: 'facebook_page'
					}
				},
				'facebook'
			)
		}))
		.filter((entry) => entry.option_id);
}

/**
 * @param {{ userAccessToken?: string, scopes?: string[] }} [options]
 */
export async function listInstagramConnectionOptions({ userAccessToken, scopes = [] } = {}) {
	const profile = await fetchInstagramLoginProfile(userAccessToken);
	const igAccountId = cleanSocialText(profile?.id || profile?.userId, 120);
	if (!igAccountId) return [];

	const username = cleanSocialText(profile?.username, 120) || null;
	const accountName = cleanSocialText(profile?.name, 240) || username || 'Instagram account';
	return [
		{
			option_id: igAccountId,
			label: username ? `@${username}` : accountName,
			description: 'Instagram professional account',
			account: normalizeConnectedAccountSummary(
				{
					meta_user_id: igAccountId,
					meta_page_id: null,
					meta_instagram_account_id: igAccountId,
					account_name: accountName,
					username,
					token_expires_at: null,
					scopes,
					metadata: {
						meta_user_name: cleanSocialText(profile?.name, 240) || null,
						connected_via: 'instagram_login'
					}
				},
				'instagram'
			)
		}
	];
}

export async function resolveMetaConnectionFromOption({ provider, option, accessToken }) {
	if (!option || typeof option !== 'object') {
		throw new Error('Invalid connection option selected.');
	}
	const account = option.account || {};
	const normalizedProvider = cleanSocialText(provider, 40).toLowerCase();
	if (normalizedProvider === 'instagram' && !account.meta_instagram_account_id) {
		throw new Error('Selected option does not include an Instagram professional account.');
	}
	if (normalizedProvider === 'facebook' && !account.meta_page_id) {
		throw new Error('Selected option does not include a Facebook Page.');
	}
	let resolvedToken = accessToken;
	if (normalizedProvider === 'facebook') {
		const selectedPageId =
			cleanSocialText(account?.meta_page_id, 120) || cleanSocialText(option?.option_id, 120);
		if (selectedPageId) {
			const pages = await fetchManagedFacebookPages(accessToken).catch(() => []);
			const selectedPage = pages.find(
				(entry) => cleanSocialText(entry?.id, 120) === selectedPageId
			);
			const pageAccessToken = cleanSocialText(selectedPage?.access_token, 5000);
			if (pageAccessToken) resolvedToken = pageAccessToken;
		}
	}
	return {
		...account,
		accessToken: resolvedToken
	};
}

export function computeTokenExpiryFromSeconds(expiresInSeconds) {
	const seconds = Number(expiresInSeconds);
	if (!Number.isFinite(seconds) || seconds <= 0) return null;
	return new Date(Date.now() + seconds * 1000).toISOString();
}

export function normalizeGrantedScopes(scopeStringOrList) {
	return normalizeMetaScopes(scopeStringOrList);
}
