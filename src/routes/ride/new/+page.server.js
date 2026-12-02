import { getActivityClient, loadRideLookups } from '#lib/server/activities';
import { loadHostGroupDirectory } from '#lib/server/hostGroupDirectory';

export const load = async ({ cookies }) => {
	const { supabase, user } = await getActivityClient(cookies);
	if (!user?.id) {
		const lookups = await loadRideLookups(supabase);
		return {
			currentUser: null,
			currentProfile: null,
			hostGroups: [],
			...lookups
		};
	}

	const [lookups, directory, profileResult] = await Promise.all([
		loadRideLookups(supabase),
		loadHostGroupDirectory({
			supabase,
			userId: user.id,
			allowSiteAdmin: false
		}),
		supabase.from('profiles').select('full_name,email,phone').eq('user_id', user.id).maybeSingle()
	]);

	return {
		currentUser: user,
		currentProfile: profileResult?.data ?? null,
		hostGroups: directory.hostGroups,
		...lookups
	};
};
