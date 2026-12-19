import { loadRideEnv, createRideClient, parseFeedArgs } from './lib/ride-cli.mjs';
import { importWeeklyRidesFeed } from '../src/lib/server/weeklyrides-imports.js';

const HELP = `Usage: node scripts/import-weeklyrides.mjs [options]

Options:
  --created-by-user-id <uuid>   Organizer user id for inserted rides
  --draft                       Insert rides as draft instead of published
  --dry-run                     Parse and map feed without writing to the database
  --all                         Import all feed items (ignore pre-filter by existing source_event_id)
  --require-geocoding           Require geocoding (default)
  --allow-missing-geocode       Allow imports when geocoding fails
  --help                        Show this message`;

async function main() {
	loadRideEnv();
	const options = parseFeedArgs(process.argv.slice(2), true, HELP);
	const supabase = createRideClient();

	const result = await importWeeklyRidesFeed(supabase, options);
	console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
