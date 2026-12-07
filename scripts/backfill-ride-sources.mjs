import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { importBtwPhxCalendar } from '../src/lib/server/btwphx-imports.js';
import { importMeetupRoadCyclingTopic } from '../src/lib/server/meetup-topic-imports.js';
import { refreshRideDirectoryMaterializedView } from '../src/lib/server/ride-imports.js';
import { importWeeklyRidesFeed } from '../src/lib/server/weeklyrides-imports.js';

const DEFAULT_BATCH_SIZE = 10;
const MAX_BATCHES = 200;

function loadEnvFile(envPath) {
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
		if (!(key in process.env)) process.env[key] = value;
	}
}

function parseArgs(argv) {
	const options = {
		batchSize: DEFAULT_BATCH_SIZE,
		source: 'all',
		maintenance: 'all',
		onlyMaintenance: false
	};
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		const next = argv[index + 1];
		if (arg === '--batch-size' && next) {
			options.batchSize = Math.min(100, Math.max(1, Number.parseInt(next, 10) || 0));
			index += 1;
			continue;
		}
		if (arg === '--source' && next) {
			options.source = next.toLowerCase();
			index += 1;
			continue;
		}
		if (arg === '--maintenance' && next) {
			const task = next.toLowerCase();
			if (!['all', 'taxonomy', 'images', 'geocoding'].includes(task)) {
				throw new Error(`Unknown maintenance task: ${next}`);
			}
			options.maintenance = task;
			index += 1;
			continue;
		}
		if (arg === '--only-maintenance' || arg === '--reconcile-taxonomy') {
			options.onlyMaintenance = true;
			if (arg === '--reconcile-taxonomy') {
				options.maintenance = 'taxonomy';
			}
			continue;
		}
		if (arg === '--help') {
			console.log(`Usage: node scripts/backfill-ride-sources.mjs [options]

Options:
  --source <name>         all, btwphx, weeklyrides, or meetup-road-cycling
  --batch-size <n>        Records per write batch (default: ${DEFAULT_BATCH_SIZE})
  --maintenance <task>    all, taxonomy, images, or geocoding (default: all)
  --only-maintenance      Skip new feed inserts and run maintenance tasks only
  --reconcile-taxonomy    Shortcut for --only-maintenance --maintenance taxonomy
  --help                  Show this message`);
			process.exit(0);
		}
		throw new Error(`Unknown argument: ${arg}`);
	}
	return options;
}

function getSourceConfigs() {
	return {
		btwphx: {
			label: 'BTWPHX',
			importer: importBtwPhxCalendar,
			options: { requireGeocoding: false, skipGeocoding: false }
		},
		weeklyrides: {
			label: 'WeeklyRides',
			importer: importWeeklyRidesFeed,
			options: { requireGeocoding: false, skipGeocoding: false }
		},
		'meetup-road-cycling': {
			label: 'Meetup Road Cycling',
			importer: importMeetupRoadCyclingTopic,
			options: {
				requireGeocoding: false,
				skipGeocoding: true,
				groupFetchConcurrency: 10
			}
		}
	};
}

function count(result, key) {
	return Array.isArray(result?.[key]) ? result[key].length : 0;
}

async function runImportBatches(supabase, config, batchSize) {
	let inserted = 0;
	let skippedEquivalent = 0;
	let skippedGeocoding = 0;
	let batches = 0;

	for (; batches < MAX_BATCHES; batches += 1) {
		const result = await config.importer(supabase, {
			...config.options,
			onlyNew: true,
			publish: true,
			skipImageUpload: false,
			reconcileMissingImages: false,
			limit: batchSize
		});
		const batchInserted = count(result, 'inserted');
		const batchEquivalent = count(result, 'skippedEquivalent');
		const batchGeocoding = count(result, 'skippedGeocoding');
		inserted += batchInserted;
		skippedEquivalent += batchEquivalent;
		skippedGeocoding += batchGeocoding;
		console.log(
			`${config.label} import batch ${batches + 1}: candidates=${result.candidateEventCount ?? 0}, inserted=${batchInserted}, equivalent=${batchEquivalent}, geocodeSkipped=${batchGeocoding}`
		);

		if (!result.candidateEventCount) break;
		if (!batchInserted) {
			console.warn(
				`${config.label} import stopped because the batch produced no new source records.`
			);
			break;
		}
	}

	return { batches, inserted, skippedEquivalent, skippedGeocoding };
}

