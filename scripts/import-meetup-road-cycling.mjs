import { loadRideEnv, createRideClient } from './lib/ride-cli.mjs';
import { DEFAULT_CREATED_BY_USER_ID } from '../src/lib/server/ride-imports.js';
import { importMeetupRoadCyclingTopic } from '../src/lib/server/meetup-topic-imports.js';

function parseArgs(argv) {
	/**
	 * @type {{
	 *   createdByUserId: string,
	 *   publish: boolean,
	 *   dryRun: boolean,
	 *   onlyNew: boolean,
	 *   requireGeocoding: boolean,
	 *   groupLimit: number | null,
	 *   groupFetchConcurrency: number,
	 *   eventsPerGroup: number,
	 *   maxEventPagesPerGroup: number,
	 *   horizonDays: number
	 * }}
	 */
	const options = {
		createdByUserId: DEFAULT_CREATED_BY_USER_ID,
		publish: true,
		dryRun: false,
		onlyNew: true,
		requireGeocoding: false,
		groupLimit: null,
		groupFetchConcurrency: 10,
		eventsPerGroup: 20,
		maxEventPagesPerGroup: 3,
		horizonDays: 365
	};

	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		const next = argv[index + 1];

		if (arg === '--created-by-user-id' && next) {
			options.createdByUserId = next;
			index += 1;
			continue;
		}
		if (arg === '--group-limit' && next) {
			options.groupLimit = Number.parseInt(next, 10);
			index += 1;
			continue;
		}
		if (arg === '--concurrency' && next) {
			options.groupFetchConcurrency = Number.parseInt(next, 10);
			index += 1;
			continue;
		}
		if (arg === '--events-per-group' && next) {
			options.eventsPerGroup = Number.parseInt(next, 10);
			index += 1;
			continue;
		}
		if (arg === '--max-pages-per-group' && next) {
			options.maxEventPagesPerGroup = Number.parseInt(next, 10);
			index += 1;
			continue;
		}
		if (arg === '--horizon-days' && next) {
			options.horizonDays = Number.parseInt(next, 10);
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
			console.log(`Usage: node scripts/import-meetup-road-cycling.mjs [options]

Options:
  --created-by-user-id <uuid>   Organizer user id for inserted rides
  --group-limit <n>             Limit number of Meetup groups scanned
  --concurrency <n>             Parallel Meetup group requests (default: 10)
  --events-per-group <n>        Page size for active events per group (default: 20)
  --max-pages-per-group <n>     Max pages of active events per group (default: 3)
  --horizon-days <n>            Ignore events beyond n future days (default: 365)
  --draft                       Insert rides as draft instead of published
  --dry-run                     Parse and map source without writing to the database
  --all                         Import all source events (ignore pre-filter by existing source_event_id)
  --require-geocoding           Require geocoding
  --allow-missing-geocode       Allow imports when geocoding fails (default)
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

	const result = await importMeetupRoadCyclingTopic(supabase, options);
	console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
