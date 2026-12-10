<script>
	import { siThreads } from 'simple-icons';
	import BrandIcon from './BrandIcon.svelte';
	let { className = '', class: klass = '' } = $props();
</script>

<BrandIcon
	path={siThreads.path}
	title={siThreads.title}
	className={[className, klass].filter(Boolean).join(' ')}
/>
