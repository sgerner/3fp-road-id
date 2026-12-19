import { loadRideEnv, createRideClient, parseFeedArgs } from './lib/ride-cli.mjs';
import { importBtwPhxCalendar } from '../src/lib/server/btwphx-imports.js';

const HELP = `Usage: node scripts/import-btwphx.mjs [options]

Options:
  --created-by-user-id <uuid>   Organizer user id for inserted rides
  --draft                       Insert rides as draft instead of published
  --dry-run                     Parse and map source without writing to the database
  --all                         Import all events (ignore pre-filter by existing source_event_id)
  --require-geocoding           Require geocoding
  --allow-missing-geocode       Allow imports when geocoding fails (default)
  --help                        Show this message`;

async function main() {
	loadRideEnv();
	const options = parseFeedArgs(process.argv.slice(2), false, HELP);
	const supabase = createRideClient();

	const result = await importBtwPhxCalendar(supabase, options);
	console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
