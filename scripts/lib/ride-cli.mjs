import fs from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { DEFAULT_CREATED_BY_USER_ID } from '../../src/lib/server/ride-imports.js';

export function loadRideEnv(envPath = '.env', env = process.env) {
	if (!fs.existsSync(envPath)) return;
	const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#')) continue;
		const eqIndex = trimmed.indexOf('=');
		if (eqIndex === -1) continue;
		const key = trimmed.slice(0, eqIndex).trim();
		let value = trimmed.slice(eqIndex + 1).trim();
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		if (!(key in env)) env[key] = value;
	}
}

export function createRideClient(env = process.env) {
	const supabaseUrl = env.PUBLIC_SUPABASE_URL || env.SUPABASE_URL;
	if (!supabaseUrl) throw new Error('Missing required environment variable: PUBLIC_SUPABASE_URL');
	const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
	if (!serviceKey)
		throw new Error('Missing required environment variable: SUPABASE_SERVICE_ROLE_KEY');

	return createClient(supabaseUrl, serviceKey, {
		auth: { persistSession: false, autoRefreshToken: false }
	});
}

export function parseFeedArgs(argv, requireGeocoding, help) {
	const options = {
		createdByUserId: DEFAULT_CREATED_BY_USER_ID,
		publish: true,
		dryRun: false,
		onlyNew: true,
		requireGeocoding
	};

	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		const next = argv[index + 1];

		if (arg === '--created-by-user-id' && next) {
			options.createdByUserId = next;
			index += 1;
			continue;
		}
		if (arg === '--draft') {
			options.publish = false;
			continue;
		}
		if (arg === '--dry-run') {
			options.dryRun = true;
			continue;
		}
		if (arg === '--all') {
			options.onlyNew = false;
			continue;
		}
		if (arg === '--require-geocoding') {
			options.requireGeocoding = true;
			continue;
		}
		if (arg === '--allow-missing-geocode') {
			options.requireGeocoding = false;
			continue;
		}
		if (arg === '--help') {
			console.log(help);
			process.exit(0);
		}
		throw new Error(`Unknown argument: ${arg}`);
	}

	return options;
}
