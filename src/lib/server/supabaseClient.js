import { createClient } from '@supabase/supabase-js';
import * as env from '$app/env/private';
import { PUBLIC_SUPABASE_ANON_KEY, PUBLIC_SUPABASE_URL } from '$app/env/public';
import { createInternalSupabaseFetch } from './supabaseInternalUrl.js';

const baseOptions = {
	auth: {
		persistSession: false,
		autoRefreshToken: false
	},
	global: {
		headers: {}
	}
};

export function createRequestSupabaseClient(accessToken) {
	const customFetch = createInternalSupabaseFetch({
		publicUrl: PUBLIC_SUPABASE_URL,
		internalUrl: env.SUPABASE_URL
	});
	const options = {
		...baseOptions,
		global: {
			...baseOptions.global,
			headers: { ...baseOptions.global.headers },
			...(customFetch ? { fetch: customFetch } : {})
		}
	};

	if (accessToken) {
		options.global.headers['Authorization'] = `Bearer ${accessToken}`;
	}

	return createClient(PUBLIC_SUPABASE_URL, PUBLIC_SUPABASE_ANON_KEY, options);
}

let cachedServiceClient = null;
let cachedServiceKey = null;
let cachedInternalUrl = null;

export function createServiceSupabaseClient() {
	const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY || null;
	const internalUrl = String(env.SUPABASE_URL || '').trim();

	if (!serviceKey) {
		return null;
	}

	if (cachedServiceClient && cachedServiceKey === serviceKey && cachedInternalUrl === internalUrl) {
		return cachedServiceClient;
	}

	const customFetch = createInternalSupabaseFetch({
		publicUrl: PUBLIC_SUPABASE_URL,
		internalUrl
	});
	cachedServiceClient = createClient(PUBLIC_SUPABASE_URL, serviceKey, {
		...baseOptions,
		global: {
			...baseOptions.global,
			headers: { ...baseOptions.global.headers },
			...(customFetch ? { fetch: customFetch } : {})
		}
	});
	cachedServiceKey = serviceKey;
	cachedInternalUrl = internalUrl;

	return cachedServiceClient;
}