async function runMaintenanceBatches(supabase, config, task, batchSize) {
	let reconciledImages = 0;
	let coordinatesUpdated = 0;
	let skippedGeocoding = 0;
	let reconciledTaxonomy = 0;
	let unpublishedNonCycling = 0;
	let skippedClaimed = 0;
	let batches = 0;
	let taxonomyCursorId = null;

	for (; batches < MAX_BATCHES; batches += 1) {
		const result = await config.importer(supabase, {
			...config.options,
			onlyNew: false,
			publish: true,
			maintenance: task,
			limit: batchSize,
			requireGeocoding: task === 'geocoding',
			skipGeocoding: task !== 'geocoding',
			skipImageUpload: task !== 'images',
			...(task === 'taxonomy'
				? {
						taxonomyCursorId,
						taxonomyDbOnly: batches > 0
					}
				: {})
		});
		const batchImages = count(result, 'reconciledImages');
		const batchCoordinates = count(result, 'coordinatesUpdated');
		const batchGeocoding = count(result, 'skippedGeocoding');
		const batchTaxonomy = count(result, 'reconciledTaxonomy');
		const batchUnpublished = count(result, 'unpublishedNonCycling');
		const batchClaimed = count(result, 'skippedClaimed');
		reconciledImages += batchImages;
		coordinatesUpdated += batchCoordinates;
		skippedGeocoding += batchGeocoding;
		reconciledTaxonomy += batchTaxonomy;
		unpublishedNonCycling += batchUnpublished;
		skippedClaimed += batchClaimed;

		if (task === 'taxonomy') {
			console.log(
				`${config.label} taxonomy batch ${batches + 1}: scanned=${result.scannedCount ?? 0}, updated=${batchTaxonomy}, unpublished=${batchUnpublished}, claimedSkipped=${batchClaimed}`
			);
			const nextCursor = result.nextCursorId || null;
			const scanned = Number(result.scannedCount || 0);
			if (
				result.hasMore === false ||
				!scanned ||
				scanned < batchSize ||
				!nextCursor ||
				nextCursor === taxonomyCursorId
			) {
				batches += 1;
				break;
			}
			taxonomyCursorId = nextCursor;
			continue;
		}

		console.log(
			`${config.label} ${task} batch ${batches + 1}: candidates=${result.candidateEventCount ?? 0}, images=${batchImages}, coordinates=${batchCoordinates}, geocodeSkipped=${batchGeocoding}`
		);

		if (!result.candidateEventCount) break;
		if (!batchImages && !batchCoordinates) {
			console.warn(`${config.label} ${task} stopped because the batch made no progress.`);
			break;
		}
	}

	if (task === 'taxonomy') {
		return {
			batches,
			reconciledTaxonomy,
			unpublishedNonCycling,
			skippedClaimed
		};
	}

	return { batches, reconciledImages, coordinatesUpdated, skippedGeocoding };
}

async function main() {
	loadEnvFile(path.resolve('.env'));
	const options = parseArgs(process.argv.slice(2));
	const configs = getSourceConfigs();
	const sourceNames =
		options.source === 'all'
			? Object.keys(configs)
			: [options.source === 'meetup' ? 'meetup-road-cycling' : options.source];
	for (const sourceName of sourceNames) {
		if (!configs[sourceName]) throw new Error(`Unknown source: ${options.source}`);
	}

	const supabaseUrl = process.env.PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
	if (!supabaseUrl) throw new Error('Missing required environment variable: PUBLIC_SUPABASE_URL');
	const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
	if (!serviceKey)
		throw new Error('Missing required environment variable: SUPABASE_SERVICE_ROLE_KEY');
	const supabase = createClient(supabaseUrl, serviceKey, {
		auth: { persistSession: false, autoRefreshToken: false }
	});

	const summary = {};
	for (const sourceName of sourceNames) {
		const config = configs[sourceName];
		const sourceSummary = {};
		if (!options.onlyMaintenance) {
			sourceSummary.imported = await runImportBatches(supabase, config, options.batchSize);
		}
		if (options.maintenance === 'all' || options.maintenance === 'taxonomy') {
			sourceSummary.taxonomy = await runMaintenanceBatches(
				supabase,
				config,
				'taxonomy',
				options.batchSize
			);
		}
		if (options.maintenance === 'all' || options.maintenance === 'images') {
			sourceSummary.images = await runMaintenanceBatches(
				supabase,
				config,
				'images',
				options.batchSize
			);
		}
		if (options.maintenance === 'all' || options.maintenance === 'geocoding') {
			sourceSummary.geocoding = await runMaintenanceBatches(
				supabase,
				config,
				'geocoding',
				options.batchSize
			);
		}
		summary[sourceName] = sourceSummary;
	}

	const mvRefresh = await refreshRideDirectoryMaterializedView(supabase);
	console.log(
		JSON.stringify(
			{
				batchSize: options.batchSize,
				maintenance: options.maintenance,
				onlyMaintenance: options.onlyMaintenance,
				mvRefreshed: Boolean(mvRefresh.refreshed),
				summary
			},
			null,
			2
		)
	);
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
