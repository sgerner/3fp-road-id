<script lang="ts">
	import { browser } from '$app/env';
	import { onMount, tick, untrack } from 'svelte';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
	import IconChevronDown from '@lucide/svelte/icons/chevron-down';
	import IconMapPin from '@lucide/svelte/icons/map-pin';
	import IconMinimize2 from '@lucide/svelte/icons/minimize-2';
	import IconX from '@lucide/svelte/icons/x';
	import AccessibleMapShell from '#lib/components/map/AccessibleMapShell.svelte';
	import LiveStatusRegion from '#lib/components/ui/LiveStatusRegion.svelte';
	import { acquireDocumentScrollLock, restoreDialogFocus } from '#lib/components/ui/modalDialog.js';
	import {
		buildUniqueMarkerLabels,
		formatClusterAriaLabel,
		isValidLatLng,
		parseCoordinate
	} from '#lib/map/leaflet';
	import type {
		ClusterNode,
		LeafletLayerInstance,
		LeafletMapInstance,
		LeafletMarkerInstance,
		LeafletModule
	} from '#lib/map/types';

	type SurfaceContext = {
		map: LeafletMapInstance;
		L: LeafletModule;
		layer: LeafletLayerInstance;
		markers: Map<string, LeafletMarkerInstance>;
	};

	type CanvasSafeBounds = {
		left: number;
		right: number;
		top: number;
		bottom: number;
		midY?: number;
	};

	export type DirectoryMapItem = {
		id: string | number;
		lat: number | string;
		lng: number | string;
		title: string;
		subtitle?: string;
		meta?: string;
		badge?: string;
		href: string;
		ctaLabel?: string;
		external?: boolean;
		accentColor?: string;
		markerLabel?: string;
	};

	type RegionLabelProps =
		{ regionLabel: string; labelledBy?: string } | { regionLabel?: string; labelledBy: string };

	type Props = RegionLabelProps & {
		items?: DirectoryMapItem[];
		itemNounSingular?: string;
		itemNounPlural?: string;
		cluster?: boolean;
		scrollWheelZoom?: boolean;
		defaultCenter?: [number, number];
		defaultZoom?: number;
		shellClass?: string;
		canvasClass?: string;
		variant?: 'default' | 'widget';
		idlePrompt?: string;
		emptyMessage?: string;
		footerHint?: string;
		expandable?: boolean;
		expanded?: boolean;
		expandedTitle?: string;
	};

	let {
		regionLabel,
		labelledBy,
		items = [],
		itemNounSingular = 'listing',
		itemNounPlural = 'listings',
		cluster = true,
		scrollWheelZoom = true,
		defaultCenter = [37.8, -96],
		defaultZoom = 4,
		shellClass = '',
		canvasClass = 'h-[480px] w-full',
		variant = 'default',
		idlePrompt = '',
		emptyMessage = '',
		footerHint = '',
		expandable = false,
		expanded = $bindable(false),
		expandedTitle = 'Expanded map view'
	}: Props = $props();

	const uid = $props.id();
	const inlineInspectorId = `${uid}-inspector`;
	const modalInspectorId = `${uid}-modal-inspector`;
	const modalTitleId = `${uid}-modal-title`;

	let selectedId = $state<string | null>(null);
	let isCoarsePointer = $state(false);

	let inlineCtx = $state<SurfaceContext | null>(null);
	let modalCtx = $state<SurfaceContext | null>(null);

	let inlineSheetEl = $state<HTMLDivElement | null>(null);
	let modalBodyEl = $state<HTMLDivElement | null>(null);
	let modalSheetEl = $state<HTMLDivElement | null>(null);
	let modalNeedsScroll = $state(false);
	let modalSingleFingerPan = $state(false);
	let dialogEl = $state<HTMLDivElement | null>(null);
	let modalCloseBtn = $state<HTMLButtonElement | null>(null);
	let previousFocusEl: HTMLElement | null = null;
	let lastSelectionFromKeyboard = false;
	let pendingKeyboardFocusItemId: string | null = null;
	let isAdjustingPinFocus = false;

	function focusInlineSkipTarget(triggerEl: HTMLElement): boolean {
		if (typeof document === 'undefined') return false;
		const shell = triggerEl.closest('.accessible-map-shell');
		if (!shell) return false;
		const skipLink = shell.querySelector<HTMLAnchorElement>('a.skip-map-controls[href^="#"]');
		const targetId = skipLink?.getAttribute('href')?.slice(1) ?? '';
		const target =
			(targetId ? document.getElementById(targetId) : null) ??
			shell.querySelector<HTMLElement>('[data-map-skip-target]');
		if (!(target instanceof HTMLElement)) return false;
		target.focus({ preventScroll: true });
		return document.activeElement === target;
	}

	function focusInspectorPrimaryAction(sheetEl: HTMLElement | null) {
		if (!sheetEl) return;
		const primaryAction = sheetEl.querySelector<HTMLElement>(
			'[data-inspector-actions] a[href], [data-inspector-actions] button:not([disabled])'
		);
		primaryAction?.focus({ preventScroll: true });
	}

	function handleInspectorKeydown(event: KeyboardEvent, surfaceMode: 'inline' | 'modal') {
		if (event.key !== 'Escape' || !selectedItem) return;
		event.preventDefault();
		event.stopPropagation();
		clearSelection(surfaceMode);
	}

	function syncModalOverflowState() {
		if (!modalBodyEl) {
			modalNeedsScroll = false;
			modalSingleFingerPan = false;
			return;
		}
		const overflows = modalBodyEl.scrollHeight > modalBodyEl.clientHeight + 2;
		modalNeedsScroll = overflows;
		if (!overflows) {
			modalSingleFingerPan = false;
		}
	}

	function prefersReducedMotion(): boolean {
		if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
		return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
	}

	onMount(() => {
		if (!browser || typeof window.matchMedia !== 'function') return;
		const mql = window.matchMedia('(pointer: coarse)');
		isCoarsePointer = mql.matches;
		const handleChange = () => {
			isCoarsePointer = mql.matches;
		};
		mql.addEventListener?.('change', handleChange);
		return () => {
			mql.removeEventListener?.('change', handleChange);
		};
	});

	const validItems = $derived(
		(items ?? []).filter((item) => item && isValidLatLng(item.lat, item.lng))
	);

	const uniqueLabels = $derived(buildUniqueMarkerLabels(validItems, itemNounSingular));

	const selectedItem = $derived(
		selectedId === null ? null : (validItems.find((item) => String(item.id) === selectedId) ?? null)
	);

	$effect(() => {
		if (selectedId !== null && !validItems.some((item) => String(item.id) === selectedId)) {
			selectedId = null;
		}
	});

	const resolvedIdlePrompt = $derived(
		idlePrompt ||
			`Select a ${itemNounSingular} marker on the map to read details and open the listing.`
	);

	const resolvedEmptyMessage = $derived(
		emptyMessage || `No ${itemNounPlural} with mapped coordinates match the current filters.`
	);

	const inlineRegionLabelProps: RegionLabelProps = $derived(
		labelledBy
			? { labelledBy, regionLabel }
			: { regionLabel: regionLabel || 'Directory locations map' }
	);

	const mapStatusKey = $derived(
		`${selectedItem ? String(selectedItem.id) : ''}|${validItems.length}|${footerHint}`
	);

	const mapStatusMessage = $derived.by(() => {
		if (selectedItem) {
			return [
				`Selected ${itemNounSingular}: ${selectedItem.title}`,
				selectedItem.subtitle,
				selectedItem.meta
			]
				.filter(Boolean)
				.join('. ');
		}
		const mappedCount = `${validItems.length} mapped ${validItems.length === 1 ? itemNounSingular : itemNounPlural}`;
		if (validItems.length === 0) {
			return [mappedCount, resolvedEmptyMessage, footerHint].filter(Boolean).join('. ');
		}
		return footerHint ? `${mappedCount}. ${footerHint}` : mappedCount;
	});

	function createPinSvgMarkup() {
		return `<svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="square" stroke-linejoin="miter"><path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 0 1 16 0Z"/><rect x="9" y="7" width="6" height="6"/></svg>`;
	}

	function createInteractivePinIcon(
		L: LeafletModule,
		opts: {
			itemId: string;
			ariaLabel: string;
			controlsId: string;
			accentColor?: string;
			onActivate: (fromKeyboard?: boolean) => void;
			onFocus?: (el: HTMLButtonElement) => void;
			onEscape?: (el: HTMLButtonElement) => boolean;
		},
		coarse: boolean
	) {
		const size: [number, number] = coarse ? [44, 44] : variant === 'widget' ? [32, 32] : [36, 36];
		const anchor: [number, number] = coarse ? [22, 22] : variant === 'widget' ? [16, 16] : [18, 18];
		const PinIcon = L.Icon.extend({
			options: {
				className: 'map-pin-btn',
				iconSize: size,
				iconAnchor: anchor
			},
			createIcon(this: { _setIconStyles: (el: HTMLElement, name: string) => void }) {
				const btn = document.createElement('button');
				btn.type = 'button';
				const isSelected = untrack(() => selectedId) === opts.itemId;
				this._setIconStyles(btn, 'icon');
				btn.classList.add('map-pin-btn');
				if (opts.accentColor) {
					btn.classList.add('has-custom-accent');
					btn.style.setProperty('--pin-accent', opts.accentColor);
				}
				if (isSelected) {
					btn.classList.add('is-selected');
				}
				btn.setAttribute('aria-label', opts.ariaLabel);
				btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
				btn.setAttribute('aria-controls', opts.controlsId);
				btn.dataset.mapItemId = opts.itemId;
				btn.addEventListener('keypress', (event) => {
					event.stopPropagation();
				});
				btn.addEventListener('keydown', (event) => {
					if (event.key === 'Escape' && opts.onEscape?.(btn)) {
						event.preventDefault();
						event.stopPropagation();
					}
				});
				btn.addEventListener('click', (event) => {
					if (event.detail === 0) {
						event.stopPropagation();
						opts.onActivate(true);
					}
				});
				btn.addEventListener('focus', () => {
					opts.onFocus?.(btn);
				});
				btn.innerHTML = createPinSvgMarkup();
				return btn;
			},
			createShadow() {
				return null;
			}
		});
		return new PinIcon();
	}

	function createClusterButtonIcon(
		L: LeafletModule,
		count: number,
		coarse: boolean,
		opts: {
			onActivate?: () => void;
			onFocus?: (el: HTMLButtonElement) => void;
			onEscape?: (el: HTMLButtonElement) => boolean;
		} = {}
	) {
		const label = formatClusterAriaLabel(count, itemNounSingular, itemNounPlural);
		const size: [number, number] = coarse ? [44, 44] : [40, 40];
		const anchor: [number, number] = coarse ? [22, 22] : [20, 20];
		const isWidget = variant === 'widget';
		const ClusterIcon = L.Icon.extend({
			options: {
				className: isWidget ? 'map-cluster-btn widget-cluster-btn' : 'map-cluster-btn',
				iconSize: size,
				iconAnchor: anchor
			},
			createIcon(this: { _setIconStyles: (el: HTMLElement, name: string) => void }) {
				const btn = document.createElement('button');
				btn.type = 'button';
				this._setIconStyles(btn, 'icon');
				btn.classList.add('map-cluster-btn');
				if (isWidget) {
					btn.classList.add('widget-cluster-btn');
				}
				btn.setAttribute('aria-label', label);
				// Prevent duplicate activation on Enter when native button dispatches click
				btn.addEventListener('keypress', (event) => {
					event.stopPropagation();
				});
				btn.addEventListener('keydown', (event) => {
					if (event.key === 'Escape' && opts.onEscape?.(btn)) {
						event.preventDefault();
						event.stopPropagation();
					}
				});
				btn.addEventListener('click', (event) => {
					if (event.detail === 0 && opts.onActivate) {
						event.stopPropagation();
						if (btn.style.opacity === '0') return;
						opts.onActivate();
					}
				});
				btn.addEventListener('focus', () => {
					opts.onFocus?.(btn);
				});
				const span = document.createElement('span');
				span.setAttribute('aria-hidden', 'true');
				span.textContent = String(count);
				btn.appendChild(span);
				return btn;
			},
			createShadow() {
				return null;
			}
		});
		return new ClusterIcon();
	}

	function buildLayerForMap(L: LeafletModule, map: LeafletMapInstance): LeafletLayerInstance {
		if (cluster && typeof L.markerClusterGroup === 'function') {
			const group = L.markerClusterGroup({
				animate: !prefersReducedMotion(),
				removeOutsideVisibleBounds: false,
				showCoverageOnHover: false,
				iconCreateFunction: (clusterNode: ClusterNode) =>
					createClusterButtonIcon(L, clusterNode.getChildCount(), isCoarsePointer, {
						onActivate: () => {
							let bottom = clusterNode;
							while (bottom._childClusters && bottom._childClusters.length === 1) {
								bottom = bottom._childClusters[0];
							}
							const maxZoom = map.getMaxZoom?.() ?? 19;
							if (
								bottom._zoom === maxZoom &&
								bottom.getChildCount() === clusterNode.getChildCount()
							) {
								clusterNode.spiderfy?.();
							} else {
								clusterNode.zoomToBounds?.();
							}
							map.getContainer?.()?.focus({ preventScroll: true });
						},
						onFocus: (btn) => {
							if (isAdjustingPinFocus || !btn.matches?.(':focus-visible')) return;
							const coords = clusterNode.getLatLng?.();
							if (!coords) return;
							isAdjustingPinFocus = true;
							try {
								if (expanded && modalCtx?.map === map) {
									panModalPointIntoView(modalCtx, coords.lat, coords.lng, {
										avoidControls: true,
										immediate: true
									});
								} else if (inlineCtx?.map === map) {
									ensureInlineCoordsVisible(coords.lat, coords.lng, inlineCtx);
								}
							} finally {
								isAdjustingPinFocus = false;
							}
						},
						onEscape: (btn) => {
							if (expanded && modalCtx?.map === map) return false;
							return focusInlineSkipTarget(btn);
						}
					})
			});
			map.addLayer(group);
			return group;
		}
		return L.layerGroup().addTo(map);
	}

	function populateSurfaceMarkers(
		surface: SurfaceContext | null,
		controlsId: string,
		coarse: boolean
	) {
		if (!surface) return;
		const { map, L, layer, markers } = surface;
		layer.clearLayers();
		markers.clear();

		const boundsPoints: [number, number][] = [];
		const batch: LeafletMarkerInstance[] = [];

		for (const item of validItems) {
			const lat = parseCoordinate(item.lat);
			const lng = parseCoordinate(item.lng);
			if (lat === null || lng === null) continue;

			const itemId = String(item.id);
			const ariaLabel = uniqueLabels.get(itemId) || item.title;
			const toggleItemSelection = (fromKeyboard = false) => {
				lastSelectionFromKeyboard = fromKeyboard;
				if (selectedId === itemId) {
					pendingKeyboardFocusItemId = null;
					if (fromKeyboard) {
						clearSelection(expanded && surface === modalCtx ? 'modal' : 'inline');
					} else {
						selectedId = null;
					}
					return;
				}
				pendingKeyboardFocusItemId = fromKeyboard ? itemId : null;
				selectedId = itemId;
			};
			const handlePinFocus = (btn: HTMLButtonElement) => {
				if (isAdjustingPinFocus || !btn.matches?.(':focus-visible')) return;
				isAdjustingPinFocus = true;
				try {
					if (expanded && surface === modalCtx) {
						panModalPointIntoView(surface, lat, lng, {
							avoidControls: true,
							immediate: true
						});
					} else {
						ensureInlinePinVisible(item, surface);
					}
					restorePinFocusIfNeeded(surface, itemId);
				} finally {
					isAdjustingPinFocus = false;
				}
			};
			const handlePinEscape = (btn: HTMLButtonElement) => {
				if (expanded && surface === modalCtx) return false;
				if (selectedId === itemId) {
					clearSelection('inline');
					return true;
				}
				return focusInlineSkipTarget(btn);
			};
			const icon = createInteractivePinIcon(
				L,
				{
					itemId,
					ariaLabel,
					controlsId,
					accentColor: item.accentColor,
					onActivate: toggleItemSelection,
					onFocus: handlePinFocus,
					onEscape: handlePinEscape
				},
				coarse
			);

			const marker = L.marker([lat, lng], {
				icon,
				keyboard: false,
				autoPanOnFocus: false,
				riseOnHover: true
			});

			marker.on('click', (event) => {
				toggleItemSelection(event?.originalEvent?.detail === 0);
			});

			batch.push(marker);
			markers.set(itemId, marker);
			boundsPoints.push([lat, lng]);
		}

		map.invalidateSize?.();
		if (boundsPoints.length > 0) {
			const bounds = L.latLngBounds(boundsPoints);
			map.fitBounds(bounds.pad(0.1), { maxZoom: 14, animate: false });
		} else {
			map.setView(defaultCenter, defaultZoom, { animate: false });
		}

		const clusterCapable = layer as LeafletLayerInstance & {
			addLayers?: (items: LeafletMarkerInstance[]) => void;
			refreshClusters?: () => void;
		};
		if (typeof clusterCapable.addLayers === 'function') {
			clusterCapable.addLayers(batch);
			clusterCapable.refreshClusters?.();
		} else {
			for (const marker of batch) {
				layer.addLayer(marker);
			}
		}
	}

	function syncPressedStates(
		surface: Pick<SurfaceContext, 'markers'> | null,
		activeId: string | null
	) {
		if (!surface) return;
		for (const [id, marker] of surface.markers.entries()) {
			const el = marker?.getElement?.();
			if (!el) continue;
			const isSelected = activeId !== null && id === activeId;
			el.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
			el.classList.toggle('is-selected', isSelected);
		}
	}

	function shouldKeepFocusedPinVisible(surface: SurfaceContext, itemId: string): boolean {
		const selectedPinEl = surface.markers.get(itemId)?.getElement?.() ?? null;
		return Boolean(
			typeof document !== 'undefined' &&
			selectedPinEl instanceof HTMLElement &&
			selectedPinEl.isConnected &&
			document.activeElement === selectedPinEl &&
			(lastSelectionFromKeyboard || selectedPinEl.matches?.(':focus-visible'))
		);
	}

	function restorePinFocusIfNeeded(surface: SurfaceContext, itemId: string) {
		const currentPinEl = surface.markers.get(itemId)?.getElement?.();
		if (
			currentPinEl instanceof HTMLElement &&
			currentPinEl.isConnected &&
			document.activeElement !== currentPinEl
		) {
			currentPinEl.focus({ preventScroll: true });
		}
	}

	function getViewportPadding(avoidControls: boolean): number {
		return avoidControls ? (isCoarsePointer ? 28 : 24) : isCoarsePointer ? 34 : 28;
	}

	function getAttributionHeight(canvasEl: HTMLElement, avoidControls: boolean): number {
		if (!avoidControls) return 0;
		const attrEl = canvasEl.querySelector<HTMLElement>('.leaflet-control-attribution');
		return attrEl ? Math.max(0, Math.ceil(attrEl.getBoundingClientRect().height)) : 0;
	}

	function getStickyHeaderObstruction(vh: number, avoidControls: boolean): number {
		const appHeader = document.querySelector('.app-header');
		if (
			!(appHeader instanceof HTMLElement) ||
			window.getComputedStyle(appHeader).position !== 'sticky'
		) {
			return 0;
		}
		return Math.max(
			0,
			Math.min(avoidControls ? vh * 0.4 : vh * 0.25, appHeader.getBoundingClientRect().bottom)
		);
	}

	function resolveVisibleVerticalBand(
		topBound: number,
		bottomBound: number,
		canvasTop: number,
		canvasBottom: number,
		attrHeight: number
	): { visibleTop: number; visibleBottom: number } {
		const visibleTop = Math.max(topBound, canvasTop);
		const rawBottom = Math.min(bottomBound, canvasBottom);
		const unobstructedBottom = Math.min(bottomBound, canvasBottom - attrHeight);
		const visibleBottom = unobstructedBottom > visibleTop ? unobstructedBottom : rawBottom;
		return { visibleTop, visibleBottom };
	}

	function getMaxPinVisibleModalScrollTop(
		canvasRect: Pick<DOMRectReadOnly, 'bottom' | 'height'>,
		bodyRect: Pick<DOMRectReadOnly, 'top' | 'height'>,
		scrollTop: number,
		attrHeight: number,
		pad: number
	): number {
		const minCanvasVisible = Math.min(canvasRect.height, bodyRect.height, attrHeight + pad * 2);
		const canvasBottomInBody = canvasRect.bottom - bodyRect.top + scrollTop;
		return Math.max(0, Math.floor(canvasBottomInBody - minCanvasVisible));
	}

	function resolveCanvasSafeBounds(
		canvasEl: HTMLElement,
		canvasRect: Pick<DOMRectReadOnly, 'left' | 'top' | 'width'>,
		canvasTop: number,
		pad: number,
		options: {
			avoidControls: boolean;
			avoidPanToggle: boolean;
			headerObstruction?: number;
			visibleBand?: { visibleTop: number; visibleBottom: number };
			canvasHeight?: number;
		}
	): CanvasSafeBounds {
		let left = pad;
		let right = Math.max(pad, canvasRect.width - pad);
		if (options.avoidControls) {
			const zoomEl = canvasEl.querySelector<HTMLElement>('.leaflet-control-zoom');
			if (zoomEl) {
				const zr = zoomEl.getBoundingClientRect();
				if (zr.width > 0 && zr.height > 0) {
					const zoomClearLeft = Math.ceil(zr.right - canvasRect.left + pad);
					if (zoomClearLeft <= right - 16) {
						left = Math.max(left, zoomClearLeft);
					}
				}
			}
		}

		if (!options.visibleBand) {
			const height = options.canvasHeight ?? 0;
			return {
				left,
				right,
				top: pad,
				bottom: Math.max(pad, height - pad)
			};
		}

		const { visibleTop, visibleBottom } = options.visibleBand;
		let top = visibleTop - canvasTop + pad;
		const bottom = visibleBottom - canvasTop - pad;
		if (options.avoidControls && options.avoidPanToggle) {
			const shellEl = canvasEl.closest<HTMLElement>('.accessible-map-shell');
			const panToggleEl = shellEl?.querySelector<HTMLElement>('.map-pan-toggle');
			if (panToggleEl) {
				const pr = panToggleEl.getBoundingClientRect();
				if (pr.width > 0 && pr.height > 0) {
					const currentTopObstruction =
						parseFloat(shellEl?.style.getPropertyValue('--map-top-obstruction') || '0') || 0;
					const basePanBottomInCanvas = pr.bottom - canvasRect.top - currentTopObstruction;
					const inDialog = Boolean(shellEl?.closest('[role="dialog"]'));
					const headerObs = !inDialog ? (options.headerObstruction ?? 0) : 0;
					const nextTopObstruction = headerObs > 0 ? Math.max(0, headerObs - canvasTop) : 0;
					const finalPanBottom = canvasTop + basePanBottomInCanvas + nextTopObstruction;
					if (finalPanBottom > visibleTop) {
						const belowPanToggle = Math.ceil(finalPanBottom - canvasTop + pad);
						if (bottom >= belowPanToggle) {
							top = Math.max(top, belowPanToggle);
						} else {
							const leftOfPanToggle = Math.floor(pr.left - canvasRect.left - pad);
							if (leftOfPanToggle >= left) {
								right = Math.min(right, leftOfPanToggle);
							}
						}
					}
				}
			}
		}

		return {
			left,
			right,
			top,
			bottom,
			midY: (visibleTop + visibleBottom) / 2 - canvasTop
		};
	}

	function panPointIntoSafeBounds(
		surface: SurfaceContext,
		lat: number,
		lng: number,
		bounds: CanvasSafeBounds,
		immediate: boolean
	) {
		// Cancel any in-flight animated pan first: it was aimed at the layout from before this call
		// (for example the sticky inspector sheet that Clear just removed) and would otherwise finish
		// after we decide the pin is already inside the safe bounds, leaving it obscured.
		surface.map.stop?.();
		const point = surface.map.latLngToContainerPoint([lat, lng]);
		const dx =
			point.x < bounds.left
				? point.x - bounds.left
				: point.x > bounds.right
					? point.x - bounds.right
					: 0;
		const dy =
			bounds.bottom >= bounds.top
				? point.y < bounds.top
					? point.y - bounds.top
					: point.y > bounds.bottom
						? point.y - bounds.bottom
						: 0
				: point.y - (bounds.midY ?? (bounds.top + bounds.bottom) / 2);

		if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) {
			surface.map.panBy([Math.round(dx), Math.round(dy)], {
				animate: !immediate,
				duration: immediate ? 0 : 0.25
			});
		}
	}

	function panModalPointIntoView(
		surface: SurfaceContext,
		lat: number,
		lng: number,
		options: { avoidControls?: boolean; scrollCanvasIntoBody?: boolean; immediate?: boolean } = {}
	) {
		const canvasEl = surface.map.getContainer?.();
		if (!canvasEl) return;
		let canvasRect = canvasEl.getBoundingClientRect();
		if (canvasRect.width <= 0 || canvasRect.height <= 0) return;

		const avoidControls = Boolean(options.avoidControls);
		const immediate = Boolean(options.immediate) || prefersReducedMotion();
		const pad = getViewportPadding(avoidControls);
		const attrHeight = getAttributionHeight(canvasEl, avoidControls);
		let visibleBand: { visibleTop: number; visibleBottom: number } | undefined;

		if (modalBodyEl) {
			let bodyRect = modalBodyEl.getBoundingClientRect();
			const shouldScrollCanvasIntoBody =
				options.scrollCanvasIntoBody ?? Boolean(options.avoidControls);
			if (shouldScrollCanvasIntoBody && modalBodyEl.scrollTop > 0) {
				const maxPinVisibleScrollTop = getMaxPinVisibleModalScrollTop(
					canvasRect,
					bodyRect,
					modalBodyEl.scrollTop,
					attrHeight,
					pad
				);
				if (modalBodyEl.scrollTop > maxPinVisibleScrollTop) {
					modalBodyEl.scrollTop = maxPinVisibleScrollTop;
					canvasRect = canvasEl.getBoundingClientRect();
					bodyRect = modalBodyEl.getBoundingClientRect();
				}
			}
			const band = resolveVisibleVerticalBand(
				bodyRect.top,
				bodyRect.bottom,
				canvasRect.top,
				canvasRect.bottom,
				attrHeight
			);
			if (band.visibleBottom > band.visibleTop) {
				visibleBand = band;
			}
		}

		const safeBounds = resolveCanvasSafeBounds(canvasEl, canvasRect, canvasRect.top, pad, {
			avoidControls,
			avoidPanToggle: true,
			visibleBand,
			canvasHeight: canvasRect.height
		});
		panPointIntoSafeBounds(surface, lat, lng, safeBounds, immediate);
	}

	function revealSelectionInModal(
		item: DirectoryMapItem,
		surface: SurfaceContext,
		options: { focusingActions?: boolean; immediate?: boolean } = {}
	) {
		const lat = parseCoordinate(item.lat);
		const lng = parseCoordinate(item.lng);
		if (lat === null || lng === null) return;

		surface.map.invalidateSize?.({ animate: false, pan: false });
		syncModalOverflowState();
		const canvasEl = surface.map.getContainer?.();
		if (!canvasEl) return;

		const itemId = String(item.id);
		const keepFocusedPinVisible =
			!options.focusingActions && shouldKeepFocusedPinVisible(surface, itemId);

		if (modalBodyEl && modalSheetEl) {
			const maxScrollTop = Math.max(0, modalBodyEl.scrollHeight - modalBodyEl.clientHeight);
			if (maxScrollTop > 0) {
				const bodyRect = modalBodyEl.getBoundingClientRect();
				const sheetRect = modalSheetEl.getBoundingClientRect();

				if (keepFocusedPinVisible) {
					const canvasRectBefore = canvasEl.getBoundingClientRect();
					const attrHeight = getAttributionHeight(canvasEl, true);
					const pinFocusPad = getViewportPadding(true);
					const maxPinVisibleScrollTop = getMaxPinVisibleModalScrollTop(
						canvasRectBefore,
						bodyRect,
						modalBodyEl.scrollTop,
						attrHeight,
						pinFocusPad
					);
					const scrollToRevealSheet = Math.ceil(
						modalBodyEl.scrollTop + Math.max(0, sheetRect.bottom - bodyRect.bottom)
					);
					modalBodyEl.scrollTop = Math.max(
						0,
						Math.min(maxScrollTop, maxPinVisibleScrollTop, scrollToRevealSheet)
					);
				} else {
					const actionsEl = modalSheetEl.querySelector<HTMLElement>('[data-inspector-actions]');
					const targetRect =
						sheetRect.height <= bodyRect.height || !actionsEl
							? sheetRect
							: actionsEl.getBoundingClientRect();

					let scrollDelta = 0;
					if (targetRect.bottom > bodyRect.bottom) {
						scrollDelta = Math.ceil(targetRect.bottom - bodyRect.bottom);
						if (targetRect !== sheetRect) {
							scrollDelta = Math.min(
								scrollDelta + 8,
								Math.max(0, Math.floor(targetRect.top - bodyRect.top - 4))
							);
						}
					} else if (targetRect.top < bodyRect.top) {
						scrollDelta = Math.floor(targetRect.top - bodyRect.top);
					}

					if (Math.abs(scrollDelta) >= 1) {
						modalBodyEl.scrollTop = Math.min(
							maxScrollTop,
							Math.max(0, modalBodyEl.scrollTop + scrollDelta)
						);
					}
				}
			}
		}

		panModalPointIntoView(surface, lat, lng, {
			avoidControls: true,
			scrollCanvasIntoBody: keepFocusedPinVisible,
			immediate: Boolean(options.immediate) || keepFocusedPinVisible
		});

		if (keepFocusedPinVisible) {
			restorePinFocusIfNeeded(surface, itemId);
		}
	}

	function revealSelectionInline(
		item: DirectoryMapItem,
		surface: SurfaceContext,
		sheetEl: HTMLElement | null,
		options: { focusingActions?: boolean; immediate?: boolean } = {}
	) {
		const lat = parseCoordinate(item.lat);
		const lng = parseCoordinate(item.lng);
		if (lat === null || lng === null || typeof window === 'undefined') return;

		const canvasEl = surface.map.getContainer?.();
		if (!canvasEl || !sheetEl) return;

		const vh = window.innerHeight || document.documentElement.clientHeight;
		if (vh <= 0) return;

		const reducedMotion = prefersReducedMotion();
		const immediate = Boolean(options.immediate) || reducedMotion;
		const canvasRect = canvasEl.getBoundingClientRect();
		const sheetRect = sheetEl.getBoundingClientRect();
		if (canvasRect.width <= 0 || canvasRect.height <= 0) return;

		const itemId = String(item.id);
		const keepFocusedPinVisible =
			!options.focusingActions && shouldKeepFocusedPinVisible(surface, itemId);
		const isSheetSticky = window.getComputedStyle(sheetEl).position === 'sticky';

		const headerObstruction = getStickyHeaderObstruction(vh, true);
		const topClearance = headerObstruction + 8;

		const attrHeight = getAttributionHeight(canvasEl, true);
		const pad = getViewportPadding(true);
		const minHeadroom = Math.min(88, Math.floor(canvasRect.height * 0.35));
		let requestedScrollDelta = 0;

		if (!isSheetSticky && keepFocusedPinVisible) {
			const minCanvasVisible = Math.min(
				canvasRect.height,
				Math.max(0, vh - headerObstruction),
				attrHeight + pad * 2
			);
			const maxPinVisibleDelta = canvasRect.bottom - (headerObstruction + minCanvasVisible);
			const revealFooterDelta = Math.max(0, sheetRect.bottom - vh);
			if (maxPinVisibleDelta < 0) {
				requestedScrollDelta = Math.floor(maxPinVisibleDelta);
			} else {
				requestedScrollDelta = Math.min(
					Math.floor(maxPinVisibleDelta),
					Math.ceil(revealFooterDelta)
				);
			}
		} else if (!isSheetSticky && sheetRect.height > vh - topClearance) {
			const actionsEl = sheetEl.querySelector<HTMLElement>('[data-inspector-actions]');
			const targetRect = actionsEl ? actionsEl.getBoundingClientRect() : sheetRect;
			if (targetRect.bottom > vh) {
				requestedScrollDelta = Math.ceil(targetRect.bottom - vh);
				if (targetRect !== sheetRect) {
					requestedScrollDelta = Math.min(
						requestedScrollDelta + 8,
						Math.max(0, Math.floor(targetRect.top - topClearance))
					);
				}
			} else if (targetRect.top < topClearance) {
				requestedScrollDelta = Math.floor(targetRect.top - topClearance);
			}
		} else if (
			isSheetSticky &&
			headerObstruction > 0 &&
			canvasRect.top < topClearance &&
			sheetRect.height <= vh - topClearance
		) {
			requestedScrollDelta = Math.floor(canvasRect.top - topClearance);
		} else if (
			sheetRect.bottom > vh ||
			(isSheetSticky &&
				sheetRect.top - Math.max(headerObstruction, canvasRect.top) < minHeadroom &&
				canvasRect.top > topClearance)
		) {
			const scrollForBottom = Math.max(0, sheetRect.bottom - vh);
			const scrollForHeadroom =
				isSheetSticky && canvasRect.top > topClearance
					? Math.min(
							canvasRect.top - topClearance,
							Math.max(0, canvasRect.top - (vh - sheetRect.height - minHeadroom))
						)
					: 0;
			const rawDownwardDelta = Math.max(scrollForBottom, scrollForHeadroom);
			requestedScrollDelta = Math.ceil(
				isSheetSticky && sheetRect.height <= vh - topClearance
					? Math.min(Math.max(0, canvasRect.top - topClearance), rawDownwardDelta)
					: rawDownwardDelta
			);
		} else if (sheetRect.top < headerObstruction) {
			requestedScrollDelta = Math.floor(sheetRect.top - topClearance);
		}

		const maxScrollY = Math.max(0, document.documentElement.scrollHeight - vh);
		const targetScrollY = Math.min(maxScrollY, Math.max(0, window.scrollY + requestedScrollDelta));
		const actualScrollDelta = targetScrollY - window.scrollY;

		if (Math.abs(actualScrollDelta) >= 1) {
			window.scrollBy({
				top: actualScrollDelta,
				behavior: immediate || keepFocusedPinVisible ? 'auto' : 'smooth'
			});
		}

		const finalCanvasTop = canvasRect.top - actualScrollDelta;
		const finalCanvasBottom = canvasRect.bottom - actualScrollDelta;
		const finalSheetTop = isSheetSticky
			? Math.max(finalCanvasTop, Math.min(finalCanvasBottom, vh - sheetRect.height))
			: sheetRect.top - actualScrollDelta;

		const visibleBand = resolveVisibleVerticalBand(
			headerObstruction,
			Math.min(vh, finalSheetTop),
			finalCanvasTop,
			finalCanvasBottom,
			attrHeight
		);
		const safeBounds = resolveCanvasSafeBounds(canvasEl, canvasRect, finalCanvasTop, pad, {
			avoidControls: true,
			avoidPanToggle: isCoarsePointer,
			headerObstruction,
			visibleBand
		});
		panPointIntoSafeBounds(surface, lat, lng, safeBounds, keepFocusedPinVisible || reducedMotion);
	}

	function createSurfaceReadyHandler(assignSurface: (surface: SurfaceContext | null) => void) {
		return ({ map, L }: { map: LeafletMapInstance; L: LeafletModule }) => {
			const layer = buildLayerForMap(L, map);
			const surface: SurfaceContext = { map, L, layer, markers: new Map() };
			const syncCurrentPressed = () =>
				syncPressedStates(
					surface,
					untrack(() => selectedId)
				);
			map.on('zoomend', syncCurrentPressed);
			map.on('moveend', syncCurrentPressed);
			assignSurface(surface);
			return () => {
				map.off?.('zoomend', syncCurrentPressed);
				map.off?.('moveend', syncCurrentPressed);
				assignSurface(null);
			};
		};
	}

	const handleInlineReady = createSurfaceReadyHandler((surface) => {
		inlineCtx = surface;
	});

	const handleModalReady = createSurfaceReadyHandler((surface) => {
		modalCtx = surface;
	});

	function ensureInlineCoordsVisible(lat: number, lng: number, surface: SurfaceContext) {
		if (typeof window === 'undefined') return;

		const canvasEl = surface.map.getContainer?.();
		if (!canvasEl) return;
		const vh = window.innerHeight || document.documentElement.clientHeight;
		if (vh <= 0) return;

		let canvasRect = canvasEl.getBoundingClientRect();
		if (canvasRect.width <= 0 || canvasRect.height <= 0) return;

		const headerObstruction = getStickyHeaderObstruction(vh, true);
		const attrHeight = getAttributionHeight(canvasEl, true);
		const pad = getViewportPadding(true);
		const minVisibleBand = Math.min(
			canvasRect.height,
			Math.max(0, vh - headerObstruction),
			Math.max(attrHeight + pad * 2 + 24, 112)
		);

		let scrollDelta = 0;
		if (canvasRect.bottom - headerObstruction < minVisibleBand) {
			scrollDelta = Math.floor(canvasRect.bottom - (headerObstruction + minVisibleBand));
		} else if (vh - canvasRect.top < minVisibleBand) {
			scrollDelta = Math.ceil(canvasRect.top - (vh - minVisibleBand));
		}

		if (Math.abs(scrollDelta) >= 1) {
			const maxScrollY = Math.max(0, document.documentElement.scrollHeight - vh);
			const nextScrollY = Math.min(maxScrollY, Math.max(0, window.scrollY + scrollDelta));
			if (Math.abs(nextScrollY - window.scrollY) >= 1) {
				window.scrollTo({ top: nextScrollY, behavior: 'auto' });
				canvasRect = canvasEl.getBoundingClientRect();
			}
		}

		const stickySheetTop =
			selectedItem && inlineSheetEl && window.getComputedStyle(inlineSheetEl).position === 'sticky'
				? inlineSheetEl.getBoundingClientRect().top
				: vh;
		const visibleBand = resolveVisibleVerticalBand(
			headerObstruction,
			Math.min(vh, stickySheetTop),
			canvasRect.top,
			canvasRect.bottom,
			attrHeight
		);
		if (visibleBand.visibleBottom <= visibleBand.visibleTop) return;

		const safeBounds = resolveCanvasSafeBounds(canvasEl, canvasRect, canvasRect.top, pad, {
			avoidControls: true,
			avoidPanToggle: isCoarsePointer,
			headerObstruction,
			visibleBand
		});
		panPointIntoSafeBounds(surface, lat, lng, safeBounds, true);
	}

	function ensureInlinePinVisible(item: DirectoryMapItem, surface: SurfaceContext) {
		const lat = parseCoordinate(item.lat);
		const lng = parseCoordinate(item.lng);
		if (lat === null || lng === null) return;
		ensureInlineCoordsVisible(lat, lng, surface);
	}

	function clearSelection(surfaceMode: 'inline' | 'modal') {
		const prevId = selectedId;
		const prevItem =
			prevId === null ? null : (validItems.find((item) => String(item.id) === prevId) ?? null);
		lastSelectionFromKeyboard = false;
		pendingKeyboardFocusItemId = null;
		selectedId = null;
		if (!prevId || typeof document === 'undefined') return;
		const activeSurface = surfaceMode === 'modal' ? modalCtx : inlineCtx;
		void tick().then(() => {
			if (surfaceMode === 'modal') {
				if (modalBodyEl) {
					modalBodyEl.scrollTop = 0;
				}
				syncModalOverflowState();
				activeSurface?.map.invalidateSize?.({ animate: false, pan: false });
				if (prevItem && activeSurface) {
					const lat = parseCoordinate(prevItem.lat);
					const lng = parseCoordinate(prevItem.lng);
					if (lat !== null && lng !== null) {
						panModalPointIntoView(activeSurface, lat, lng, {
							avoidControls: true,
							immediate: true
						});
					}
				}
			} else if (prevItem && activeSurface) {
				ensureInlinePinVisible(prevItem, activeSurface);
			}
			const marker = activeSurface?.markers.get(prevId);
			const pinEl = marker?.getElement?.();
			const clusterParentEl =
				!pinEl && marker ? activeSurface?.layer.getVisibleParent?.(marker)?.getElement?.() : null;
			const fallbackEl = activeSurface?.map.getContainer?.();
			if (pinEl instanceof HTMLElement && pinEl.isConnected) {
				pinEl.focus({ preventScroll: true });
			} else if (clusterParentEl instanceof HTMLElement && clusterParentEl.isConnected) {
				clusterParentEl.focus({ preventScroll: true });
			} else if (fallbackEl instanceof HTMLElement && fallbackEl.isConnected) {
				fallbackEl.focus({ preventScroll: true });
			}
		});
	}

	$effect(() => {
		void validItems;
		void uniqueLabels;
		const coarse = isCoarsePointer;
		if (inlineCtx) {
			populateSurfaceMarkers(inlineCtx, inlineInspectorId, coarse);
		}
		if (modalCtx) {
			populateSurfaceMarkers(modalCtx, modalInspectorId, coarse);
		}
	});

	$effect(() => {
		const active = selectedId;
		syncPressedStates(inlineCtx, active);
		syncPressedStates(modalCtx, active);
	});

	$effect(() => {
		const item = selectedItem;
		const inModal = expanded;
		const activeModalCtx = modalCtx;
		const activeInlineCtx = inlineCtx;
		if (!item) {
			if (inModal && modalBodyEl) {
				void tick().then(() => {
					if (modalBodyEl) modalBodyEl.scrollTop = 0;
					syncModalOverflowState();
					if (activeModalCtx && typeof document !== 'undefined') {
						const activeEl = document.activeElement;
						const focusedPinId =
							activeEl instanceof HTMLElement && activeEl.classList.contains('map-pin-btn')
								? activeEl.dataset.mapItemId
								: undefined;
						if (focusedPinId) {
							const focusedItem = validItems.find((it) => String(it.id) === focusedPinId);
							const lat = focusedItem ? parseCoordinate(focusedItem.lat) : null;
							const lng = focusedItem ? parseCoordinate(focusedItem.lng) : null;
							if (lat !== null && lng !== null) {
								activeModalCtx.map.invalidateSize?.({ animate: false, pan: false });
								panModalPointIntoView(activeModalCtx, lat, lng, {
									avoidControls: true,
									immediate: true
								});
							}
						}
					}
				});
			}
			return;
		}
		const shouldFocusActions = pendingKeyboardFocusItemId === String(item.id);
		if (shouldFocusActions) {
			pendingKeyboardFocusItemId = null;
		}
		void tick().then(() => {
			if (inModal && activeModalCtx) {
				revealSelectionInModal(item, activeModalCtx, {
					focusingActions: shouldFocusActions,
					immediate: shouldFocusActions
				});
				if (shouldFocusActions) {
					focusInspectorPrimaryAction(modalSheetEl);
				}
			} else if (!inModal && activeInlineCtx) {
				revealSelectionInline(item, activeInlineCtx, inlineSheetEl, {
					focusingActions: shouldFocusActions,
					immediate: shouldFocusActions
				});
				if (shouldFocusActions) {
					focusInspectorPrimaryAction(inlineSheetEl);
				}
			}
		});
	});

	function closeExpandedModal() {
		expanded = false;
	}

	function getFocusableElements(root: HTMLElement): HTMLElement[] {
		const selector = [
			'a[href]',
			'button:not([disabled])',
			'input:not([disabled]):not([type="hidden"])',
			'select:not([disabled])',
			'textarea:not([disabled])',
			'[tabindex]:not([tabindex="-1"])'
		].join(',');
		return Array.from(root.querySelectorAll<HTMLElement>(selector)).filter((el) => {
			const style = window.getComputedStyle(el);
			return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
		});
	}

	function handleDialogKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape') {
			const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
			if (
				selectedItem &&
				((event.target instanceof Element && event.target.closest('[data-map-inspector]')) ||
					(activeEl instanceof Element && activeEl.closest('[data-map-inspector]')))
			) {
				event.preventDefault();
				clearSelection('modal');
				return;
			}
			event.preventDefault();
			closeExpandedModal();
			return;
		}
		if (event.key !== 'Tab' || !dialogEl) return;

		const focusables = getFocusableElements(dialogEl);
		if (focusables.length === 0) return;

		const first = focusables[0];
		const last = focusables[focusables.length - 1];
		const active = document.activeElement as HTMLElement | null;

		if (event.shiftKey) {
			if (!active || active === first || !dialogEl.contains(active)) {
				event.preventDefault();
				last.focus();
			}
		} else if (!active || active === last || !dialogEl.contains(active)) {
			event.preventDefault();
			first.focus();
		}
	}

	$effect(() => {
		if (!expandable || typeof document === 'undefined') return;
		if (expanded) {
			if (document.activeElement instanceof HTMLElement) {
				previousFocusEl = document.activeElement;
			}
			const releaseScrollLock = acquireDocumentScrollLock();
			const handleModalResize = () => {
				syncModalOverflowState();
				modalCtx?.map?.invalidateSize?.({ animate: false, pan: false });
				if (selectedItem && modalCtx) {
					revealSelectionInModal(selectedItem, modalCtx);
				}
			};
			let modalResizeObserver: ResizeObserver | null = null;
			window.addEventListener('keydown', handleDialogKeydown);
			window.addEventListener('resize', handleModalResize);
			void tick().then(() => {
				syncModalOverflowState();
				if (typeof ResizeObserver !== 'undefined') {
					modalResizeObserver = new ResizeObserver(() => {
						syncModalOverflowState();
					});
					if (modalBodyEl) modalResizeObserver.observe(modalBodyEl);
					if (modalSheetEl) modalResizeObserver.observe(modalSheetEl);
				}
				modalCloseBtn?.focus();
				window.setTimeout(() => {
					handleModalResize();
				}, 80);
			});
			return () => {
				modalResizeObserver?.disconnect();
				window.removeEventListener('keydown', handleDialogKeydown);
				window.removeEventListener('resize', handleModalResize);
				releaseScrollLock();
				modalNeedsScroll = false;
				modalSingleFingerPan = false;
			};
		} else if (previousFocusEl) {
			const toRestore = previousFocusEl;
			previousFocusEl = null;
			void tick().then(() => restoreDialogFocus(toRestore, [inlineSheetEl, '#main-content']));
		}
	});
