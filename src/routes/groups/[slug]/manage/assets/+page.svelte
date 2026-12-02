<script>
	import GroupAssetManager from '#lib/components/groups/GroupAssetManager.svelte';
	import PageTitle from '#lib/components/ui/PageTitle.svelte';

	/** @type {Record<string, any>} */
	let { data, form } = $props();
</script>

<PageTitle title="Assets Studio" context={data.group?.name || 'Group'} separator=" | " />

<div class="space-y-6 pb-10">
	<GroupAssetManager slug={data.group?.slug} buckets={data.buckets ?? []} {form} />
</div>
