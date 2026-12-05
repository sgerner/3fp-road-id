import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { serializeGroupSiteConfig } from '../src/lib/microsites/config.js';
import { buildThreeFeetPleaseSite } from '../src/lib/microsites/threeFeetPlease.js';

export function readEnvValue(source, key) {
	const match = source.match(new RegExp(`^${key}\\s*[:=]\\s*(.+)$`, 'm'));
	if (!match) return '';
	const value = match[1].trim();
	if (
		(value.startsWith('"') && value.endsWith('"')) ||
		(value.startsWith("'") && value.endsWith("'"))
	) {
		return value.slice(1, -1);
	}
	return value;
}

export function parsePublishThreeFeetPleaseArgs(argv = []) {
	/** @type {string[]} */
	const envFiles = [];
	let allowMissingGroup = false;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--allow-missing-group') {
			allowMissingGroup = true;
		} else if (arg === '--env-file' && argv[i + 1]) {
			envFiles.push(argv[i + 1]);
			i += 1;
		} else if (arg.startsWith('--env-file=')) {
			envFiles.push(arg.slice('--env-file='.length));
		}
	}
	return { envFiles, allowMissingGroup };
}

/**
 * @param {{
 *   supabase?: any;
 *   supabaseUrl?: string;
 *   serviceRoleKey?: string;
 *   allowMissingGroup?: boolean;
 * }} [options]
 */
export async function publishThreeFeetPleaseSite({
	supabase = null,
	supabaseUrl = '',
	serviceRoleKey = '',
	allowMissingGroup = false
} = {}) {
	const client =
		supabase ||
		(() => {
			if (!supabaseUrl || !serviceRoleKey) {
				throw new Error('PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.');
			}
			return createClient(supabaseUrl, serviceRoleKey, {
				auth: { persistSession: false, autoRefreshToken: false }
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

export async function main(argv = process.argv.slice(2), env = process.env) {
	const { envFiles, allowMissingGroup } = parsePublishThreeFeetPleaseArgs(argv);
	const candidatePaths = envFiles.length ? envFiles : [new URL('../.env', import.meta.url)];
	const sources = await Promise.all(
		candidatePaths.map((target) =>
			readFile(target, 'utf8').catch((error) => {
				if (error.code === 'ENOENT') return '';
				throw error;
			})
		)
	);
	const mergedSource = sources.filter(Boolean).join('\n');
	const supabaseUrl = env.PUBLIC_SUPABASE_URL || readEnvValue(mergedSource, 'PUBLIC_SUPABASE_URL');
	const serviceRoleKey =
		env.SUPABASE_SERVICE_ROLE_KEY || readEnvValue(mergedSource, 'SUPABASE_SERVICE_ROLE_KEY');

	const summary = await publishThreeFeetPleaseSite({
		supabaseUrl,
		serviceRoleKey,
		allowMissingGroup
	});
	console.log(JSON.stringify(summary));
	return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	await main();
}
