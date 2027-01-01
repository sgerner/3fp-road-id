<script>
	import { onDestroy, onMount, tick } from 'svelte';
	import { get } from 'svelte/store';
	import {
		acquireDocumentScrollLock,
		isDialogBackdropClick,
		restoreDialogFocus
	} from '#lib/components/ui/modalDialog.js';
	import IconShoppingBag from '@lucide/svelte/icons/shopping-bag';
	import IconSparkles from '@lucide/svelte/icons/sparkles';
	import IconShieldCheck from '@lucide/svelte/icons/shield-check';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconX from '@lucide/svelte/icons/x';
	import IconChevronLeft from '@lucide/svelte/icons/chevron-left';
	import IconChevronRight from '@lucide/svelte/icons/chevron-right';
	import IconExpand from '@lucide/svelte/icons/expand';
	import IconMinus from '@lucide/svelte/icons/minus';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconBike from '@lucide/svelte/icons/bike';
	import IconHeart from '@lucide/svelte/icons/heart';
	import LiveStatusRegion from '#lib/components/ui/LiveStatusRegion.svelte';
	import { formatMerchCartStatus, merchCart } from '#lib/merch/cart';
	import { optimizedImageUrl, watchImageError } from '#lib/media/optimized';

	/** @type {Record<string, any>} */
	let { data } = $props();
	/** @type {any} */
	let selectedVariantIdByProduct = $state({});
	/** @type {any} */
	let quantityByProduct = $state({});
	/** @type {Record<string, boolean>} */
	let failedImageUrls = $state({});

	function markImageFailed(url) {
		if (!url || failedImageUrls[url]) return;
		failedImageUrls = { ...failedImageUrls, [url]: true };
	}
	/** @type {any} */
	let addedProductId = $state(null);
	let cartBounce = $state(false);
	let lightboxOpen = $state(false);
	/** @type {HTMLDialogElement | null} */
	let lightboxDialog = $state(null);
	/** @type {(() => void) | null} */
	let releaseLightboxScrollLock = null;
	/** @type {HTMLElement | null} */
	let lightboxReturnFocusEl = null;
	let lightboxFocusRestorePending = false;

	function lockLightboxScroll() {
		if (!releaseLightboxScrollLock) {
			releaseLightboxScrollLock = acquireDocumentScrollLock();
		}
	}

	function unlockLightboxScroll() {
		releaseLightboxScrollLock?.();
		releaseLightboxScrollLock = null;
	}

	function restoreLightboxFocus() {
		if (!lightboxFocusRestorePending) return;
		lightboxFocusRestorePending = false;
		const triggerEl = lightboxReturnFocusEl;
		lightboxReturnFocusEl = null;
		void tick().then(() => {
			restoreDialogFocus(triggerEl, '#merch-catalog .cinema-slide');
		});
	}

	$effect(() => {
		if (lightboxOpen && lightboxDialog && !lightboxDialog.open) {
			lockLightboxScroll();
			try {
				lightboxDialog.showModal();
			} catch (error) {
				lightboxFocusRestorePending = false;
				unlockLightboxScroll();
				throw error;
			}
			if (!lightboxDialog.open) {
				lightboxFocusRestorePending = false;
				unlockLightboxScroll();
			}
		}
	});
	let lightboxProductName = $state('');
	/** @type {any} */
	let lightboxImages = $state([]);
	let lightboxIndex = $state(0);
	let mobileCartOpen = $state(false);
	/** @type {HTMLDialogElement | null} */
	let mobileCartDialog = $state(null);
	/** @type {HTMLButtonElement | null} */
	let mobileCartCloseButton = $state(null);
	/** @type {HTMLElement | null} */
	let desktopCartSection = $state(null);
	/** @type {HTMLHeadingElement | null} */
	let desktopCartHeading = $state(null);
	/** @type {(() => void) | null} */
	let releaseMobileCartScrollLock = null;
	/** @type {HTMLElement | null} */
	let mobileCartReturnFocusEl = null;
	let mobileCartFocusRestorePending = false;

	function lockMobileCartScroll() {
		if (!releaseMobileCartScrollLock) {
			releaseMobileCartScrollLock = acquireDocumentScrollLock();
		}
	}

	function unlockMobileCartScroll() {
		releaseMobileCartScrollLock?.();
		releaseMobileCartScrollLock = null;
	}

	function restoreMobileCartFocus() {
		if (!mobileCartFocusRestorePending) return;
		mobileCartFocusRestorePending = false;
		const triggerEl = mobileCartReturnFocusEl;
		mobileCartReturnFocusEl = null;
		void tick().then(() => {
			restoreDialogFocus(triggerEl, 'button[aria-controls="mobile-cart-dialog"]');
		});
	}

	/** @param {EventTarget | null} [triggerEl] */
	function openMobileCart(triggerEl = null) {
		mobileCartReturnFocusEl =
			triggerEl instanceof HTMLElement
				? triggerEl
				: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
		mobileCartFocusRestorePending = true;
		mobileCartOpen = true;
	}

	function closeMobileCart() {
		mobileCartOpen = false;
		if (mobileCartDialog?.open) {
			mobileCartDialog.close();
		}
		unlockMobileCartScroll();
		restoreMobileCartFocus();
	}

	/** @param {MouseEvent} event */
	function handleMobileCartClick(event) {
		if (isDialogBackdropClick(event)) {
			closeMobileCart();
		}
	}

	function handleMobileCartClose() {
		mobileCartOpen = false;
		unlockMobileCartScroll();
		restoreMobileCartFocus();
	}

	onDestroy(() => {
		unlockLightboxScroll();
		unlockMobileCartScroll();
	});
	let pageCartStatus = $state({ message: '', seq: 0 });
	let modalCartStatus = $state({ message: '', seq: 0 });

	function announceCartStatus(message) {
		if (!message) return;
		if (mobileCartOpen) {
			modalCartStatus = { message, seq: modalCartStatus.seq + 1 };
		} else {
			pageCartStatus = { message, seq: pageCartStatus.seq + 1 };
		}
	}

	onMount(() => {
		merchCart.load();
	});

	function formatCurrency(cents) {
		const amount = Number(cents || 0) / 100;
		return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(amount);
	}

	function summarizeOptions(optionValues = {}) {
		return Object.entries(optionValues)
			.map(([k, v]) => `${k}: ${v}`)
			.join(' · ');
	}

	/**
	 * Strip the product name prefix from a variant label so pills just show
	 * the size/colour: e.g. "Neon Ride Tee / XS" → "XS"
	 */
	function trimVariantLabel(variantName = '', productName = '') {
		const prefixSlash = productName + ' / ';
		const prefixDash = productName + ' - ';
		if (variantName.startsWith(prefixSlash)) return variantName.slice(prefixSlash.length);
		if (variantName.startsWith(prefixDash)) return variantName.slice(prefixDash.length);
		const lower = variantName.toLowerCase();
		const lowerSlash = productName.toLowerCase() + ' / ';
		const lowerDash = productName.toLowerCase() + ' - ';
		if (lower.startsWith(lowerSlash)) return variantName.slice(lowerSlash.length);
		if (lower.startsWith(lowerDash)) return variantName.slice(lowerDash.length);
		return variantName;
	}

	function selectedVariant(product) {
		const selectedId = selectedVariantIdByProduct[product.id];
		const variants = product?.variants ?? [];
		if (!variants.length) return null;
		return variants.find((variant) => variant.id === selectedId) || variants[0];
	}

	function selectedQuantity(productId) {
		return Number(quantityByProduct[productId] || 1);
	}

	function productImages(product) {
		const list = Array.isArray(product?.images) ? product.images : [];
		const images = list.length ? list : product?.image_url ? [product.image_url] : [];
		return images
			.map((image) => optimizedImageUrl(image, { width: 768, quality: 64 }))
			.filter((image) => image && !failedImageUrls[image]);
	}

	function productFeaturedImage(product) {
		return productImages(product)[0] || '';
	}

	const activeLightboxImages = $derived(
		lightboxImages.filter((image) => image && !failedImageUrls[image])
	);
	const activeLightboxIndex = $derived(
		Math.min(lightboxIndex, Math.max(0, activeLightboxImages.length - 1))
	);

	/**
	 * @param {any} product
	 * @param {number} [startIndex]
	 * @param {EventTarget | null} [triggerEl]
	 */
	function openLightbox(product, startIndex = 0, triggerEl = null) {
		const images = productImages(product);
		if (!images.length) return;
		lightboxReturnFocusEl =
			triggerEl instanceof HTMLElement
				? triggerEl
				: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
		lightboxFocusRestorePending = true;
		lightboxImages = images;
		lightboxProductName = product?.name || 'Product';
		lightboxIndex = Math.max(0, Math.min(startIndex, images.length - 1));
		lightboxOpen = true;
	}

	function closeLightbox() {
		if (lightboxDialog?.open) lightboxDialog.close();
		unlockLightboxScroll();
		lightboxOpen = false;
		lightboxImages = [];
		lightboxIndex = 0;
		lightboxProductName = '';
		restoreLightboxFocus();
	}

	/** @param {MouseEvent} event */
	function handleLightboxClick(event) {
		if (isDialogBackdropClick(event)) {
			closeLightbox();
		}
	}

	function prevLightbox() {
		if (!activeLightboxImages.length) return;
		lightboxIndex =
			activeLightboxIndex <= 0 ? activeLightboxImages.length - 1 : activeLightboxIndex - 1;
	}

	function nextLightbox() {
		if (!activeLightboxImages.length) return;
		lightboxIndex =
			activeLightboxIndex >= activeLightboxImages.length - 1 ? 0 : activeLightboxIndex + 1;
	}

	function onLightboxKeydown(event) {
		if (event.key === 'ArrowLeft') prevLightbox();
		if (event.key === 'ArrowRight') nextLightbox();
	}

	function addToCart(product) {
		const variant = selectedVariant(product);
		if (!variant) return;
		const qty = Math.max(1, Math.min(20, selectedQuantity(product.id)));
		merchCart.add({
			variantId: variant.id,
			productName: product.name,
			productImageUrl: productFeaturedImage(product),
			variantName: variant.name,
			optionValues: variant.option_values || {},
			partnerProvider: variant.partner_provider || 'manual',
			priceCents: variant.price_cents,
			quantity: qty
		});
		announceCartStatus(
			formatMerchCartStatus({
				action: 'add',
				productName: product.name,
				variantName: variant.name,
				quantity: qty,
				items: get(merchCart)
			})
		);
		addedProductId = product.id;
		cartBounce = true;
		setTimeout(() => {
			addedProductId = null;
		}, 1800);
		setTimeout(() => {
			cartBounce = false;
		}, 500);
	}

	function setCartLineQuantity(variantId, nextQuantity) {
		const currentLine = (get(merchCart) ?? []).find((line) => line.variantId === variantId);
		merchCart.setQuantity(variantId, nextQuantity);
		if (!currentLine) return;
		const items = get(merchCart);
		const updatedLine = items.find((line) => line.variantId === variantId);
		announceCartStatus(
			formatMerchCartStatus({
				action: 'quantity',
				productName: currentLine.productName,
				variantName: currentLine.variantName,
				quantity: updatedLine?.quantity ?? nextQuantity,
				items
			})
		);
	}

	/**
	 * @param {any} variantId
	 * @param {'desktop' | 'mobile' | null} [surface]
	 */
	async function removeCartLine(variantId, surface = null) {
		const previousItems = get(merchCart) ?? [];
		const removedIndex = previousItems.findIndex((line) => line.variantId === variantId);
		const currentLine = removedIndex >= 0 ? previousItems[removedIndex] : null;
		const activeEl =
			typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
				? document.activeElement
				: null;
		const resolvedSurface =
			surface ??
			(mobileCartDialog?.open && activeEl && mobileCartDialog.contains(activeEl)
				? 'mobile'
				: activeEl && desktopCartSection?.contains(activeEl)
					? 'desktop'
					: null);
		const surfaceEl =
			resolvedSurface === 'mobile'
				? mobileCartDialog
				: resolvedSurface === 'desktop'
					? desktopCartSection
					: null;
		const shouldRestoreFocus = Boolean(
			currentLine && surfaceEl && activeEl && surfaceEl.contains(activeEl)
		);

		merchCart.remove(variantId);
		if (!currentLine) return;
		const remainingItems = get(merchCart) ?? [];
		announceCartStatus(
			formatMerchCartStatus({
				action: 'remove',
				productName: currentLine.productName,
				variantName: currentLine.variantName,
				items: remainingItems
			})
		);

		if (!shouldRestoreFocus || !surfaceEl) return;
		await tick();
		if (!surfaceEl.isConnected) return;
		if (resolvedSurface === 'mobile' && !mobileCartDialog?.open) return;

		const removeButtons = /** @type {HTMLButtonElement[]} */ (
			Array.from(surfaceEl.querySelectorAll('button[data-cart-remove]:not(:disabled)'))
		);
		if (removeButtons.length > 0) {
			const nextButton = removeButtons[Math.min(removedIndex, removeButtons.length - 1)];
			if (nextButton?.isConnected) {
				nextButton.focus();
			}
			return;
		}

		if (resolvedSurface === 'mobile') {
			if (mobileCartCloseButton?.isConnected) {
				mobileCartCloseButton.focus();
			}
		} else if (desktopCartHeading?.isConnected) {
			desktopCartHeading.focus();
		}
	}

	function incrementQty(productId, productName = 'item') {
		const current = selectedQuantity(productId);
		if (current < 20) {
			const next = current + 1;
			quantityByProduct = { ...quantityByProduct, [productId]: next };
			announceCartStatus(`Selected quantity ${next} for ${productName}.`);
		}
	}

	function decrementQty(productId, productName = 'item') {
		const current = selectedQuantity(productId);
		if (current > 1) {
			const next = current - 1;
			quantityByProduct = { ...quantityByProduct, [productId]: next };
			announceCartStatus(`Selected quantity ${next} for ${productName}.`);
		}
	}

	const cartLineCount = $derived(
		($merchCart ?? []).reduce((sum, line) => sum + Number(line.quantity || 0), 0)
	);
	const cartTotalCents = $derived(
		($merchCart ?? []).reduce(
			(sum, line) => sum + Number(line.priceCents || 0) * Number(line.quantity || 0),
			0
		)
	);
	const printfulFulfillmentAvailable = $derived(data?.printfulFulfillmentAvailable !== false);

	function isPrintfulProduct(product) {
		return (
			product?.default_partner === 'printful' ||
			product?.external_provider === 'printful' ||
			(product?.variants ?? []).some((variant) => variant?.partner_provider === 'printful')
		);
	}

	const storeHasPrintfulProducts = $derived(
		(data.products ?? []).some(isPrintfulProduct) ||
			Number(data.store?.printful_store_id || 0) > 0 ||
			Boolean(data.store?.printful_sync_enabled)
	);
	const cartHasPrintfulItems = $derived(
		($merchCart ?? []).some((line) => line?.partnerProvider === 'printful')
	);
	const cartHasManualItems = $derived(
		($merchCart ?? []).some((line) => line?.partnerProvider !== 'printful')
	);
	const showPrintfulPauseBanner = $derived(
		!printfulFulfillmentAvailable && (storeHasPrintfulProducts || cartHasPrintfulItems)
	);
	const cartPrintfulCheckoutPaused = $derived(
		!printfulFulfillmentAvailable && cartHasPrintfulItems
	);

	$effect(() => {
		if (mobileCartOpen && mobileCartDialog && !mobileCartDialog.open) {
			lockMobileCartScroll();
			try {
				mobileCartDialog.showModal();
			} catch (error) {
				mobileCartFocusRestorePending = false;
				unlockMobileCartScroll();
				throw error;
			}
			if (!mobileCartDialog.open) {
				mobileCartFocusRestorePending = false;
				unlockMobileCartScroll();
			}
		} else if (!mobileCartOpen && mobileCartDialog?.open) {
			mobileCartDialog.close();
		}
	});
