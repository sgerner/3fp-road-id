<script>
	import GroupSocialManager from '#lib/components/groups/GroupSocialManager.svelte';
	import PageTitle from '#lib/components/ui/PageTitle.svelte';

	/** @type {Record<string, any>} */
	let { data } = $props();
</script>

<PageTitle title="Social Media Studio" context={data.group?.name || 'Group'} separator=" | " />

<div class="social-manage space-y-6 pb-10">
	<GroupSocialManager
		slug={data.group?.slug}
		canManageSocial={data.can_manage_social === true}
		showClaimMessage={Boolean(data.session_user_id) && data.is_claimed === false}
		group={data.group}
	/>
</div>
