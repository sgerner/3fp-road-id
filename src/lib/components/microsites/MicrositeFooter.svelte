<script>
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import AutoLinkText from '#lib/components/ui/AutoLinkText.svelte';
	import { deriveMicrositeCapabilities } from '#lib/microsites/capabilities.js';

	/** @type {{ site?: Record<string, any> | null; basePath?: string }} */
	let { site = null, basePath = undefined } = $props();

	/** @type {any} */
	const group = $derived(site?.group ?? null);
	/** @type {any} */
	const config = $derived(site?.siteConfig ?? null);
	/** @type {any} */
	const capabilities = $derived(deriveMicrositeCapabilities(site));
	/** @type {string} */
	const resolvedBasePath = $derived(basePath ?? site?.basePath ?? '');
	/** @type {boolean} */
	const isAdvocacySite = $derived(group?.slug === '3-feet-please');
	/** @type {boolean} */
	const isTbagSite = $derived(
		config?.site_variant === 'tbag' ||
			group?.slug === 'tempe-bicycle-action-group' ||
			group?.slug === 'tbag'
	);
	/** @type {boolean} */
	const isFlagshipSite = $derived(isAdvocacySite || isTbagSite);
	/** @type {string} */
	const clubName = $derived(config?.site_title || group?.name || 'This organization');
	/** @type {string} */
	const directoryProfileHref = $derived(
		!isFlagshipSite && group?.slug && capabilities.isGroupPublished
			? capabilities.groupProfileHref
			: ''
	);
	/** @type {string} */
	const claimGroupHref = $derived(
		!isFlagshipSite && !capabilities.isClaimed && capabilities.isGroupPublished
			? capabilities.claimGroupHref
			: ''
	);
	/** @type {boolean} */
	const showUnclaimedBridge = $derived(
		Boolean(!isFlagshipSite && !capabilities.isClaimed && claimGroupHref)
	);
</script>