</script>

{#snippet selectionPanelContent(surfaceMode: 'inline' | 'modal', panelId: string)}
	<LiveStatusRegion
		message={!expanded || panelId === modalInspectorId ? mapStatusMessage : ''}
		announceKey={!expanded || panelId === modalInspectorId ? mapStatusKey : ''}
	/>
	{#if selectedItem}
		<div class="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
			<div class="min-w-0 flex-1">
				<div class="flex flex-wrap items-center gap-1.5 sm:gap-2">
					<span
						class={variant === 'widget'
							? 'widget-inspector-eyebrow'
							: 'text-primary-500 text-[11px] font-black tracking-[0.2em] uppercase sm:text-xs'}
					>
						Selected {itemNounSingular}
					</span>
					{#if selectedItem.badge}
						<span
							class={variant === 'widget'
								? 'widget-inspector-badge'
								: 'bg-primary-500 text-surface-950 px-1.5 py-0.5 text-[10px] font-black tracking-[0.14em] uppercase sm:px-2 sm:text-[11px]'}
						>
							{selectedItem.badge}
						</span>
					{/if}
				</div>
				<h3
					class={variant === 'widget'
						? 'widget-inspector-title'
						: 'text-surface-50! m-0 mt-0.5 text-base leading-snug font-black uppercase italic sm:mt-1 sm:text-xl sm:leading-tight'}
				>
					{selectedItem.title}
				</h3>
				{#if selectedItem.subtitle}
					<p
						class={variant === 'widget'
							? 'widget-inspector-sub'
							: 'text-primary-500 m-0 mt-0.5 text-xs font-bold tracking-wide uppercase sm:mt-1'}
					>
						{selectedItem.subtitle}
					</p>
				{/if}
				{#if selectedItem.meta}
					{#key selectedItem.id}
						<details
							data-inspector-meta-details
							class={variant === 'widget'
								? 'widget-inspector-meta-details group sm:hidden'
								: 'group mt-0.5 sm:hidden'}
						>
							<summary
								class={variant === 'widget'
									? 'widget-inspector-meta-summary'
									: 'text-surface-300 hover:text-primary-500 inline-flex cursor-pointer list-none items-center gap-1 py-0.5 text-xs font-bold tracking-wider uppercase select-none'}
							>
								<span>More details</span>
								<IconChevronDown
									class="h-3.5 w-3.5 shrink-0 group-open:rotate-180 motion-safe:transition-transform"
									aria-hidden="true"
								/>
							</summary>
							<p
								class={variant === 'widget'
									? 'widget-inspector-meta'
									: 'text-surface-300 m-0 mt-0.5 text-xs leading-snug'}
							>
								{selectedItem.meta}
							</p>
						</details>
					{/key}
					<p
						class={variant === 'widget'
							? 'widget-inspector-meta hidden sm:block'
							: 'text-surface-300 m-0 mt-1 hidden text-sm sm:block'}
					>
						{selectedItem.meta}
					</p>
				{/if}
			</div>

			<div
				data-inspector-actions
				class="flex shrink-0 flex-nowrap items-center gap-2 pt-0.5 sm:pt-0"
			>
				<a
					href={selectedItem.href}
					target={selectedItem.external ? '_blank' : undefined}
					rel={selectedItem.external ? 'noopener noreferrer' : undefined}
					class={variant === 'widget'
						? 'widget-inspector-cta min-w-0 flex-1 sm:flex-initial'
						: 'bg-primary-500 text-surface-950 hover:bg-surface-50 focus-visible:outline-surface-50 inline-flex min-h-9 min-w-0 flex-1 items-center justify-center gap-1.5 px-3 py-2 text-xs font-black tracking-[0.12em] uppercase transition hover:no-underline focus-visible:outline-2 focus-visible:outline-offset-2 sm:flex-initial sm:gap-2 sm:px-4 sm:tracking-[0.14em] pointer-coarse:min-h-11 pointer-coarse:min-w-11'}
				>
					<span class="truncate">{selectedItem.ctaLabel || `View ${itemNounSingular}`}</span>
					{#if selectedItem.external}
						<IconArrowUpRight class="h-4 w-4 shrink-0" aria-hidden="true" />
					{:else}
						<IconArrowRight class="h-4 w-4 shrink-0" aria-hidden="true" />
					{/if}
				</a>
				<button
					type="button"
					class={variant === 'widget'
						? 'widget-inspector-clear shrink-0'
						: 'border-surface-500 text-surface-50 hover:border-primary-500 hover:text-primary-500 focus-visible:outline-primary-500 inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center gap-1.5 border-2 px-3 py-2 text-xs font-black tracking-[0.14em] uppercase transition focus-visible:outline-2 focus-visible:outline-offset-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11'}
					aria-label={`Clear selected ${itemNounSingular}: ${selectedItem.title}`}
					onclick={() => clearSelection(surfaceMode)}
				>
					<IconX class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
					<span>Clear</span>
				</button>
			</div>
		</div>
		<p
			data-inspector-keyboard-hint
			class={variant === 'widget'
				? 'widget-inspector-kbd-hint'
				: 'text-surface-300 border-surface-800 m-0 mt-2 border-t pt-2 text-xs pointer-coarse:hidden'}
		>
			{surfaceMode === 'modal'
				? 'Keyboard: Press Enter on a pin to jump to actions; press Escape to return to the pin or exit the expanded map.'
				: 'Keyboard: Press Enter on a pin to jump to actions; press Escape to return to the pin or exit map markers.'}
		</p>
	{:else}
		<div class="flex flex-wrap items-center justify-between gap-1 sm:gap-2">
			<p
				class={variant === 'widget'
					? 'widget-inspector-idle'
					: 'text-surface-300 m-0 flex items-center gap-1.5 text-xs leading-snug font-medium sm:gap-2 sm:text-sm'}
			>
				<IconMapPin
					class={variant === 'widget'
						? 'h-4 w-4 shrink-0'
						: 'text-primary-500 h-3.5 w-3.5 shrink-0 sm:h-4 sm:w-4'}
					aria-hidden="true"
				/>
				<span>{validItems.length > 0 ? resolvedIdlePrompt : resolvedEmptyMessage}</span>
			</p>
			<span
				class={variant === 'widget'
					? 'widget-inspector-count'
					: 'text-surface-300 text-[11px] font-bold tracking-[0.16em] uppercase tabular-nums sm:text-xs'}
			>
				{validItems.length} mapped {validItems.length === 1 ? itemNounSingular : itemNounPlural}
			</span>
		</div>
		{#if validItems.length > 0}
			<p
				data-inspector-keyboard-hint
				class={variant === 'widget'
					? 'widget-inspector-kbd-hint'
					: 'text-surface-300 border-surface-800 m-0 mt-2 border-t pt-2 text-xs pointer-coarse:hidden'}
			>
				{surfaceMode === 'modal'
					? 'Keyboard: Press Enter on a pin to jump to actions; press Escape to return to the pin or exit the expanded map.'
					: 'Keyboard: Press Enter on a pin to jump to actions; press Escape to return to the pin or exit map markers.'}
			</p>
		{/if}
		{#if footerHint}
			<p
				class={variant === 'widget'
					? 'widget-inspector-hint'
					: `text-surface-300 border-surface-800 m-0 mt-1.5 border-t pt-1.5 text-xs sm:mt-2.5 sm:pt-2${surfaceMode === 'modal' && validItems.length > 0 ? ' max-sm:hidden' : ''}`}
			>
				{footerHint}
			</p>
		{/if}
	{/if}
{/snippet}

<AccessibleMapShell
	{...inlineRegionLabelProps}
	{cluster}
	{scrollWheelZoom}
	center={defaultCenter}
	zoom={defaultZoom}
	{shellClass}
	{canvasClass}
	onReady={handleInlineReady}
>
	{#snippet afterCanvas()}
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			bind:this={inlineSheetEl}
			id={inlineInspectorId}
			data-map-inspector
			tabindex="-1"
			onkeydown={(event) => handleInspectorKeydown(event, 'inline')}
			class={variant === 'widget'
				? selectedItem
					? 'widget-map-inspector widget-map-inspector-anchored'
					: 'widget-map-inspector'
				: `bg-surface-900 text-surface-50 border-secondary-500 border-t-4 px-3.5 py-2.5 sm:px-6 sm:py-4${selectedItem ? ' inline-inspector-anchored sticky bottom-0 z-[1050]' : ''}`}
		>
			{@render selectionPanelContent('inline', inlineInspectorId)}
		</div>
	{/snippet}
</AccessibleMapShell>

{#if expandable && expanded}
	<div class="fixed inset-0 z-[1300] flex items-center justify-center p-1 sm:p-4">
		<div aria-hidden="true" class="fixed inset-0 bg-black/80" onclick={closeExpandedModal}></div>
		<div
			bind:this={dialogEl}
			role="dialog"
			aria-modal="true"
			aria-labelledby={modalTitleId}
			tabindex="-1"
			class="border-primary-500 bg-surface-950 text-surface-50 relative z-10 flex h-[98dvh] max-h-[98dvh] w-[min(98vw,84rem)] flex-col overflow-hidden border-t-4 p-0 sm:h-[94dvh] sm:max-h-[94dvh] sm:w-[min(96vw,84rem)]"
		>
			<div
				class="bg-surface-900 border-surface-800 flex shrink-0 flex-nowrap items-center justify-between gap-2 border-b-2 px-3 py-1.5 sm:gap-3 sm:px-5 sm:py-3.5"
			>
				<h2
					id={modalTitleId}
					class="text-surface-50! m-0 min-w-0 flex-1 truncate text-sm leading-tight font-black uppercase italic sm:text-xl sm:leading-none"
				>
					{expandedTitle}
				</h2>
				<button
					bind:this={modalCloseBtn}
					type="button"
					class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-black tracking-[0.14em] uppercase transition sm:gap-2 sm:px-4 sm:py-2 sm:tracking-[0.16em] pointer-coarse:min-h-11 pointer-coarse:min-w-11"
					onclick={closeExpandedModal}
				>
					<IconMinimize2 class="h-4 w-4 shrink-0" aria-hidden="true" />
					<span>Close <span class="sr-only sm:not-sr-only">Expanded Map</span></span>
				</button>
			</div>

			<div bind:this={modalBodyEl} class="flex min-h-0 flex-1 flex-col overflow-y-auto">
				<AccessibleMapShell
					regionLabel={expandedTitle}
					{cluster}
					{scrollWheelZoom}
					cooperativeGestures={modalNeedsScroll}
					bind:singleFingerPan={modalSingleFingerPan}
					center={defaultCenter}
					zoom={defaultZoom}
					shellClass="flex min-h-[160px] flex-1 shrink-0 flex-col overflow-hidden"
					canvasWrapperClass="flex min-h-0 flex-1 flex-col overflow-hidden"
					canvasClass="min-h-[160px] w-full flex-1"
					onReady={handleModalReady}
				/>
				<!-- svelte-ignore a11y_no_static_element_interactions -->
				<div
					bind:this={modalSheetEl}
					id={modalInspectorId}
					data-map-inspector
					onkeydown={(event) => handleInspectorKeydown(event, 'modal')}
					class={`relative z-10 shrink-0 ${
						variant === 'widget'
							? 'widget-map-inspector'
							: `bg-surface-900 text-surface-50 border-secondary-500 border-t-4 px-3.5 ${selectedItem ? 'py-2.5' : 'py-2'} sm:px-6 sm:py-4`
					}`}
				>
					{@render selectionPanelContent('modal', modalInspectorId)}
				</div>
			</div>
		</div>
	</div>
{/if}

<style>
	.widget-map-inspector {
		background: var(--widget-surface, #ffffff);
		color: var(--widget-text, #0c1526);
		border-top: 3px solid var(--widget-accent, #0e7490);
		padding: 0.75rem 0.9rem;
	}

	.widget-map-inspector-anchored {
		position: sticky;
		bottom: 0;
		z-index: 1050;
	}

	@media (max-height: 400px) {
		.inline-inspector-anchored,
		.widget-map-inspector-anchored {
			position: static;
		}
	}

	.widget-inspector-eyebrow {
		font-size: 0.68rem;
		font-weight: 800;
		letter-spacing: 0.14em;
		text-transform: uppercase;
		color: var(--widget-accent, #0e7490);
	}

	.widget-inspector-badge {
		font-size: 0.68rem;
		font-weight: 700;
		text-transform: uppercase;
		padding: 0.15rem 0.45rem;
		border: 1px solid var(--widget-line, #dde3ef);
		background: var(--widget-surface-alt, #eef2f8);
		color: var(--widget-text, #0c1526);
	}

	.widget-inspector-title {
		margin: 0.2rem 0 0;
		font-size: 1rem;
		font-weight: 800;
		line-height: 1.25;
		color: var(--widget-text, #0c1526);
	}

	.widget-inspector-sub {
		margin: 0.2rem 0 0;
		font-size: 0.78rem;
		font-weight: 600;
		color: var(--widget-text-muted, #5a6a85);
	}

	.widget-inspector-meta {
		margin: 0.2rem 0 0;
		font-size: 0.78rem;
		color: var(--widget-text-muted, #5a6a85);
	}

	.widget-inspector-meta-details {
		margin: 0.15rem 0 0;
	}

	.widget-inspector-meta-summary {
		display: inline-flex;
		min-height: 24px;
		align-items: center;
		gap: 0.25rem;
		padding: 0.1rem 0;
		font-size: 0.72rem;
		font-weight: 700;
		letter-spacing: 0.06em;
		text-transform: uppercase;
		color: var(--widget-text-muted, #5a6a85);
		cursor: pointer;
		user-select: none;
		list-style: none;
	}

	.widget-inspector-meta-summary::-webkit-details-marker {
		display: none;
	}

	.widget-inspector-cta {
		display: inline-flex;
		min-height: 34px;
		align-items: center;
		justify-content: center;
		gap: 0.35rem;
		padding: 0.35rem 0.75rem;
		background: var(--widget-accent, #0e7490);
		color: #ffffff;
		font-size: 0.76rem;
		font-weight: 800;
		letter-spacing: 0.08em;
		text-transform: uppercase;
		text-decoration: none;
		border: 2px solid transparent;
	}

	:global(.theme-dark) .widget-inspector-cta {
		color: #07101e;
	}

	.widget-inspector-clear {
		display: inline-flex;
		min-height: 34px;
		align-items: center;
		justify-content: center;
		gap: 0.3rem;
		padding: 0.35rem 0.65rem;
		background: transparent;
		color: var(--widget-text, #0c1526);
		border: 2px solid var(--widget-line, #dde3ef);
		font-size: 0.75rem;
		font-weight: 700;
		text-transform: uppercase;
		cursor: pointer;
	}

	.widget-inspector-cta:focus-visible,
	.widget-inspector-clear:focus-visible {
		outline: 3px solid var(--widget-accent, #0e7490);
		outline-offset: 2px;
	}

	@media (pointer: coarse) {
		.widget-inspector-meta-summary,
		.widget-inspector-cta,
		.widget-inspector-clear {
			min-height: 44px;
			min-width: 44px;
		}

		.widget-inspector-kbd-hint {
			display: none;
		}
	}

	.widget-inspector-idle {
		margin: 0;
		display: flex;
		align-items: center;
		gap: 0.4rem;
		font-size: 0.8rem;
		color: var(--widget-text-muted, #5a6a85);
	}

	.widget-inspector-count {
		font-size: 0.72rem;
		font-weight: 700;
		letter-spacing: 0.08em;
		text-transform: uppercase;
		color: var(--widget-text-muted, #5a6a85);
	}

	.widget-inspector-hint,
	.widget-inspector-kbd-hint {
		margin: 0.45rem 0 0;
		padding-top: 0.4rem;
		border-top: 1px solid var(--widget-line, #dde3ef);
		font-size: 0.74rem;
		color: var(--widget-text-muted, #5a6a85);
	}
</style>
