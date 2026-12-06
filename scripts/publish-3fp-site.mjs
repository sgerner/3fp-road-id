import { readFile } from 'node:fs/promises';
import { text } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { serializeGroupSiteConfig } from '../src/lib/microsites/config.js';
import { buildThreeFeetPleaseSite } from '../src/lib/microsites/threeFeetPlease.js';
import { createInternalSupabaseFetch } from '../src/lib/server/supabaseInternalUrl.js';

/**
 * @param {unknown} rawValue
 */
export function normalizeEnvValue(rawValue) {
	const trimmed = String(rawValue ?? '').trim();
	if (!trimmed) return '';
	const quote = trimmed[0];
	if (quote === '"' || quote === "'") {
		for (let i = 1; i < trimmed.length; i += 1) {
			if (quote === '"' && trimmed[i] === '\\') {
				i += 1;
				continue;
			}
			if (trimmed[i] === quote) {
				const trailing = trimmed.slice(i + 1).trim();
				if (!trailing || trailing.startsWith('#')) {
					const inner = trimmed.slice(1, i);
					return quote === '"' ? inner.replace(/\\(["\\])/g, '$1') : inner;
				}
				break;
			}
		}
	}
	const commentIndex = trimmed.indexOf('#');
	if (commentIndex >= 0) {
		return trimmed.slice(0, commentIndex).trim();
	}
	return trimmed;
}

/**
 * @param {string} source
 * @param {string} key
 */
export function readEnvValue(source, key) {
	const targetKey = String(key ?? '').trim();
	if (!targetKey) return '';
	const escapedKey = targetKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const linePattern = new RegExp(`^(?:export\\s+)?${escapedKey}\\s*[:=]\\s*(.*)$`);
	let resolved = '';
	for (const rawLine of String(source ?? '').split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith('#')) continue;
		const match = trimmed.match(linePattern);
		if (match) {
			resolved = normalizeEnvValue(match[1]);
		}
	}
	return resolved;
}

/**
 * @param {Record<string, string | undefined> | null | undefined} env
 * @param {string} key
 */
function readProcessEnvValue(env, key) {
	if (!env || typeof env !== 'object') return '';
	if (Object.hasOwn(env, key)) {
		return normalizeEnvValue(env[key]);
	}
	for (const [rawKey, rawValue] of Object.entries(env)) {
		if (rawKey.trim().replace(/^export\s+/, '') === key) {
			return normalizeEnvValue(rawValue);
		}
	}
	return '';
}

/**
 * @param {unknown} rawValue
 */
function stripOuterQuotes(rawValue) {
	const trimmed = String(rawValue ?? '').trim();
	if (
		trimmed.length >= 2 &&
		((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
			(trimmed.startsWith("'") && trimmed.endsWith("'")))
	) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

/**
 * @param {string[]} [argv]
 */
export function parsePublishThreeFeetPleaseArgs(argv = []) {
	/** @type {string[]} */
	const envFiles = [];
	let allowMissingGroup = false;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--') {
			continue;
		} else if (arg === '--allow-missing-group') {
			allowMissingGroup = true;
		} else if (arg === '--env-file' && argv[i + 1]) {
			envFiles.push(argv[i + 1]);
			i += 1;
		} else if (arg.startsWith('--env-file=')) {
			const target = arg.slice('--env-file='.length);
			if (target) envFiles.push(target);
		}
	}
	return { envFiles, allowMissingGroup };
}

/**
 * @param {string | URL} target
 * @param {NodeJS.ReadableStream | AsyncIterable<string | Uint8Array>} [stdin]
 */
async function readEnvSource(target, stdin = process.stdin) {
	if (target === '-') {
		return text(stdin);
	}
	try {
		return await readFile(target, 'utf8');
	} catch (error) {
		if (error?.code === 'ENOENT') return '';
		throw error;
	}
}

/**
 * @param {{
 *   supabase?: any;
 *   supabaseUrl?: string;
 *   internalSupabaseUrl?: string;
 *   serviceRoleKey?: string;
 *   allowMissingGroup?: boolean;
 *   fetch?: typeof fetch;
 * }} [options]
 */
export async function publishThreeFeetPleaseSite({
	supabase = null,
	supabaseUrl = '',
	internalSupabaseUrl = '',
	serviceRoleKey = '',
	allowMissingGroup = false,
	fetch: baseFetch = fetch
} = {}) {
	const client =
		supabase ||
		(() => {
			const normalizedPublicUrl = stripOuterQuotes(supabaseUrl);
			const normalizedInternalUrl = stripOuterQuotes(internalSupabaseUrl);
			const normalizedServiceRoleKey = stripOuterQuotes(serviceRoleKey);
			if (!normalizedPublicUrl || !normalizedServiceRoleKey) {
				throw new Error('PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.');
			}
			const customFetch = createInternalSupabaseFetch({
				publicUrl: normalizedPublicUrl,
				internalUrl: normalizedInternalUrl,
				baseFetch
			});
			const effectiveFetch = customFetch || (baseFetch !== fetch ? baseFetch : undefined);
			return createClient(normalizedPublicUrl, normalizedServiceRoleKey, {
				auth: { persistSession: false, autoRefreshToken: false },
				global: {
					headers: {},
					...(effectiveFetch ? { fetch: effectiveFetch } : {})
				}
			});
		})();

	const groupQuery = client.from('groups').select('*').eq('slug', '3-feet-please');
	const { data: group, error: groupError } = allowMissingGroup
		? await groupQuery.maybeSingle()
		: await groupQuery.single();
	if (groupError) throw groupError;
	if (!group) {
		return {
			group: '3-feet-please',
			skipped: true,
			reason: 'group_not_found',
			pages: []
		};
	}

	const { data: currentConfig, error: configError } = await client
		.from('group_site_configs')
		.select('*')
		.eq('group_id', group.id)
		.maybeSingle();
	if (configError) throw configError;

	const config = buildThreeFeetPleaseSite({ group, currentConfig: currentConfig || {} });
	const payload = serializeGroupSiteConfig(config);
	const { data: published, error: publishError } = await client
		.from('group_site_configs')
		.upsert(
			{ group_id: group.id, ...payload, updated_at: new Date().toISOString() },
			{ onConflict: 'group_id' }
		)
		.select('group_id,published,updated_at,site_pages')
		.single();
	if (publishError) throw publishError;

	return {
		group: group.slug,
		published: published.published,
		updated_at: published.updated_at,
		pages: published.site_pages.map((page) => page.slug || 'home')
	};
}

/**
 * @param {string[]} [argv]
 * @param {Record<string, string | undefined>} [env]
 * @param {{
 *   stdin?: NodeJS.ReadableStream | AsyncIterable<string | Uint8Array>;
 *   fetch?: typeof fetch;
 * }} [options]
 */
export async function main(
	argv = process.argv.slice(2),
	env = process.env,
	{ stdin = process.stdin, fetch: baseFetch = fetch } = {}
) {
	const { envFiles, allowMissingGroup } = parsePublishThreeFeetPleaseArgs(argv);
	const candidatePaths = envFiles.length ? envFiles : [new URL('../.env', import.meta.url)];
	/** @type {Promise<string> | null} */
	let stdinPromise = null;
	const sources = await Promise.all(
		candidatePaths.map((target) => {
			if (target === '-') {
				stdinPromise ??= readEnvSource('-', stdin);
				return stdinPromise;
			}
			return readEnvSource(target, stdin);
		})
	);
	const mergedSource = sources.filter(Boolean).join('\n');
	const supabaseUrl =
		readProcessEnvValue(env, 'PUBLIC_SUPABASE_URL') ||
		readEnvValue(mergedSource, 'PUBLIC_SUPABASE_URL');
	const internalSupabaseUrl =
		readProcessEnvValue(env, 'SUPABASE_URL') || readEnvValue(mergedSource, 'SUPABASE_URL');
	const serviceRoleKey =
		readProcessEnvValue(env, 'SUPABASE_SERVICE_ROLE_KEY') ||
		readEnvValue(mergedSource, 'SUPABASE_SERVICE_ROLE_KEY');

	const summary = await publishThreeFeetPleaseSite({
		supabaseUrl,
		internalSupabaseUrl,
		serviceRoleKey,
		allowMissingGroup,
		fetch: baseFetch
	});
	console.log(JSON.stringify(summary));
	return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	await main();
}