<footer class="site-footer">
	{#if isFlagshipSite}
		<div class="footer-community-bridge">
			<div class="footer-community-copy">
				{#if isAdvocacySite}
					<p class="footer-community-label">The community hub</p>
					<h2>Find your people, rides, and practical support on 3fp.org.</h2>
					<p>
						The day-to-day community lives there: discover groups, browse rides, learn safer-road
						habits, and find ways to help.
					</p>
				{:else}
					<p class="footer-community-label">Part of a bigger movement</p>
					<h2>Bring local action into the 3fp.org community.</h2>
					<p>
						Connect with groups, rides, resources, and practical support for safer, more welcoming
						streets across the cycling community.
					</p>
				{/if}
			</div>
			<a
				href="https://3fp.org"
				target="_blank"
				rel="noopener noreferrer"
				class="footer-community-button"
			>
				Visit 3fp.org
				<IconExternalLink class="h-4 w-4" />
			</a>
		</div>
	{:else if showUnclaimedBridge}
		<div class="footer-community-bridge footer-claim-bridge">
			<div class="footer-community-copy">
				<p class="footer-community-label">Unclaimed directory microsite</p>
				<h2>Organize {clubName} on 3fp.org?</h2>
				<p>Claim this free listing to post rides, manage members, and customize this page.</p>
			</div>
			<div class="footer-claim-actions">
				<a href={claimGroupHref} class="footer-community-button">Claim this group</a>
				{#if directoryProfileHref}
					<a href={directoryProfileHref} class="footer-community-button-secondary"
						>View directory profile</a
					>
				{/if}
			</div>
		</div>
	{/if}
	{#if config?.footer_blurb}
		<AutoLinkText
			text={config.footer_blurb}
			basePath={resolvedBasePath}
			className="footer-blurb wrap-anywhere"
			linkClass="footer-link wrap-anywhere"
		/>
	{/if}
	<p class="footer-powered">
		<span class="footer-powered-text">{clubName} is part of the 3fp.org community.</span>
		{#if !isFlagshipSite}
			{#if directoryProfileHref}
				<a href={directoryProfileHref} class="footer-brand">View directory profile</a>
				{#if showUnclaimedBridge}
					<span aria-hidden="true" class="footer-powered-sep">·</span>
					<a href={claimGroupHref} class="footer-brand">Claim this group</a>
				{/if}
			{:else}
				<a href="https://3fp.org" target="_blank" rel="noopener noreferrer" class="footer-brand"
					>Explore the community</a
				>
			{/if}
		{/if}
	</p>
</footer>

<style>
	.site-footer {
		--panel-border: color-mix(in oklab, var(--color-surface-500) 16%, transparent);
		--advocacy-lime: #c4d32d;
		box-sizing: border-box;
		width: 100%;
		min-width: 0;
		max-width: 80rem;
		margin: 1rem auto 0;
		padding: 2rem 1rem 3rem;
		border-top: 1px solid var(--panel-border);
		text-align: center;
	}

	@media (min-width: 768px) {
		.site-footer {
			padding-inline: 1.5rem;
		}
	}

	.footer-community-bridge {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 2rem;
		max-width: 72rem;
		margin: 0 auto 2rem;
		padding: clamp(1.25rem, 3vw, 2rem);
		border: 1px solid rgb(196 211 45 / 0.3);
		border-radius: 1.25rem;
		background: #1d536b;
		color: #ffffff;
		text-align: left;
		box-shadow: 0 18px 42px -32px rgb(16 32 46 / 0.7);
	}

	.footer-community-copy {
		min-width: 0;
		max-width: 42rem;
	}

	.footer-community-label {
		margin: 0 0 0.4rem;
		color: var(--advocacy-lime);
		font-size: 0.72rem;
		font-weight: 850;
		letter-spacing: 0.14em;
		text-transform: uppercase;
	}

	.footer-community-copy h2 {
		margin: 0;
		font-size: clamp(1.35rem, 3vw, 2.2rem);
		font-weight: 850;
		line-height: 1.05;
		letter-spacing: -0.04em;
	}

	.footer-community-copy > p:last-child {
		max-width: 38rem;
		margin: 0.7rem 0 0;
		color: rgb(255 255 255 / 0.84);
		font-size: 0.95rem;
		line-height: 1.6;
	}

	.footer-community-button {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		flex-shrink: 0;
		gap: 0.5rem;
		min-height: 2.75rem;
		padding: 0.7rem 1rem;
		border-radius: 0.45rem;
		background: var(--advocacy-lime);
		color: #0b2533;
		font-size: 0.9rem;
		font-weight: 850;
		text-decoration: none;
		transition:
			background-color 160ms ease,
			transform 160ms ease;
	}

	.footer-community-button:hover {
		background: #d6df72;
		transform: translateY(-1px);
	}

	.footer-claim-bridge {
		background: #134e4a;
		border-color: rgb(196 211 45 / 0.34);
		padding: clamp(1.25rem, 2.5vw, 1.75rem) clamp(1.25rem, 3vw, 2rem);
		gap: 1.5rem;
	}

	.footer-claim-bridge .footer-community-copy h2 {
		font-size: clamp(1.2rem, 2.2vw, 1.5rem);
		line-height: 1.2;
		letter-spacing: -0.02em;
	}

	.footer-claim-bridge .footer-community-copy > p:last-child {
		margin-top: 0.45rem;
		color: rgb(255 255 255 / 0.88);
		font-size: 0.925rem;
		line-height: 1.55;
	}

	.footer-claim-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.625rem;
		flex-shrink: 0;
	}

	.footer-community-button-secondary {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		flex-shrink: 0;
		gap: 0.5rem;
		min-height: 2.75rem;
		padding: 0.7rem 1rem;
		border: 1px solid rgb(255 255 255 / 0.48);
		border-radius: 0.45rem;
		background: transparent;
		color: #ffffff;
		font-size: 0.9rem;
		font-weight: 750;
		text-decoration: none;
		transition:
			background-color 160ms ease,
			border-color 160ms ease,
			transform 160ms ease;
	}

	.footer-community-button-secondary:hover {
		background: rgb(255 255 255 / 0.12);
		border-color: #ffffff;
		transform: translateY(-1px);
	}

	.footer-powered-sep {
		margin: 0 0.35rem;
	}

	:global([data-color-mode='dark']) .footer-community-bridge {
		border-color: rgb(196 211 45 / 0.34);
		background: #103341;
	}

	:global([data-color-mode='dark']) .footer-claim-bridge {
		border-color: rgb(196 211 45 / 0.36);
		background: #0d3835;
	}

	.site-footer :global(.footer-blurb) {
		display: block;
		min-width: 0;
		max-width: 36rem;
		margin: 0 auto 0.75rem;
		color: #425664;
		font-size: 0.875rem;
		line-height: 1.6;
		overflow-wrap: anywhere;
	}

	:global([data-color-mode='dark']) .site-footer :global(.footer-blurb) {
		color: #c2d1d9;
	}

	.site-footer :global(.footer-link) {
		color: color-mix(in oklab, var(--color-primary-700, #155e75) 38%, #0b2533 62%);
		font-weight: 600;
		overflow-wrap: anywhere;
		text-decoration: underline;
		text-underline-offset: 2px;
	}

	:global([data-color-mode='dark']) .site-footer :global(.footer-link) {
		color: var(--advocacy-lime);
	}

	.footer-powered {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: center;
		column-gap: 0.25rem;
		min-width: 0;
		margin: 0;
		color: #425664;
		font-size: 0.75rem;
		font-weight: 600;
		line-height: 1.5;
		overflow-wrap: anywhere;
	}

	.footer-powered-text {
		min-width: 0;
		max-width: 100%;
		overflow-wrap: anywhere;
	}

	:global([data-color-mode='dark']) .footer-powered {
		color: #c2d1d9;
	}

	.footer-brand {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-height: 2.75rem;
		max-width: 100%;
		padding-inline: 0.25rem;
		color: color-mix(in oklab, var(--color-primary-700, #155e75) 38%, #0b2533 62%);
		overflow-wrap: anywhere;
		text-decoration: underline;
		text-underline-offset: 2px;
	}

	:global([data-color-mode='dark']) .footer-brand {
		color: color-mix(in oklab, var(--color-primary-300, #cbd77d) 76%, #ffffff 24%);
	}

	:global(.microsite-shell.site-advocacy[data-color-mode='light'])
		.site-footer
		:global(.footer-link),
	:global(.microsite-shell.site-advocacy[data-color-mode='light']) .footer-brand {
		color: #1d536b;
	}

	:global(.microsite-shell.site-tbag[data-color-mode='light']) .site-footer :global(.footer-link),
	:global(.microsite-shell.site-tbag[data-color-mode='light']) .footer-brand {
		color: #155e75;
	}

	@media (max-width: 640px) {
		.footer-community-bridge {
			align-items: stretch;
			flex-direction: column;
			gap: 1rem;
		}

		.footer-community-button {
			align-self: flex-start;
		}
	}
</style>
