<script lang="ts">
	import { browser } from '$app/env';
	import { onMount, type Snippet } from 'svelte';
	import IconMove from '@lucide/svelte/icons/move';
	import { isValidLatLng, loadLeaflet, parseCoordinate } from '#lib/map/leaflet';
	import type { LeafletMapInstance, LeafletMarkerInstance, LeafletModule } from '#lib/map/types';

	type RegionLabelProps =
		{ regionLabel: string; labelledBy?: string } | { regionLabel?: string; labelledBy: string };

	type StaticMarkerCoords = {
		lat: number | string;
		lng: number | string;
	};

	type Props = RegionLabelProps & {
		canvasLabel?: string;
		center?: [number, number];
		zoom?: number;
		maxZoom?: number;
		scrollWheelZoom?: boolean;
		cooperativeGestures?: boolean;
		singleFingerPan?: boolean;
		lazy?: boolean;
		lazyRootMargin?: string;
		cluster?: boolean;
		staticMarker?: StaticMarkerCoords | null;
		skipLabel?: string;
		skipTargetId?: string;
		shellClass?: string;
		canvasWrapperClass?: string;
		canvasClass?: string;
		onReady?: (ctx: { map: LeafletMapInstance; L: LeafletModule }) => void | (() => void);
		overlay?: Snippet;
		afterCanvas?: Snippet;
	};

	let {
		regionLabel,
		labelledBy,
		canvasLabel,
		center = [37.8, -96],
		zoom = 13,
		maxZoom = 19,
		scrollWheelZoom = true,
		cooperativeGestures = true,
		singleFingerPan = $bindable(false),
		lazy = false,
		lazyRootMargin = '250px',
		cluster = false,
		staticMarker = null,
		skipLabel = 'Skip map controls',
		skipTargetId,
		shellClass = '',
		canvasWrapperClass = '',
		canvasClass = 'h-72 w-full',
		onReady,
		overlay,
		afterCanvas
	}: Props = $props();

	const uid = $props.id();
	const fallbackSkipTargetId = `${uid}-after-map`;
	const resolvedSkipTargetId = $derived(skipTargetId || fallbackSkipTargetId);

	const trimmedRegionLabel = $derived(typeof regionLabel === 'string' ? regionLabel.trim() : '');
	const trimmedLabelledBy = $derived(typeof labelledBy === 'string' ? labelledBy.trim() : '');
	const resolvedCanvasLabel = $derived.by(() => {
		if (typeof canvasLabel === 'string' && canvasLabel.trim()) return canvasLabel.trim();
		if (trimmedRegionLabel) {
			return `${trimmedRegionLabel} — interactive map canvas, use arrow keys to pan and plus or minus keys to zoom`;
		}
		return '';
	});

	let shellEl = $state<HTMLDivElement | null>(null);
	let mapEl = $state<HTMLDivElement | null>(null);
	let shouldMountMap = $state(false);
	let mapInstance = $state<LeafletMapInstance | null>(null);
	let leafletRef = $state<LeafletModule | null>(null);
	let isTouchDevice = $state(false);
	let showGestureHint = $state(false);
	let topObstructionPx = $state(0);
	let bottomObstructionPx = $state(0);
	let hintTimer: ReturnType<typeof setTimeout> | undefined;
	let decorativeMarker: LeafletMarkerInstance | null = null;
	let readyCleanup: void | (() => void);

	function prefersReducedMotion(): boolean {
		if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
		return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
	}

	function detectTouchCapable(): boolean {
		if (typeof window === 'undefined') return false;
		if (
			typeof window.matchMedia === 'function' &&
			window.matchMedia('(pointer: coarse), (any-pointer: coarse)').matches
		) {
			return true;
		}
		return 'ontouchstart' in window || (navigator?.maxTouchPoints ?? 0) > 0;
	}

	function hideGestureHint() {
		clearTimeout(hintTimer);
		showGestureHint = false;
	}

	function triggerGestureHint() {
		syncShellObstructions();
		clearTimeout(hintTimer);
		showGestureHint = true;
		hintTimer = setTimeout(() => {
			showGestureHint = false;
		}, 1800);
	}

	function syncShellObstructions() {
		if (typeof window === 'undefined' || !shellEl || !mapEl) return;
		const canvasRect = mapEl.getBoundingClientRect();
		if (canvasRect.width <= 0 || canvasRect.height <= 0) {
			if (topObstructionPx !== 0) topObstructionPx = 0;
			if (bottomObstructionPx !== 0) bottomObstructionPx = 0;
			return;
		}

		let nextTop = 0;
		if (!shellEl.closest('[role="dialog"]')) {
			const appHeader = document.querySelector('.app-header');
			if (appHeader instanceof HTMLElement) {
				const headerPos = window.getComputedStyle(appHeader).position;
				if (headerPos === 'sticky' || headerPos === 'fixed') {
					const headerBottom = Math.max(0, appHeader.getBoundingClientRect().bottom);
					const rawTopOverlap = Math.max(0, Math.ceil(headerBottom - canvasRect.top));
					if (rawTopOverlap > 0) {
						let maxControlSpan = 0;
						const leafletTopEl = mapEl.querySelector<HTMLElement>('.leaflet-top');
						if (leafletTopEl) {
							const ltTop = leafletTopEl.getBoundingClientRect().top;
							for (const ctrl of leafletTopEl.querySelectorAll<HTMLElement>('.leaflet-control')) {
								const ctrlRect = ctrl.getBoundingClientRect();
								if (ctrlRect.height > 0) {
									maxControlSpan = Math.max(maxControlSpan, Math.ceil(ctrlRect.bottom - ltTop));
								}
							}
						}
						const panToggleEl = shellEl.querySelector<HTMLElement>('.map-pan-toggle');
						if (panToggleEl) {
							const panRect = panToggleEl.getBoundingClientRect();
							if (panRect.height > 0) {
								maxControlSpan = Math.max(maxControlSpan, 10 + Math.ceil(panRect.height));
							}
						}
						if (maxControlSpan <= 0) {
							maxControlSpan = isTouchDevice ? 102 : 76;
						}
						const attrEl = mapEl.querySelector<HTMLElement>('.leaflet-control-attribution');
						const attrRect = attrEl?.getBoundingClientRect();
						const attrTopInCanvas =
							attrRect && attrRect.height > 0
								? Math.max(0, Math.floor(attrRect.top - canvasRect.top))
								: Math.max(0, Math.floor(canvasRect.height - 24));
						const maxTopObstruction = Math.max(0, attrTopInCanvas - maxControlSpan - 4);
						nextTop = Math.min(rawTopOverlap, maxTopObstruction);
					}
				}
			}
		}

		let nextBottom = 0;
		const inspectorEl = shellEl.querySelector<HTMLElement>('[data-map-inspector]');
		if (inspectorEl) {
			const ir = inspectorEl.getBoundingClientRect();
			if (ir.height > 0 && ir.top < canvasRect.bottom && ir.bottom > canvasRect.top) {
				const rawBottomOverlap = Math.max(0, Math.ceil(canvasRect.bottom - ir.top));
				const maxBottomObstruction = Math.max(0, Math.floor(canvasRect.height - nextTop - 64));
				nextBottom = Math.min(rawBottomOverlap, maxBottomObstruction);
			}
		}

		if (topObstructionPx !== nextTop) topObstructionPx = nextTop;
		if (bottomObstructionPx !== nextBottom) bottomObstructionPx = nextBottom;
	}

	function isInteractiveControlTarget(target: EventTarget | null): boolean {
		if (!(target instanceof Element)) return false;
		return Boolean(
			target.closest('button, a, input, select, textarea, [role="button"], .leaflet-control')
		);
	}

	function syncCooperativeState(
		map: LeafletMapInstance | null,
		cooperative: boolean,
		directPan: boolean,
		touchCapable: boolean
	) {
		const container = map?.getContainer?.();
		if (!map || !container) return;
		const lockSingleFingerTouch = cooperative && !directPan;
		container.classList.toggle('leaflet-cooperative-touch', lockSingleFingerTouch);
		map.touchZoom?.enable?.();
		if (!lockSingleFingerTouch) {
			map.dragging?.enable?.();
			hideGestureHint();
		} else if (touchCapable) {
			map.dragging?.disable?.();
		} else {
			map.dragging?.enable?.();
			container.classList.add('leaflet-cooperative-touch');
		}
	}

	$effect(() => {
		if (!trimmedRegionLabel && !trimmedLabelledBy) {
			console.warn(
				'AccessibleMapShell requires a non-empty `regionLabel` or `labelledBy` prop for WCAG 4.1.2.'
			);
		}
	});

	function applyDecorativeMarkerSemantics(marker: LeafletMarkerInstance | null) {
		const el = marker?.getElement?.();
		if (!el) return;
		if (el.tagName === 'IMG') {
			el.setAttribute('alt', '');
		}
		el.removeAttribute('title');
		el.removeAttribute('tabindex');
		el.removeAttribute('role');
	}

	function syncStaticMarker(
		L: LeafletModule | null,
		map: LeafletMapInstance | null,
		coords: StaticMarkerCoords | null
	) {
		if (!L || !map) return;
		if (!coords || !isValidLatLng(coords.lat, coords.lng)) {
			if (decorativeMarker) {
				decorativeMarker.remove();
				decorativeMarker = null;
			}
			return;
		}
		const lat = parseCoordinate(coords.lat);
		const lng = parseCoordinate(coords.lng);
		if (lat === null || lng === null) return;

		if (!decorativeMarker) {
			decorativeMarker = L.marker([lat, lng], {
				interactive: false,
				keyboard: false,
				alt: '',
				title: ''
			}).addTo(map);
		} else {
			decorativeMarker.setLatLng([lat, lng]);
		}
		applyDecorativeMarkerSemantics(decorativeMarker);
	}

	function handleSkipClick(event: MouseEvent) {
		if (typeof document === 'undefined') return;
		const target = document.getElementById(resolvedSkipTargetId);
		if (!target) return;
		event.preventDefault();
		target.focus();
	}

	function triggerLazyMount() {
		if (!shouldMountMap) {
			shouldMountMap = true;
		}
	}

	onMount(() => {
		if (!browser) return;
		isTouchDevice = detectTouchCapable();
		const mql =
			typeof window.matchMedia === 'function'
				? window.matchMedia('(pointer: coarse), (any-pointer: coarse)')
				: null;
		const handlePointerChange = () => {
			isTouchDevice = detectTouchCapable();
		};
		mql?.addEventListener?.('change', handlePointerChange);

		if (!lazy || typeof IntersectionObserver === 'undefined' || !shellEl) {
			shouldMountMap = true;
			return () => {
				mql?.removeEventListener?.('change', handlePointerChange);
			};
		}

		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((entry) => entry.isIntersecting)) {
					observer.disconnect();
					shouldMountMap = true;
				}
			},
			{ rootMargin: lazyRootMargin }
		);
		observer.observe(shellEl);

		return () => {
			observer.disconnect();
			mql?.removeEventListener?.('change', handlePointerChange);
		};
	});

	$effect(() => {
		if (!browser || !shouldMountMap || !mapEl || mapInstance) return;

		let cancelled = false;
		void (async () => {
			try {
				const L = (await loadLeaflet({ cluster })) as LeafletModule;
				if (cancelled || !mapEl || mapInstance) return;

				const initialLat =
					staticMarker && isValidLatLng(staticMarker.lat, staticMarker.lng)
						? (parseCoordinate(staticMarker.lat) ?? center[0])
						: center[0];
				const initialLng =
					staticMarker && isValidLatLng(staticMarker.lat, staticMarker.lng)
						? (parseCoordinate(staticMarker.lng) ?? center[1])
						: center[1];

				const reducedMotion = prefersReducedMotion();
				const touchNow = detectTouchCapable();
				isTouchDevice = touchNow;

				const createdMap = L.map(mapEl, {
					scrollWheelZoom,
					dragging: !(cooperativeGestures && !singleFingerPan && touchNow),
					touchZoom: true,
					zoomAnimation: !reducedMotion,
					fadeAnimation: !reducedMotion,
					markerZoomAnimation: !reducedMotion
				}).setView([initialLat, initialLng], zoom, { animate: false });

				L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
					maxZoom,
					attribution: '&copy; OpenStreetMap contributors'
				}).addTo(createdMap);

				leafletRef = L;
				mapInstance = createdMap;

				syncCooperativeState(createdMap, cooperativeGestures, singleFingerPan, touchNow);
				syncStaticMarker(L, createdMap, staticMarker);
				readyCleanup = onReady?.({ map: createdMap, L });

				const containerEl = createdMap.getContainer?.();
				let lastTouchTime = 0;
				let touchStartPoint: { x: number; y: number } | null = null;
				let multiTouchGesture = false;

				const handleTouchStart = (event: TouchEvent) => {
					lastTouchTime = Date.now();
					if (!isTouchDevice) {
						isTouchDevice = true;
					}
					if (!cooperativeGestures || singleFingerPan) {
						touchStartPoint = null;
						multiTouchGesture = false;
						return;
					}
					createdMap.dragging?.disable?.();
					containerEl?.classList.add('leaflet-cooperative-touch');

					if (event.touches.length >= 2) {
						multiTouchGesture = true;
						touchStartPoint = null;
						hideGestureHint();
						return;
					}
					if (event.touches.length === 1 && !isInteractiveControlTarget(event.target)) {
						multiTouchGesture = false;
						touchStartPoint = {
							x: event.touches[0].clientX,
							y: event.touches[0].clientY
						};
					} else {
						touchStartPoint = null;
					}
				};

				const handleTouchMove = (event: TouchEvent) => {
					if (!cooperativeGestures || singleFingerPan) return;
					if (event.touches.length >= 2) {
						multiTouchGesture = true;
						touchStartPoint = null;
						hideGestureHint();
						return;
					}
					if (!multiTouchGesture && touchStartPoint && event.touches.length === 1) {
						const dx = event.touches[0].clientX - touchStartPoint.x;
						const dy = event.touches[0].clientY - touchStartPoint.y;
						if (Math.hypot(dx, dy) >= 10) {
							triggerGestureHint();
							touchStartPoint = null;
						}
					}
				};

				const handleTouchEnd = (event: TouchEvent) => {
					if (event.touches.length === 0) {
						touchStartPoint = null;
						multiTouchGesture = false;
					}
				};

				const handleMouseDown = () => {
					if (!cooperativeGestures || singleFingerPan) return;
					if (Date.now() - lastTouchTime > 600) {
						createdMap.dragging?.enable?.();
						containerEl?.classList.add('leaflet-cooperative-touch');
					}
				};

				const handleKeyDown = (event: KeyboardEvent) => {
					if (event.key === 'Enter' || event.key === ' ') {
						const dragHandler = createdMap.dragging as
							{ moving?: () => boolean; _draggable?: { _moved?: boolean } } | undefined;
						if (dragHandler?._draggable && !dragHandler.moving?.()) {
							dragHandler._draggable._moved = false;
						}
					}
				};

				containerEl?.addEventListener('touchstart', handleTouchStart, {
					capture: true,
					passive: true
				});
				containerEl?.addEventListener('touchmove', handleTouchMove, {
					capture: true,
					passive: true
				});
				containerEl?.addEventListener('touchend', handleTouchEnd, {
					capture: true,
					passive: true
				});
				containerEl?.addEventListener('touchcancel', handleTouchEnd, {
					capture: true,
					passive: true
				});
				containerEl?.addEventListener('mousedown', handleMouseDown, {
					capture: true
				});
				containerEl?.addEventListener('keydown', handleKeyDown, {
					capture: true
				});

				let resizeObserver: ResizeObserver | null = null;
				if (typeof ResizeObserver !== 'undefined' && mapEl) {
					resizeObserver = new ResizeObserver(() => {
						if (!cancelled) {
							createdMap.invalidateSize();
							syncShellObstructions();
						}
					});
					resizeObserver.observe(mapEl);
				}

				syncShellObstructions();

				const prevCleanup = readyCleanup;
				readyCleanup = () => {
					resizeObserver?.disconnect();
					containerEl?.removeEventListener('touchstart', handleTouchStart, true);
					containerEl?.removeEventListener('touchmove', handleTouchMove, true);
					containerEl?.removeEventListener('touchend', handleTouchEnd, true);
					containerEl?.removeEventListener('touchcancel', handleTouchEnd, true);
					containerEl?.removeEventListener('mousedown', handleMouseDown, true);
					containerEl?.removeEventListener('keydown', handleKeyDown, true);
					if (typeof prevCleanup === 'function') {
						prevCleanup();
					}
				};

				window.setTimeout(() => {
					if (!cancelled) {
						createdMap.invalidateSize();
					}
				}, 100);
			} catch (error) {
				console.warn('Unable to initialize accessible Leaflet map', error);
			}
		})();

		return () => {
			cancelled = true;
		};
	});

	$effect(() => {
		syncCooperativeState(mapInstance, cooperativeGestures, singleFingerPan, isTouchDevice);
	});

	$effect(() => {
		void mapInstance;
		void isTouchDevice;
		void cooperativeGestures;
		void singleFingerPan;
		void showGestureHint;
		syncShellObstructions();
	});

	onMount(() => {
		if (!browser) return;
		const handleViewportChange = () => {
			syncShellObstructions();
		};
		window.addEventListener('scroll', handleViewportChange, { passive: true, capture: true });
		window.addEventListener('resize', handleViewportChange, { passive: true });

		let obstructionResizeObserver: ResizeObserver | null = null;
		if (typeof ResizeObserver !== 'undefined') {
			obstructionResizeObserver = new ResizeObserver(handleViewportChange);
			if (shellEl) obstructionResizeObserver.observe(shellEl);
			if (mapEl) obstructionResizeObserver.observe(mapEl);
			const appHeader = document.querySelector('.app-header');
			if (appHeader instanceof HTMLElement) {
				obstructionResizeObserver.observe(appHeader);
			}
			const inspectorEl = shellEl?.querySelector<HTMLElement>('[data-map-inspector]');
			if (inspectorEl) {
				obstructionResizeObserver.observe(inspectorEl);
			}
		}

		let inspectorMutationObserver: MutationObserver | null = null;
		const inspectorEl = shellEl?.querySelector<HTMLElement>('[data-map-inspector]');
		if (typeof MutationObserver !== 'undefined' && inspectorEl) {
			inspectorMutationObserver = new MutationObserver(handleViewportChange);
			inspectorMutationObserver.observe(inspectorEl, {
				attributes: true,
				subtree: true,
				attributeFilter: ['class', 'open']
			});
		}

		syncShellObstructions();

		return () => {
			window.removeEventListener('scroll', handleViewportChange, true);
			window.removeEventListener('resize', handleViewportChange);
			obstructionResizeObserver?.disconnect();
			inspectorMutationObserver?.disconnect();
		};
	});

	$effect(() => {
		const coords = staticMarker;
		if (!mapInstance || !leafletRef) return;
		syncStaticMarker(leafletRef, mapInstance, coords);
		if (coords && isValidLatLng(coords.lat, coords.lng)) {
			const lat = parseCoordinate(coords.lat);
			const lng = parseCoordinate(coords.lng);
			if (lat !== null && lng !== null) {
				mapInstance.setView([lat, lng], zoom, { animate: !prefersReducedMotion() });
			}
		}
	});

	onMount(() => {
		return () => {
			clearTimeout(hintTimer);
			try {
				if (typeof readyCleanup === 'function') {
					readyCleanup();
				}
				decorativeMarker = null;
				mapInstance?.remove?.();
				mapInstance = null;
			} catch {}
		};
	});
