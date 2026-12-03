import { loadEnvFile } from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { runLearnSearchIndexBackfill } from '../src/lib/server/learnSearchBackfill.js';

const workspace = fileURLToPath(new URL('../', import.meta.url));
const envPath = path.join(workspace, '.env');
const pageSize = 100;

export async function loadEnv() {
	try {
		loadEnvFile(envPath);
	} catch (error) {
		if (/** @type {any} */ (error).code !== 'ENOENT') throw error;
	}
	const env = process.env;
	const supabaseUrl = env.PUBLIC_SUPABASE_URL;
	const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY;
	if (!supabaseUrl || !serviceRoleKey) {
		throw new Error('PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is missing from .env');
	}
	return { supabaseUrl, serviceRoleKey };
}

export async function backfillArticles({ indexOnly = process.argv.includes('--index-only') } = {}) {
	const { supabaseUrl, serviceRoleKey } = await loadEnv();
	const supabase = createClient(supabaseUrl, serviceRoleKey, {
		auth: { persistSession: false, autoRefreshToken: false }
	});
	return runLearnSearchIndexBackfill({ supabase, indexOnly, pageSize });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	await backfillArticles();
}
