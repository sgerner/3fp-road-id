import { createServiceSupabaseClient } from '#lib/server/supabaseClient';

// Public and unauthenticated: one database check is shared by every request for this long.
const CACHE_MS = 60_000;
const MAX_FAILURES = 5;

let cached = null;

/** Resolves to null when the check itself cannot run. */
async function checkCron() {
	try {
		const supabase = createServiceSupabaseClient();
		if (!supabase) return null;
		const { data, error } = await supabase
			.rpc('cron_http_outcomes')
			.abortSignal(AbortSignal.timeout(5000))
			.single();
		if (error) throw error;
		const { succeeded, failed } = data;
		if (!Number.isInteger(succeeded) || !Number.isInteger(failed)) return null;
		return succeeded > 0 && failed <= MAX_FAILURES;
	} catch (error) {
		console.error('Cron health check could not run:', error?.message ?? error);
		return null;
	}
}

export const GET = async () => {
	if (!cached || Date.now() >= cached.expires) {
		cached = { expires: Date.now() + CACHE_MS, result: checkCron() };
	}
	const cronOk = await cached.result;
	return Response.json(cronOk === null ? {} : { cron_ok: cronOk }, {
		status: cronOk === null ? 503 : 200,
		headers: { 'cache-control': 'no-store' }
	});
};