</script>

<div
	bind:this={shellEl}
	role="region"
	aria-labelledby={trimmedLabelledBy || undefined}
	aria-label={!trimmedLabelledBy && trimmedRegionLabel ? trimmedRegionLabel : undefined}
	data-lat={staticMarker ? String(staticMarker.lat) : undefined}
	data-lng={staticMarker ? String(staticMarker.lng) : undefined}
	style:--map-top-obstruction={`${topObstructionPx}px`}
	style:--map-bottom-obstruction={`${bottomObstructionPx}px`}
	class={`accessible-map-shell relative isolate z-0 max-w-full min-w-0 ${shellClass}`}
	onfocusin={triggerLazyMount}
>
	<a
		href={`#${resolvedSkipTargetId}`}
		class="skip-map-controls focus:bg-primary-500 focus:text-surface-950 focus:border-surface-950 sr-only focus:not-sr-only focus:absolute focus:top-[calc(0.5rem+var(--map-top-obstruction,0px))] focus:left-2 focus:z-[1100] focus:inline-flex focus:min-h-8 focus:items-center focus:border-2 focus:px-3 focus:py-1.5 focus:text-xs focus:font-black focus:tracking-wider focus:uppercase focus:no-underline focus:outline-none"
		onclick={handleSkipClick}
	>
		{skipLabel}
	</a>

	<div class={`relative w-full ${canvasWrapperClass}`}>
		<div
			bind:this={mapEl}
			role="group"
			aria-label={resolvedCanvasLabel || undefined}
			aria-labelledby={!resolvedCanvasLabel && trimmedLabelledBy ? trimmedLabelledBy : undefined}
			class={canvasClass}
		></div>
		{#if cooperativeGestures && isTouchDevice}
			<div
				class="pointer-events-none absolute top-[calc(0.625rem+var(--map-top-obstruction,0px))] right-2.5 z-[1020] flex justify-end"
			>
				<button
					type="button"
					class="map-pan-toggle pointer-events-auto"
					aria-pressed={singleFingerPan}
					onclick={() => {
						singleFingerPan = !singleFingerPan;
						if (singleFingerPan) {
							hideGestureHint();
						}
					}}
				>
					<IconMove class="h-4 w-4 shrink-0" aria-hidden="true" />
					<span>Pan map</span>
				</button>
			</div>
		{/if}
		{#if cooperativeGestures && !singleFingerPan && showGestureHint}
			<div
				role="status"
				aria-live="polite"
				style:bottom={bottomObstructionPx > 0
					? `${Math.max(36, bottomObstructionPx + 12)}px`
					: undefined}
				class="pointer-events-none absolute inset-x-3 bottom-9 z-[1020] flex justify-center"
			>
				<p class="map-gesture-hint m-0">Use two fingers to move the map, or activate Pan map</p>
			</div>
		{/if}
		{#if overlay}
			{@render overlay()}
		{/if}
	</div>

	{#if afterCanvas}
		{@render afterCanvas()}
	{/if}

	{#if !skipTargetId}
		<div id={fallbackSkipTargetId} data-map-skip-target tabindex="-1" class="sr-only">
			End of {trimmedRegionLabel || 'map'} controls
		</div>
	{/if}
</div>
