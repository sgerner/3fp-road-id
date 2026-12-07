import { loadHostGroupDirectoryCore } from '#lib/server/hostGroupDirectoryCore.js';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient.js';

/**
 * @param {Parameters<typeof loadHostGroupDirectoryCore>[0]} [options]
 */
export function loadHostGroupDirectory(options = {}) {
	const { serviceSupabase = createServiceSupabaseClient(), ...rest } = options;
	return loadHostGroupDirectoryCore({
		...rest,
		serviceSupabase
	});
}
