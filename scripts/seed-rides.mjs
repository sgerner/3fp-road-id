import fs from 'node:fs';
import path from 'node:path';
import { loadRideEnv, createRideClient } from './lib/ride-cli.mjs';
import {
	DEFAULT_CREATED_BY_USER_ID,
	importRideSeedData,
	parseRideSeedJson
} from '../src/lib/server/ride-imports.js';

const DEFAULT_SOURCE_PATH = path.resolve('docs/seed_rides.json');

function parseArgs(argv) {
	/**
	 * @type {{
	 *   source: string,
	 *   limit: number | null,
	 *   eventId: string | null,
	 *   slugPrefix: string,
	 *   createdByUserId: string,
	 *   publish: boolean,
	 *   dryRun: boolean,
	 *   requireGeocoding: boolean
	 * }}
	 */
	const options = {
		source: DEFAULT_SOURCE_PATH,
		limit: null,
		eventId: null,
		slugPrefix: '',
		createdByUserId: DEFAULT_CREATED_BY_USER_ID,
		publish: true,
		dryRun: false,
		requireGeocoding: true
	};

	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		const next = argv[index + 1];
		if (arg === '--source' && next) {
			options.source = path.resolve(next);
			index += 1;
			continue;
		}
		if (arg === '--limit' && next) {
			options.limit = Number.parseInt(next, 10);
			index += 1;
			continue;
		}
		if (arg === '--event-id' && next) {
			options.eventId = next;
			index += 1;
			continue;
		}
		if (arg === '--slug-prefix' && next) {
			options.slugPrefix = next;
			index += 1;
			continue;
		}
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
		if (arg === '--allow-missing-geocode') {
			options.requireGeocoding = false;
			continue;
		}
		if (arg === '--help') {
			console.log(`Usage: node scripts/seed-rides.mjs [options]

Options:
  --source <path>               Source JSON file (default: docs/seed_rides.json)
  --event-id <id>               Seed only one source event id
  --limit <n>                   Seed at most n events after filtering
  --slug-prefix <prefix>        Prefix all generated slugs
  --created-by-user-id <uuid>   Organizer user id for inserted rides
  --draft                       Insert rides as draft instead of published
  --allow-missing-geocode       Insert rides even if geocoding fails
  --dry-run                     Print mapped records without writing
  --help                        Show this message`);
			process.exit(0);
		}
		throw new Error(`Unknown argument: ${arg}`);
	}

	return options;
}

async function main() {
	loadRideEnv();
	const options = parseArgs(process.argv.slice(2));
	const supabase = createRideClient();
	const source = parseRideSeedJson(fs.readFileSync(options.source, 'utf8'));
	const result = await importRideSeedData(supabase, source, options);
	console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