</script>

<svelte:head>
	<title>Merch Store • 3 Feet Please</title>
	<meta
		name="description"
		content="Rep the movement. Every piece of 3FP gear is a rolling billboard for safer streets. Shop apparel and accessories that fund real advocacy."
	/>
</svelte:head>

<div class="text-surface-50 flex min-w-0 flex-col pb-20 lg:pb-0">
	<!-- ═══ HERO ══════════════════════════════════════════════════ -->
	<section
		class="bg-surface-950 text-surface-50 border-surface-800 grid grid-cols-[minmax(0,1fr)] border-b-2 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,0.75fr)]"
		aria-labelledby="merch-hero-heading"
	>
		<!-- Left: copy -->
		<div
			class="border-primary-500 flex min-w-0 flex-col justify-between gap-6 border-l-4 px-6 py-8 sm:px-10 lg:px-12 lg:py-10"
		>
			<div class="flex flex-col gap-3">
				<p
					class="text-primary-500 m-0 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-bold tracking-[0.22em] uppercase"
				>
					<span class="bg-tertiary-500 h-2.5 w-2.5 shrink-0" aria-hidden="true"></span>
					<IconBike class="h-4 w-4 shrink-0" />
					<span>100% funds street safety advocacy</span>
				</p>

				<h1
					id="merch-hero-heading"
					class="text-surface-50! m-0 text-3xl leading-[0.94] font-black tracking-[-0.03em] text-balance uppercase italic sm:text-5xl"
				>
					Wear the <span class="text-primary-500">mission.</span>
				</h1>
				<p class="text-surface-300 m-0 max-w-xl text-base leading-snug font-medium text-balance">
					Every piece of 3FP gear is a rolling billboard for safer streets.
					<strong class="text-surface-50 font-black uppercase italic"
						>Look sharp. Ride loud. Fund the fight.</strong
					>
				</p>
			</div>

			<div class="border-surface-800 flex flex-col gap-5 border-t pt-5">
				<div class="flex flex-wrap gap-3">
					<a
						href="#merch-catalog"
						class="group bg-primary-500 text-surface-950 hover:bg-secondary-500 hover:text-surface-50 inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-black tracking-wide uppercase transition hover:no-underline pointer-coarse:min-h-11"
					>
						<span>Shop the Drop</span>
						<IconArrowRight class="h-4 w-4 transition group-hover:translate-x-1" />
					</a>
					{#if data.isAdmin}
						<a
							href="/merch/manage"
							class="border-surface-600 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex items-center justify-center gap-2 border-2 px-5 py-2.5 text-sm font-black tracking-wide uppercase transition hover:no-underline pointer-coarse:min-h-11"
						>
							Manage Store
						</a>
					{/if}
				</div>

				<!-- Trust stat strip -->
				<ul class="m-0 flex list-none flex-wrap gap-6 p-0" aria-label="Store highlights">
					<li
						class="text-surface-300 flex items-center gap-2 text-xs font-black tracking-[0.14em] uppercase"
					>
						<IconHeart class="text-tertiary-500 h-4 w-4 shrink-0" aria-hidden="true" />
						<span>Community-backed</span>
					</li>
					<li
						class="text-surface-300 flex items-center gap-2 text-xs font-black tracking-[0.14em] uppercase"
					>
						<IconShieldCheck class="text-secondary-400 h-4 w-4 shrink-0" aria-hidden="true" />
						<span>Secure checkout</span>
					</li>
					<li
						class="text-surface-300 flex items-center gap-2 text-xs font-black tracking-[0.14em] uppercase"
					>
						<IconSparkles class="text-primary-500 h-4 w-4 shrink-0" aria-hidden="true" />
						<span>Real local impact</span>
					</li>
				</ul>
			</div>
		</div>

		<!-- Right: featured product showcase -->
		<div
			class="bg-surface-900 border-surface-800 relative flex min-h-[16rem] min-w-0 flex-col justify-between border-t-2 lg:border-t-0 lg:border-l-2"
		>
			<div class="bg-tertiary-500 absolute inset-y-0 left-0 z-10 w-2" aria-hidden="true"></div>

			{#if data.products?.length > 0}
				{@const featured = data.products[0]}
				{@const featuredImage = productFeaturedImage(featured)}
				<div class="flex flex-1 flex-col justify-between pl-2">
					{#if featuredImage}
						<button
							type="button"
							class="group focus-visible:outline-primary-500 relative flex min-h-[13rem] w-full flex-1 cursor-pointer items-center justify-center overflow-hidden p-6 text-left focus-visible:outline-2 focus-visible:-outline-offset-2"
							onclick={() => openLightbox(featured, 0)}
						>
							<span
								class="bg-secondary-500 text-surface-50 absolute top-0 left-0 z-10 inline-flex items-center gap-1.5 px-3 py-1.5 text-[0.65rem] font-black tracking-[0.2em] uppercase"
							>
								<IconSparkles class="text-primary-500 h-3 w-3" aria-hidden="true" />
								Featured Drop
							</span>
							<span
								class="bg-surface-950 text-primary-500 border-surface-400 absolute right-0 bottom-0 z-10 inline-flex items-center gap-1.5 border-t-2 border-l-2 px-2.5 py-1 text-[0.65rem] font-black tracking-[0.18em] uppercase"
							>
								<IconExpand class="h-3 w-3" aria-hidden="true" />
								View<span class="sr-only">, </span>
							</span>
							<img
								src={featuredImage}
								alt={featured.name}
								class="max-h-48 w-full object-contain transition duration-300 group-hover:scale-105"
								width="768"
								height="768"
								loading="eager"
								fetchpriority="high"
								decoding="async"
								use:watchImageError={() => markImageFailed(featuredImage)}
							/>
						</button>
					{:else}
						<div
							class="bg-surface-900 relative flex min-h-[13rem] w-full flex-1 items-center justify-center p-6"
						>
							<span
								class="bg-secondary-500 text-surface-50 absolute top-0 left-0 z-10 inline-flex items-center gap-1.5 px-3 py-1.5 text-[0.65rem] font-black tracking-[0.2em] uppercase"
							>
								<IconSparkles class="text-primary-500 h-3 w-3" />
								Featured Drop
							</span>
							<IconSparkles class="text-surface-300 h-8 w-8" />
						</div>
					{/if}

					<div
						class="bg-surface-950 text-surface-50 border-surface-800 flex flex-wrap items-center justify-between gap-4 border-t-2 px-5 py-3.5"
					>
						<div class="min-w-0">
							<span
								class="text-primary-500 block text-[0.65rem] font-bold tracking-[0.22em] uppercase"
							>
								Now available
							</span>
							<h2 class="text-surface-50! m-0 truncate text-base font-black uppercase sm:text-lg">
								{featured.name}
							</h2>
						</div>
						{#if featured.variants?.[0]}
							<p class="text-primary-500 m-0 shrink-0 text-lg font-black italic tabular-nums">
								{formatCurrency(featured.variants[0].price_cents)}
							</p>
						{/if}
					</div>
				</div>
			{:else}
				<div class="flex flex-1 flex-col justify-between gap-4 py-8 pr-6 pl-8">
					<span
						class="bg-secondary-500 text-surface-50 self-start px-3 py-1.5 text-xs font-black tracking-[0.2em] uppercase"
					>
						Official Gear
					</span>
					<p
						class="text-primary-500 m-0 text-5xl leading-[0.8] font-black tracking-[-0.06em] uppercase italic sm:text-6xl"
						aria-hidden="true"
					>
						3FT
					</p>
					<p class="text-surface-300 m-0 max-w-sm text-sm leading-relaxed">
						High-visibility advocacy apparel and street-ready gear built for every ride.
					</p>
				</div>
			{/if}
		</div>
	</section>

	{#if showPrintfulPauseBanner}
		<section
			class="bg-warning-500 text-surface-950 border-surface-950 border-b-2 px-6 py-4 sm:px-10 lg:px-12"
			aria-label="Print fulfillment status"
		>
			<div class="flex flex-wrap items-center justify-between gap-4">
				<div class="max-w-3xl" role="status">
					<p class="m-0 text-xs font-black tracking-[0.16em] uppercase">
						Apparel print fulfillment temporarily paused
					</p>
					<p class="m-0 mt-1 text-sm font-medium">
						Print-on-demand apparel checkout is paused while our team reconnects our print partner.
						Items in your cart stay saved on this device.
					</p>
				</div>
				<a
					href="/donate"
					class="border-surface-950 bg-surface-950 text-primary-500 hover:bg-surface-50 hover:text-surface-950 inline-flex shrink-0 items-center gap-2 border-2 px-5 py-2.5 text-xs font-black tracking-wide uppercase transition hover:no-underline pointer-coarse:min-h-11"
				>
					<IconHeart class="h-4 w-4 shrink-0" />
					<span>Donate to street safety</span>
				</a>
			</div>
		</section>
	{/if}

	<!-- ═══ CATALOG + SIDEBAR ════════════════════════════════════ -->
	<section
		id="merch-catalog"
		class="bg-surface-950 grid scroll-mt-[var(--app-header-height)] grid-cols-[minmax(0,1fr)] lg:grid-cols-[minmax(0,1fr)_24rem]"
		aria-labelledby="catalog-heading"
	>
		<!-- Product grid column -->
		<div
			class="border-surface-800 flex min-w-0 flex-col gap-6 px-6 py-10 sm:px-10 lg:border-r-2 lg:px-12 lg:py-12"
		>
			<LiveStatusRegion
				id="merch-cart-live-status"
				message={pageCartStatus.message}
				announceKey={pageCartStatus.seq}
			/>
			<div class="flex flex-wrap items-end justify-between gap-4">
				<div class="flex flex-col gap-2">
					<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
						Official 3FP Gear
					</p>
					<h2
						id="catalog-heading"
						class="text-surface-50! m-0 text-3xl leading-[0.94] font-black tracking-[-0.03em] uppercase italic sm:text-4xl"
					>
						The Drop.
					</h2>
				</div>
				<p class="text-surface-300 m-0 text-xs font-bold tracking-[0.2em] uppercase">
					{data.products?.length ?? 0}
					{(data.products?.length ?? 0) === 1 ? 'Item' : 'Items'} Available
				</p>
			</div>

			<!-- Lane divider -->
			<div
				class="h-1 bg-[repeating-linear-gradient(90deg,var(--color-primary-500)_0_48px,transparent_48px_80px)]"
				aria-hidden="true"
			></div>

			{#if data.loadError}
				<div class="bg-tertiary-500 text-surface-950 p-6 font-bold" role="alert">
					{data.loadError}
				</div>
			{:else if !(data.products?.length > 0)}
				<div class="border-surface-50 flex flex-col items-start gap-5 border-t-2 pt-8">
					<span class="bg-primary-500 text-surface-950 flex h-12 w-12 items-center justify-center">
						<IconSparkles class="h-6 w-6" />
					</span>
					<div class="flex flex-col gap-2">
						<p class="text-surface-50 m-0 text-2xl font-black uppercase italic">
							Fresh drops are loading…
						</p>
						<p class="text-surface-300 m-0 max-w-md text-base leading-relaxed">
							Check back soon to grab new gear and support safer streets in style.
						</p>
					</div>
					{#if data.isAdmin}
						<a
							href="/merch/manage"
							class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 inline-flex items-center gap-2 px-7 py-4 text-sm font-black tracking-wide uppercase transition hover:no-underline"
						>
							Open Merch Manager
						</a>
					{/if}
				</div>
			{:else}
				<div
					class="border-surface-800 grid grid-cols-[minmax(0,1fr)] border-t-[3px] border-l-[3px] md:grid-cols-2"
				>
					{#each data.products as product, productIndex (product.id)}
						{@const activeVariant = selectedVariant(product)}
						{@const optionSummary = summarizeOptions(activeVariant?.option_values)}
						{@const images = productImages(product)}
						<article
							class="border-surface-800 bg-surface-950 group @container flex min-w-0 flex-col justify-between border-r-[3px] border-b-[3px]"
						>
							<!-- Top index & price bar -->
							<div
								class="border-surface-800 flex flex-wrap items-center justify-between gap-2 border-b-2 px-5 py-3"
							>
								<div class="flex items-center gap-2.5">
									<span
										class="text-tertiary-500 text-2xl leading-none font-black italic tabular-nums"
									>
										{String(productIndex + 1).padStart(2, '0')}
									</span>
									{#if !printfulFulfillmentAvailable && activeVariant?.partner_provider === 'printful'}
										<span
											class="bg-warning-500 text-surface-950 px-2 py-0.5 text-[0.65rem] font-black tracking-wider uppercase"
										>
											Print Paused
										</span>
									{/if}
								</div>
								<span
									class="bg-primary-500 text-surface-950 px-3 py-1 text-base font-black italic tabular-nums"
								>
									{formatCurrency(activeVariant?.price_cents || 0)}
								</span>
							</div>

							<!-- Image carousel -->
							<div class="bg-surface-900 border-surface-800 relative border-b-2">
								{#if images.length > 0}
									<div class="cinema-rail">
										{#each images as image, index (`${product.id}-${image}`)}
											<button
												type="button"
												class="cinema-slide group/slide"
												onclick={(event) => openLightbox(product, index, event.currentTarget)}
											>
												<span
													class="bg-surface-950 text-surface-50 border-surface-400 absolute right-0 bottom-0 z-10 inline-flex items-center gap-1.5 border-t-2 border-l-2 px-3 py-1.5 text-[0.65rem] font-black tracking-[0.18em] uppercase"
												>
													<IconExpand class="h-3 w-3" aria-hidden="true" />
													Tap to expand<span class="sr-only">, </span>
												</span>
												<img
													src={image}
													alt={`${product.name} image ${index + 1}`}
													class="h-full w-full object-contain p-6 transition duration-300 group-hover/slide:scale-105"
													width="768"
													height="768"
													loading={index === 0 ? 'eager' : 'lazy'}
													decoding="async"
													use:watchImageError={() => markImageFailed(image)}
												/>
											</button>
										{/each}
									</div>
								{:else}
									<div class="flex aspect-square w-full items-center justify-center">
										<IconSparkles class="text-surface-300 h-8 w-8" />
									</div>
								{/if}

								{#if images.length > 1}
									<div class="absolute bottom-2 left-3 flex gap-1.5" aria-hidden="true">
										{#each images as _, i}
											<span class="h-1.5 w-4 {i === 0 ? 'bg-primary-500' : 'bg-surface-700'}"
											></span>
										{/each}
									</div>
								{/if}
							</div>

							<!-- Product details & controls -->
							<div class="flex flex-1 flex-col justify-between gap-5 p-5 sm:p-6 lg:p-4 xl:p-6">
								<div class="flex min-w-0 flex-col gap-2">
									<h3
										class="text-surface-50! m-0 text-2xl leading-tight font-black break-words uppercase"
									>
										{product.name}
									</h3>
									{#if product.description}
										<p class="text-surface-300 m-0 line-clamp-3 text-sm leading-relaxed">
											{product.description}
										</p>
									{/if}
									{#if optionSummary}
										<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.14em] uppercase">
											{optionSummary}
										</p>
									{/if}
								</div>

								<div class="flex flex-col gap-4">
									<!-- Variant selector -->
									{#if (product.variants?.length ?? 0) > 1}
										<div class="flex flex-col gap-2">
											<p
												id={`variant-label-${product.id}`}
												class="text-surface-300 m-0 text-xs font-bold tracking-[0.22em] uppercase"
											>
												Size / Variation
											</p>
											<div
												class="flex flex-wrap gap-1.5"
												role="group"
												aria-labelledby={`variant-label-${product.id}`}
											>
												{#each product.variants as variant (variant.id)}
													{@const isSelected = activeVariant?.id === variant.id}
													<button
														type="button"
														aria-pressed={isSelected}
														class="inline-flex cursor-pointer items-center justify-center border-2 px-3 py-1.5 text-xs font-black tracking-wide uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11 {isSelected
															? 'border-primary-500 bg-primary-500 text-surface-950'
															: 'border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 hover:text-primary-500'}"
														onclick={() => {
															selectedVariantIdByProduct = {
																...selectedVariantIdByProduct,
																[product.id]: variant.id
															};
														}}
													>
														{trimVariantLabel(variant.name, product.name)}
													</button>
												{/each}
											</div>
										</div>
									{/if}

									<!-- Qty + CTA -->
									<div class="flex flex-col gap-3 pt-1 @[23rem]:flex-row @[23rem]:items-stretch">
										<div
											class="border-surface-50 bg-surface-950 flex w-full items-center justify-between border-2 @[23rem]:w-auto"
										>
											<button
												type="button"
												class="text-surface-50 hover:bg-primary-500 hover:text-surface-950 flex h-12 min-h-11 w-11 min-w-11 shrink-0 cursor-pointer items-center justify-center transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
												onclick={() => decrementQty(product.id, product.name)}
												aria-label="Decrease quantity"
											>
												<IconMinus class="h-3.5 w-3.5" />
											</button>
											<span
												class="min-w-9 flex-1 px-1 text-center text-sm font-black tabular-nums @[23rem]:flex-none"
											>
												{selectedQuantity(product.id)}
											</span>
											<button
												type="button"
												class="text-surface-50 hover:bg-primary-500 hover:text-surface-950 flex h-12 min-h-11 w-11 min-w-11 shrink-0 cursor-pointer items-center justify-center transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
												onclick={() => incrementQty(product.id, product.name)}
												aria-label="Increase quantity"
											>
												<IconPlus class="h-3.5 w-3.5" />
											</button>
										</div>

										<button
											type="button"
											class="flex min-h-12 w-full cursor-pointer items-center justify-center gap-2 px-4 py-3 text-sm font-black tracking-wide whitespace-nowrap uppercase transition @[23rem]:w-auto @[23rem]:flex-1 pointer-coarse:min-h-11 {addedProductId ===
											product.id
												? 'bg-secondary-500 text-surface-50'
												: 'bg-primary-500 text-surface-950 hover:bg-tertiary-500'}"
											onclick={() => addToCart(product)}
										>
											{#if addedProductId === product.id}
												<IconShieldCheck class="h-4 w-4 shrink-0" />
												<span class="whitespace-nowrap"
													>{!printfulFulfillmentAvailable &&
													activeVariant?.partner_provider === 'printful'
														? 'Saved!'
														: 'Added!'}</span
												>
											{:else}
												<IconPlus class="h-4 w-4 shrink-0" />
												<span class="whitespace-nowrap"
													>{!printfulFulfillmentAvailable &&
													activeVariant?.partner_provider === 'printful'
														? 'Save to Cart'
														: 'Add to Cart'}</span
												>
											{/if}
										</button>
									</div>
								</div>
							</div>
						</article>
					{/each}
				</div>
			{/if}
		</div>

		<!-- ═══ SIDEBAR (desktop) ════════════════════════════════ -->
		<section class="bg-surface-950 hidden lg:block" aria-label="Shopping cart and impact">
			<div class="sticky top-[var(--app-header-height)] flex flex-col">
				<!-- Cart Block -->
				<section
					bind:this={desktopCartSection}
					class="bg-surface-900 text-surface-50 border-surface-800 border-t-secondary-500 flex flex-col gap-5 border-t-4 border-b-2 p-7"
				>
					<div class="flex items-center justify-between gap-3">
						<div class="flex items-center gap-3">
							<span
								class="bg-primary-500 text-surface-950 flex h-9 w-9 items-center justify-center {cartBounce
									? 'scale-110'
									: ''} transition"
							>
								<IconShoppingBag class="h-4 w-4" />
							</span>
							<h2
								bind:this={desktopCartHeading}
								tabindex="-1"
								class="text-surface-50! m-0 text-xl font-black uppercase italic"
							>
								Cart
							</h2>
						</div>
						<span
							class="bg-primary-500 text-surface-950 px-2.5 py-0.5 text-xs font-black tabular-nums"
						>
							{cartLineCount}
						</span>
					</div>

					{#if ($merchCart ?? []).length === 0}
						<div class="border-surface-800 flex flex-col gap-1.5 border-t-2 pt-5">
							<p class="m-0 text-sm font-black uppercase">Your cart is empty.</p>
							<p class="text-surface-300 m-0 text-xs">Browse the drops on the left to gear up.</p>
						</div>
					{:else}
						<ul class="border-surface-800 m-0 list-none border-t-2 p-0">
							{#each $merchCart as line (line.variantId)}
								{@const qty = Number(line.quantity || 1)}
								{@const thumbUrl = optimizedImageUrl(line.productImageUrl, {
									width: 128,
									quality: 64
								})}
								<li class="border-surface-800 border-b py-3.5">
									<div class="flex items-start gap-3">
										{#if thumbUrl && !failedImageUrls[thumbUrl]}
											<img
												src={thumbUrl}
												alt={line.productName}
												class="bg-surface-950 border-surface-700 h-14 w-14 shrink-0 border object-contain p-1"
												use:watchImageError={() => markImageFailed(thumbUrl)}
											/>
										{:else}
											<div
												class="bg-surface-950 border-surface-700 flex h-14 w-14 shrink-0 items-center justify-center border"
												aria-hidden="true"
											>
												<IconSparkles class="text-surface-300 h-5 w-5" />
											</div>
										{/if}
										<div class="min-w-0 flex-1">
											<p class="m-0 truncate text-sm leading-tight font-black uppercase">
												{line.productName}
											</p>
											<p class="text-surface-400 m-0 mt-0.5 truncate text-xs">{line.variantName}</p>
											<p class="text-primary-500 m-0 mt-1 text-xs font-black tabular-nums">
												{qty} × {formatCurrency(line.priceCents)}
											</p>
											<div class="mt-2 flex items-center">
												<div
													class="border-surface-400 bg-surface-950 inline-flex items-center border-2"
												>
													<button
														type="button"
														class="text-surface-50 enabled:hover:bg-primary-500 enabled:hover:text-surface-950 flex h-8 min-h-8 w-8 min-w-8 shrink-0 items-center justify-center transition enabled:cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:h-11 pointer-coarse:min-h-11 pointer-coarse:w-11 pointer-coarse:min-w-11"
														disabled={qty <= 1}
														onclick={() => setCartLineQuantity(line.variantId, qty - 1)}
														aria-label={`Decrease quantity for ${line.productName}`}
													>
														<IconMinus class="h-3.5 w-3.5" />
													</button>
													<span class="min-w-8 px-1 text-center text-xs font-black tabular-nums">
														{qty}
													</span>
													<button
														type="button"
														class="text-surface-50 enabled:hover:bg-primary-500 enabled:hover:text-surface-950 flex h-8 min-h-8 w-8 min-w-8 shrink-0 items-center justify-center transition enabled:cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:h-11 pointer-coarse:min-h-11 pointer-coarse:w-11 pointer-coarse:min-w-11"
														disabled={qty >= 20}
														onclick={() => setCartLineQuantity(line.variantId, qty + 1)}
														aria-label={`Increase quantity for ${line.productName}`}
													>
														<IconPlus class="h-3.5 w-3.5" />
													</button>
												</div>
											</div>
										</div>
										<button
											type="button"
											data-cart-remove
											class="border-surface-400 text-surface-300 hover:border-primary-500 hover:text-primary-500 flex h-8 min-h-8 w-8 min-w-8 shrink-0 cursor-pointer items-center justify-center border-2 transition pointer-coarse:h-11 pointer-coarse:min-h-11 pointer-coarse:w-11 pointer-coarse:min-w-11"
											onclick={() => removeCartLine(line.variantId, 'desktop')}
											aria-label={`Remove ${line.productName}`}
										>
											<IconX class="h-3.5 w-3.5" />
										</button>
									</div>
								</li>
							{/each}
						</ul>

						<div class="border-surface-800 flex flex-col gap-4 border-t-2 pt-4">
							<div class="flex items-baseline justify-between">
								<span class="text-surface-300 text-xs font-bold tracking-[0.2em] uppercase">
									Subtotal
								</span>
								<strong class="text-primary-500 text-xl font-black italic tabular-nums">
									{formatCurrency(cartTotalCents)}
								</strong>
							</div>
							{#if cartPrintfulCheckoutPaused}
								<div class="bg-warning-500 text-surface-950 p-3.5 text-xs">
									<p class="m-0 font-black uppercase">
										Apparel checkout temporarily paused — your cart is saved
									</p>
									<p class="m-0 mt-1 font-medium">
										{#if cartHasManualItems}
											Remove paused print items to check out in-stock items now, or keep your full
											cart saved.
										{:else}
											No payment will be collected until live carrier fulfillment resumes.
										{/if}
									</p>
								</div>
								<a
									href="/donate"
									class="border-surface-400 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex w-full items-center justify-center gap-2 border-2 px-5 py-3 text-xs font-black tracking-wide uppercase transition hover:no-underline"
								>
									<IconHeart class="h-4 w-4 shrink-0" />
									<span>Donate to street safety</span>
								</a>
							{:else if data.canCheckout}
								<a
									href="/merch/checkout"
									class="group bg-primary-500 text-surface-950 hover:bg-secondary-500 hover:text-surface-50 inline-flex w-full items-center justify-center gap-2 px-5 py-3 text-xs font-black tracking-wide uppercase transition hover:no-underline"
								>
									<span>Proceed to Checkout</span>
									<IconArrowRight class="h-4 w-4 transition group-hover:translate-x-1" />
								</a>
							{:else}
								<div
									class="bg-surface-950 text-primary-500 border-surface-800 border p-3.5 text-xs font-bold"
								>
									Checkout will be available once Stripe is connected.
								</div>
							{/if}
						</div>
					{/if}
				</section>

				<!-- Mission impact block -->
				<section
					class="bg-surface-900 text-surface-50 border-t-tertiary-500 flex flex-col gap-5 border-t-4 p-7"
				>
					<p class="text-tertiary-300 m-0 text-xs font-black tracking-[0.22em] uppercase">
						Every order counts
					</p>
					<div class="flex flex-col gap-4">
						<div class="flex items-start gap-3.5">
							<span
								class="bg-surface-950 text-primary-500 border-surface-700 flex h-9 w-9 shrink-0 items-center justify-center border"
							>
								<IconBike class="h-4 w-4" />
							</span>
							<div>
								<p class="m-0 text-sm font-black uppercase">Wear the Mission</p>
								<p class="text-surface-300 m-0 mt-0.5 text-xs leading-snug font-medium">
									This gear shows up loud for safer streets and a stronger bike culture — everywhere
									you ride.
								</p>
							</div>
						</div>
						<div class="flex items-start gap-3.5">
							<span
								class="bg-surface-950 text-primary-500 border-surface-700 flex h-9 w-9 shrink-0 items-center justify-center border"
							>
								<IconShieldCheck class="h-4 w-4" />
							</span>
							<div>
								<p class="m-0 text-sm font-black uppercase">Feel Good Checkout</p>
								<p class="text-surface-300 m-0 mt-0.5 text-xs leading-snug font-medium">
									Every purchase directly backs real, local advocacy. No middlemen. No fluff.
								</p>
							</div>
						</div>
					</div>
					{#if data.isAdmin}
						<a
							href="/merch/manage"
							class="border-surface-400 text-surface-200 hover:border-primary-500 hover:text-primary-500 inline-flex w-full items-center justify-center border-2 px-4 py-2.5 text-xs font-black tracking-[0.18em] uppercase transition hover:no-underline pointer-coarse:min-h-11"
						>
							Manage Merch Store
						</a>
					{/if}
				</section>
			</div>
		</section>
	</section>
</div>

<!-- ═══ MOBILE STICKY CART BAR ══════════════════════════════════ -->
<div
	class="bg-secondary-500 text-surface-50 border-primary-500 fixed right-0 bottom-0 left-0 z-50 border-t-[3px] lg:hidden"
>
	<div class="flex items-center justify-between gap-3 px-4 py-3">
		<button
			type="button"
			class="text-surface-50 flex flex-1 cursor-pointer items-center gap-3 text-left pointer-coarse:min-h-11"
			aria-haspopup="dialog"
			aria-controls="mobile-cart-dialog"
			aria-expanded={mobileCartOpen}
			onclick={(event) => openMobileCart(event.currentTarget)}
		>
			<span
				class="bg-primary-500 text-surface-950 relative flex h-9 w-9 items-center justify-center"
			>
				<IconShoppingBag class="h-4 w-4" />
				{#if cartLineCount > 0}
					<span
						class="bg-tertiary-500 text-surface-950 absolute -top-1.5 -right-1.5 px-1.5 text-[0.65rem] font-black"
					>
						{cartLineCount}
					</span>
				{/if}
			</span>
			<span class="text-xs font-black tracking-wide uppercase">
				{cartLineCount === 0
					? 'Your cart is empty'
					: `${cartLineCount} item${cartLineCount > 1 ? 's' : ''} · ${formatCurrency(cartTotalCents)}`}
			</span>
		</button>
		{#if cartLineCount > 0}
			{#if cartPrintfulCheckoutPaused}
				<a
					href="/donate"
					class="bg-warning-500 text-surface-950 inline-flex items-center gap-1.5 px-4 py-2.5 text-xs font-black tracking-wide uppercase hover:no-underline pointer-coarse:min-h-11"
				>
					<span>Paused · Donate</span>
				</a>
			{:else if data.canCheckout}
				<a
					href="/merch/checkout"
					class="bg-primary-500 text-surface-950 inline-flex items-center gap-1.5 px-4 py-2.5 text-xs font-black tracking-wide uppercase hover:no-underline pointer-coarse:min-h-11"
				>
					<span>Checkout</span>
					<IconArrowRight class="h-3.5 w-3.5" />
				</a>
			{:else}
				<span class="text-xs font-bold uppercase opacity-75">Stripe pending</span>
			{/if}
		{/if}
	</div>
</div>

<dialog
	id="mobile-cart-dialog"
	bind:this={mobileCartDialog}
	class="bg-secondary-500 text-surface-50 border-primary-500 fixed inset-x-0 top-auto bottom-0 m-0 max-h-[80vh] w-full max-w-none overflow-hidden border-t-[3px] p-0 shadow-2xl backdrop:bg-black/60"
	aria-modal="true"
	aria-labelledby="mobile-cart-heading"
	onclick={handleMobileCartClick}
	onclose={handleMobileCartClose}
>
	<div class="flex max-h-[80vh] flex-col">
		<LiveStatusRegion
			id="merch-mobile-cart-live-status"
			message={modalCartStatus.message}
			announceKey={modalCartStatus.seq}
		/>
		<div class="border-surface-950 flex items-center justify-between border-b-2 px-5 py-4">
			<div class="flex items-center gap-2">
				<IconShoppingBag class="text-primary-500 h-4 w-4" />
				<h2
					id="mobile-cart-heading"
					class="text-surface-50! m-0 text-sm font-black tracking-[0.18em] uppercase"
				>
					Cart — {cartLineCount} items
				</h2>
			</div>
			<button
				type="button"
				bind:this={mobileCartCloseButton}
				class="border-surface-50 text-surface-50 hover:bg-surface-950 flex h-8 w-8 cursor-pointer items-center justify-center border-2 pointer-coarse:h-11 pointer-coarse:w-11"
				onclick={closeMobileCart}
				aria-label="Close cart"
			>
				<IconX class="h-4 w-4" />
			</button>
		</div>

		<div class="max-h-72 overflow-y-auto overscroll-contain px-5 py-2">
			{#if ($merchCart ?? []).length === 0}
				<p class="py-4 text-center text-sm font-bold uppercase">Your cart is empty.</p>
			{:else}
				{#each $merchCart as line (line.variantId)}
					{@const qty = Number(line.quantity || 1)}
					{@const thumbUrl = optimizedImageUrl(line.productImageUrl, {
						width: 128,
						quality: 64
					})}
					<div class="border-secondary-300/40 flex items-start gap-3 border-b py-3">
						{#if thumbUrl && !failedImageUrls[thumbUrl]}
							<img
								src={thumbUrl}
								alt={line.productName}
								class="bg-surface-50 h-12 w-12 shrink-0 object-contain p-1"
								use:watchImageError={() => markImageFailed(thumbUrl)}
							/>
						{:else}
							<div
								class="bg-surface-950 border-surface-700 flex h-12 w-12 shrink-0 items-center justify-center border"
								aria-hidden="true"
							>
								<IconSparkles class="text-surface-300 h-5 w-5" />
							</div>
						{/if}
						<div class="min-w-0 flex-1">
							<p class="m-0 truncate text-sm font-black uppercase">{line.productName}</p>
							<p class="m-0 text-xs opacity-85">{line.variantName}</p>
							<p class="text-primary-500 m-0 mt-0.5 text-xs font-black tabular-nums">
								{qty} × {formatCurrency(line.priceCents)}
							</p>
							<div class="mt-2 flex items-center">
								<div class="border-surface-50 bg-surface-950 inline-flex items-center border-2">
									<button
										type="button"
										class="text-surface-50 enabled:hover:bg-primary-500 enabled:hover:text-surface-950 flex h-8 min-h-8 w-8 min-w-8 shrink-0 items-center justify-center transition enabled:cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:h-11 pointer-coarse:min-h-11 pointer-coarse:w-11 pointer-coarse:min-w-11"
										disabled={qty <= 1}
										onclick={() => setCartLineQuantity(line.variantId, qty - 1)}
										aria-label={`Decrease quantity for ${line.productName}`}
									>
										<IconMinus class="h-3.5 w-3.5" />
									</button>
									<span
										class="text-surface-50 min-w-8 px-1 text-center text-xs font-black tabular-nums"
									>
										{qty}
									</span>
									<button
										type="button"
										class="text-surface-50 enabled:hover:bg-primary-500 enabled:hover:text-surface-950 flex h-8 min-h-8 w-8 min-w-8 shrink-0 items-center justify-center transition enabled:cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:h-11 pointer-coarse:min-h-11 pointer-coarse:w-11 pointer-coarse:min-w-11"
										disabled={qty >= 20}
										onclick={() => setCartLineQuantity(line.variantId, qty + 1)}
										aria-label={`Increase quantity for ${line.productName}`}
									>
										<IconPlus class="h-3.5 w-3.5" />
									</button>
								</div>
							</div>
						</div>
						<button
							type="button"
							data-cart-remove
							class="border-surface-50 text-surface-50 hover:bg-surface-950 flex h-8 min-h-8 w-8 min-w-8 shrink-0 cursor-pointer items-center justify-center border-2 transition pointer-coarse:h-11 pointer-coarse:min-h-11 pointer-coarse:w-11 pointer-coarse:min-w-11"
							onclick={() => removeCartLine(line.variantId, 'mobile')}
							aria-label={`Remove ${line.productName}`}
						>
							<IconX class="h-3.5 w-3.5" />
						</button>
					</div>
				{/each}
			{/if}
		</div>

		{#if ($merchCart ?? []).length > 0}
			<div class="border-surface-950 flex flex-col gap-3 border-t-2 p-5">
				<div class="flex items-baseline justify-between">
					<span class="text-xs font-bold tracking-[0.18em] uppercase">Subtotal</span>
					<strong class="text-primary-500 text-xl font-black italic">
						{formatCurrency(cartTotalCents)}
					</strong>
				</div>
				{#if cartPrintfulCheckoutPaused}
					<div class="bg-warning-500 text-surface-950 p-3 text-xs">
						<p class="m-0 font-black uppercase">
							Apparel checkout temporarily paused — your cart is saved
						</p>
						<p class="m-0 mt-1 font-medium">
							{#if cartHasManualItems}
								Remove paused print items to check out in-stock items now, or keep your cart saved.
							{:else}
								No payment will be collected until live carrier fulfillment resumes.
							{/if}
						</p>
					</div>
					<a
						href="/donate"
						class="bg-primary-500 text-surface-950 inline-flex w-full items-center justify-center gap-2 px-6 py-4 text-sm font-black tracking-wide uppercase hover:no-underline"
					>
						<IconHeart class="h-4 w-4" />
						<span>Donate to street safety</span>
					</a>
				{:else if data.canCheckout}
					<a
						href="/merch/checkout"
						class="bg-primary-500 text-surface-950 inline-flex w-full items-center justify-center gap-2 px-6 py-4 text-sm font-black tracking-wide uppercase hover:no-underline"
					>
						<span>Proceed to Checkout</span>
						<IconArrowRight class="h-4 w-4" />
					</a>
				{:else}
					<div class="bg-surface-950 text-primary-500 p-3 text-xs font-bold">
						Checkout will be available once Stripe is connected.
					</div>
				{/if}
			</div>
		{/if}
	</div>
</dialog>

<!-- ═══ LIGHTBOX ════════════════════════════════════════════════ -->
{#if lightboxOpen}
	<dialog
		id="merch-lightbox-dialog"
		bind:this={lightboxDialog}
		aria-label={lightboxProductName}
		onclose={closeLightbox}
		onkeydown={onLightboxKeydown}
		onclick={handleLightboxClick}
		class="backdrop:bg-surface-950/95 fixed inset-0 m-auto max-h-[94dvh] w-[calc(100%-2rem)] max-w-4xl overscroll-contain bg-transparent p-0"
	>
		<div class="bg-surface-950 border-primary-500 grid gap-4 border-[3px] p-5">
			<div class="border-surface-800 flex items-center justify-between gap-4 border-b-2 pb-3">
				<div>
					<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
						Merch Gallery
					</p>
					<h3 class="text-surface-50! m-0 text-xl font-black uppercase">{lightboxProductName}</h3>
				</div>
				<button
					type="button"
					class="border-surface-50 text-surface-50 hover:bg-primary-500 hover:text-surface-950 flex h-10 w-10 cursor-pointer items-center justify-center border-2 transition pointer-coarse:h-11 pointer-coarse:w-11"
					onclick={closeLightbox}
					aria-label="Close gallery"
				>
					<IconX class="h-5 w-5" />
				</button>
			</div>

			<div class="bg-surface-900 relative aspect-square max-h-[65vh] w-full overflow-hidden">
				{#if activeLightboxImages.length > 0}
					{@const currentLightboxImage = activeLightboxImages[activeLightboxIndex]}
					<img
						src={currentLightboxImage}
						alt={`${lightboxProductName} image ${activeLightboxIndex + 1}`}
						class="h-full w-full object-contain p-4"
						use:watchImageError={() => markImageFailed(currentLightboxImage)}
					/>
				{:else}
					<div class="flex h-full w-full items-center justify-center">
						<IconSparkles class="text-surface-300 h-8 w-8" />
					</div>
				{/if}
				{#if activeLightboxImages.length > 1}
					<button
						type="button"
						class="bg-surface-950 text-primary-500 border-primary-500 hover:bg-primary-500 hover:text-surface-950 absolute top-1/2 left-3 flex h-11 w-11 -translate-y-1/2 cursor-pointer items-center justify-center border-2 transition"
						onclick={prevLightbox}
						aria-label="Previous image"
					>
						<IconChevronLeft class="h-5 w-5" />
					</button>
					<button
						type="button"
						class="bg-surface-950 text-primary-500 border-primary-500 hover:bg-primary-500 hover:text-surface-950 absolute top-1/2 right-3 flex h-11 w-11 -translate-y-1/2 cursor-pointer items-center justify-center border-2 transition"
						onclick={nextLightbox}
						aria-label="Next image"
					>
						<IconChevronRight class="h-5 w-5" />
					</button>
				{/if}
			</div>

			{#if activeLightboxImages.length > 1}
				<div class="flex gap-2 overflow-x-auto pb-1">
					{#each activeLightboxImages as image, index (`${image}-${index}`)}
						<button
							type="button"
							class="bg-surface-900 h-16 w-16 shrink-0 cursor-pointer border-2 p-1 transition {index ===
							activeLightboxIndex
								? 'border-primary-500 opacity-100'
								: 'border-surface-500 opacity-80 hover:opacity-100'}"
							onclick={() => (lightboxIndex = index)}
							aria-pressed={index === activeLightboxIndex}
							aria-label={`View image ${index + 1}`}
						>
							<img
								src={image}
								alt={`${lightboxProductName} thumbnail ${index + 1}`}
								class="h-full w-full object-contain"
								use:watchImageError={() => markImageFailed(image)}
							/>
						</button>
					{/each}
				</div>
			{/if}
		</div>
	</dialog>
{/if}

<style>
	.cinema-rail {
		display: grid;
		grid-auto-flow: column;
		grid-auto-columns: 100%;
		overflow-x: auto;
		scroll-snap-type: x mandatory;
		scrollbar-width: none;
	}
	.cinema-rail::-webkit-scrollbar {
		display: none;
	}
	.cinema-slide {
		position: relative;
		aspect-ratio: 1 / 1;
		scroll-snap-align: start;
		overflow: hidden;
		cursor: pointer;
	}
</style>
