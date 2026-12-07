export function clampNumber(value, min, max) {
	const numeric = Number(value);
	if (!Number.isFinite(numeric)) return min;
	return Math.min(max, Math.max(min, numeric));
}

/**
 * @param {{
 *   open?: boolean;
 *   optionCount?: number;
 *   listboxId?: string;
 *   activeOptionId?: string;
 * }} [options]
 */
export function getComboboxAriaState({
	open = false,
	optionCount = 0,
	listboxId = '',
	activeOptionId = ''
} = {}) {
	const hasOptions = Number(optionCount) > 0;
	const isListboxOpen = Boolean(open) && hasOptions;
	const safeListboxId = String(listboxId || '').trim();
	const safeActiveOptionId = String(activeOptionId || '').trim();

	return {
		hasOptions,
		isListboxOpen,
		ariaExpanded: isListboxOpen,
		ariaControls: isListboxOpen && safeListboxId ? safeListboxId : undefined,
		ariaActiveDescendant: isListboxOpen && safeActiveOptionId ? safeActiveOptionId : undefined,
		showEmptyStatus: Boolean(open) && !hasOptions
	};
}

/**
 * @param {{
 *   open?: boolean;
 *   optionCount?: number;
 *   emptyMessage?: string;
 *   matchCountMessage?: string;
 * }} [options]
 */
export function getComboboxStatusMessage({
	open = false,
	optionCount = 0,
	emptyMessage = 'No matches.',
	matchCountMessage = ''
} = {}) {
	if (!open) return '';
	if (Number(optionCount) <= 0) {
		return String(emptyMessage || '').trim();
	}
	return String(matchCountMessage || '').trim();
}

/**
 * @param {{
 *   isOpen?: boolean;
 *   highlightedValue?: string | null;
 *   hasExplicitHighlight?: boolean;
 *   inputValue?: unknown;
 *   allowedValues?: string[];
 *   resolveInputValue?: ((value: unknown) => string) | undefined;
 * }} [options]
 */
export function resolveComboboxBlurCommit({
	isOpen = false,
	highlightedValue = '',
	hasExplicitHighlight = false,
	inputValue = '',
	allowedValues = undefined,
	resolveInputValue = undefined
} = {}) {
	const rawInput = String(inputValue ?? '');
	const trimmedInput = rawInput.trim();
	const candidate = String(highlightedValue ?? '').trim();

	if (isOpen && candidate && (trimmedInput.length > 0 || hasExplicitHighlight)) {
		if (!Array.isArray(allowedValues) || allowedValues.includes(candidate)) {
			return candidate;
		}
	}

	if (typeof resolveInputValue === 'function') {
		return String(resolveInputValue(rawInput) || '');
	}
	return '';
}

/**
 * @param {{ contains?: (target: any) => boolean } | null | undefined} container
 * @param {unknown} relatedTarget
 */
export function shouldCloseComboboxOnFocusOut(container, relatedTarget) {
	if (!container || !relatedTarget || typeof container.contains !== 'function') {
		return false;
	}
	return !container.contains(relatedTarget);
}

/**
 * @param {{ contains?: (target: any) => boolean } | null | undefined} container
 * @param {unknown} target
 */
export function shouldCloseComboboxOnWindowClick(container, target) {
	if (!container || !target || typeof container.contains !== 'function') {
		return false;
	}
	try {
		return !container.contains(target);
	} catch {
		return false;
	}
}

const FOCUS_FALLBACK_PRIMARY_INPUT_TYPES = new Set([
	'',
	'text',
	'search',
	'email',
	'tel',
	'url',
	'number',
	'date',
	'datetime-local',
	'month',
	'time',
	'week',
	'password'
]);

const FOCUS_FALLBACK_LIST_TAGS = new Set(['UL', 'OL', 'TBODY', 'TABLE', 'DL']);
const FOCUS_FALLBACK_LIST_ROLES = new Set(['list', 'listbox', 'grid', 'tree', 'menu', 'tablist']);
const FOCUS_FALLBACK_SEARCH_FILTER_PATTERN = /\b(search|filter|query|find|lookup|clear|reset)\b/i;
const FOCUS_FALLBACK_CLEAR_TRIGGER_PATTERN =
	/\b(clear|reset|show all|hide results|add option|add choice|remove club|remove filter)\b/i;
const FOCUS_FALLBACK_DESTRUCTIVE_TRIGGER_PATTERN = /\b(remove|delete|trash|discard)\b/i;

/**
 * @param {any} candidate
 * @returns {{
 *   tag: string;
 *   type: string;
 *   role: string;
 *   label: string;
 *   isSearchInput: boolean;
 *   isPrimaryInput: boolean;
 *   isSelect: boolean;
 *   isButtonLike: boolean;
 *   isLink: boolean;
 * }}
 */
function describeFocusFallbackCandidate(candidate) {
	const rawTag = candidate?.tagName ?? candidate?.nodeName ?? candidate?.tag ?? '';
	const tag = String(rawTag).toUpperCase();
	const rawType =
		typeof candidate?.getAttribute === 'function'
			? (candidate.getAttribute('type') ?? candidate.type ?? '')
			: (candidate?.type ?? '');
	const type = String(rawType).trim().toLowerCase();
	const rawRole =
		typeof candidate?.getAttribute === 'function'
			? (candidate.getAttribute('role') ?? candidate.role ?? '')
			: (candidate?.role ?? '');
	const role = String(rawRole).trim().toLowerCase();
	const ariaLabel =
		typeof candidate?.getAttribute === 'function'
			? (candidate.getAttribute('aria-label') ?? '')
			: (candidate?.ariaLabel ?? candidate?.label ?? '');
	const text = typeof candidate?.textContent === 'string' ? candidate.textContent : '';
	const label = String(ariaLabel || text || '')
		.replace(/\s+/g, ' ')
		.trim();
	const isSearchInput =
		tag === 'INPUT' && (type === 'search' || role === 'searchbox' || role === 'combobox');
	const isPrimaryInput =
		(tag === 'INPUT' && FOCUS_FALLBACK_PRIMARY_INPUT_TYPES.has(type)) || tag === 'TEXTAREA';
	const isSelect = tag === 'SELECT';
	const isButtonLike =
		tag === 'BUTTON' ||
		role === 'button' ||
		(tag === 'INPUT' && (type === 'button' || type === 'submit' || type === 'reset'));
	const isLink = tag === 'A' || role === 'link';

	return {
		tag,
		type,
		role,
		label,
		isSearchInput,
		isPrimaryInput,
		isSelect,
		isButtonLike,
		isLink
	};
}

/**
 * @param {any} snapshot
 * @param {ReturnType<typeof describeFocusFallbackCandidate>[]} described
 * @returns {'search' | 'filter' | 'list' | 'generic'}
 */
function resolveContainerFallbackKind(snapshot, described) {
	const explicitKind = String(snapshot?.containerKind ?? '')
		.trim()
		.toLowerCase();
	if (explicitKind === 'search' || explicitKind === 'filter' || explicitKind === 'list') {
		return explicitKind;
	}

	const containerTag = String(snapshot?.containerTag ?? '').toUpperCase();
	const containerRole = String(snapshot?.containerRole ?? '')
		.trim()
		.toLowerCase();
	const containerHints = [
		snapshot?.containerLabel ?? '',
		snapshot?.containerClass ?? '',
		snapshot?.containerId ?? ''
	]
		.map((part) => String(part))
		.join(' ');
	const triggerLabel = String(snapshot?.triggerLabel ?? '').trim();

	if (FOCUS_FALLBACK_LIST_TAGS.has(containerTag) || FOCUS_FALLBACK_LIST_ROLES.has(containerRole)) {
		return 'list';
	}

	const hasInputOrSelect = described.some((item) => item.isPrimaryInput || item.isSelect);

	if (
		containerTag === 'SEARCH' ||
		containerRole === 'search' ||
		containerTag === 'LABEL' ||
		containerTag === 'FORM' ||
		FOCUS_FALLBACK_SEARCH_FILTER_PATTERN.test(containerHints)
	) {
		if (hasInputOrSelect) {
			return /\bsearch\b/i.test(containerHints) ||
				containerTag === 'SEARCH' ||
				containerRole === 'search'
				? 'search'
				: 'filter';
		}
	}

	if (hasInputOrSelect && FOCUS_FALLBACK_CLEAR_TRIGGER_PATTERN.test(triggerLabel)) {
		return /\bsearch\b/i.test(triggerLabel) ? 'search' : 'filter';
	}

	if (
		described.length > 0 &&
		described.every((item) => item.isButtonLike || item.isLink) &&
		FOCUS_FALLBACK_DESTRUCTIVE_TRIGGER_PATTERN.test(triggerLabel)
	) {
		return 'list';
	}

	return 'generic';
}

/**
 * Ranks surviving focusable candidates inside a container after an active control
 * unmounts or becomes disabled/hidden/inert.
 *
 * - In search/filter containers, prioritizes paired `input` (especially search/text)
 *   and `select` controls over sibling buttons.
 * - In list containers, prioritizes surviving buttons/controls closest to the
 *   recorded `siblingIndex`.
 *
 * @template T
 * @param {readonly T[]} candidates
 * @param {{
 *   containerKind?: 'search' | 'filter' | 'list' | 'dialog' | 'toolbar' | 'generic' | string;
 *   containerTag?: string;
 *   containerRole?: string;
 *   containerLabel?: string;
 *   containerClass?: string;
 *   containerId?: string;
 *   triggerTag?: string;
 *   triggerLabel?: string;
 *   siblingIndex?: number;
 * }} [snapshot]
 * @returns {T[]}
 */
export function rankContainerFocusFallbacks(candidates, snapshot = {}) {
	if (!Array.isArray(candidates) || candidates.length === 0) {
		return [];
	}

	const described = candidates.map((candidate) => describeFocusFallbackCandidate(candidate));
	const containerKind = resolveContainerFallbackKind(snapshot, described);
	const rawSiblingIndex = Number(snapshot?.siblingIndex);
	const hasSiblingIndex = Number.isFinite(rawSiblingIndex) && rawSiblingIndex >= 0;
	const clampedTargetIndex = hasSiblingIndex
		? Math.min(Math.trunc(rawSiblingIndex), Math.max(0, candidates.length - 1))
		: 0;
	const triggerTag = String(snapshot?.triggerTag ?? '').toUpperCase();
	const triggerLabel = String(snapshot?.triggerLabel ?? '').trim();
	const triggerIsDestructive = FOCUS_FALLBACK_DESTRUCTIVE_TRIGGER_PATTERN.test(triggerLabel);
	const triggerIsClearOrDraft = FOCUS_FALLBACK_CLEAR_TRIGGER_PATTERN.test(triggerLabel);

	const scored = candidates.map((candidate, index) => {
		const info = described[index];
		const distance = Math.abs(index - clampedTargetIndex);
		let score = 0;

		if (containerKind === 'search' || containerKind === 'filter') {
			if (info.isSearchInput) {
				score += 400;
			} else if (info.isPrimaryInput) {
				score += 350;
			} else if (info.isSelect) {
				score += 300;
			} else if (info.tag === 'INPUT') {
				score += 200;
			} else if (info.isButtonLike) {
				score += 100;
			} else if (info.isLink) {
				score += 80;
			} else {
				score += 50;
			}
			// Prefer earlier primary controls in search/filter bars, with gentle proximity tie-break.
			score -= index * 2;
		} else if (containerKind === 'list') {
			if (info.isButtonLike) {
				score += 300;
			} else if (info.isLink) {
				score += 220;
			} else if (info.isPrimaryInput || info.isSelect) {
				score += 180;
			} else {
				score += 100;
			}
			if (triggerTag && info.tag === triggerTag) {
				score += 30;
			}
			if (triggerIsDestructive && FOCUS_FALLBACK_DESTRUCTIVE_TRIGGER_PATTERN.test(info.label)) {
				score += 25;
			}
			// Strongly prefer the surviving control at the recorded sibling index.
			score -= distance * 40;
			if (index === clampedTargetIndex) {
				score += 35;
			}
		} else {
			if (triggerIsClearOrDraft && (info.isSearchInput || info.isPrimaryInput || info.isSelect)) {
				score += 300;
			} else if (info.isButtonLike || info.isPrimaryInput || info.isSelect) {
				score += 200;
			} else if (info.isLink) {
				score += 150;
			} else {
				score += 100;
			}
			if (triggerTag && info.tag === triggerTag) {
				score += 15;
			}
			score -= distance * 25;
			if (index === clampedTargetIndex) {
				score += 20;
			}
		}

		return { candidate, index, score };
	});

	scored.sort((a, b) => {
		if (b.score !== a.score) return b.score - a.score;
		return a.index - b.index;
	});

	return scored.map((entry) => entry.candidate);
}

export const COMBOBOX_FLIP_THRESHOLD_PX = 160;

/**
 * @param {{
 *   viewportWidth?: number;
 *   viewportHeight?: number;
 *   visualViewport?: {
 *     width?: number;
 *     height?: number;
 *     offsetTop?: number;
 *     offsetLeft?: number;
 *   } | null;
 *   headerRect?: { top?: number; bottom?: number; height?: number } | null;
 *   bottomBarRect?: { top?: number; bottom?: number; height?: number } | null;
 *   topPadding?: number;
 *   bottomPadding?: number;
 *   bottomBarGap?: number;
 * }} [options]
 */
export function getComboboxViewportBounds({
	viewportWidth = 0,
	viewportHeight = 0,
	visualViewport = null,
	headerRect = null,
	bottomBarRect = null,
	topPadding = 8,
	bottomPadding = 8,
	bottomBarGap = 8
} = {}) {
	const fallbackWidth = Math.max(0, Number(viewportWidth) || 0);
	const fallbackHeight = Math.max(0, Number(viewportHeight) || 0);
	const vvOffsetTop =
		visualViewport && Number.isFinite(Number(visualViewport.offsetTop))
			? Math.max(0, Number(visualViewport.offsetTop))
			: 0;
	const vvOffsetLeft =
		visualViewport && Number.isFinite(Number(visualViewport.offsetLeft))
			? Math.max(0, Number(visualViewport.offsetLeft))
			: 0;
	const vvWidth =
		visualViewport &&
		Number.isFinite(Number(visualViewport.width)) &&
		Number(visualViewport.width) > 0
			? Number(visualViewport.width)
			: fallbackWidth;
	const vvHeight =
		visualViewport &&
		Number.isFinite(Number(visualViewport.height)) &&
		Number(visualViewport.height) > 0
			? Number(visualViewport.height)
			: fallbackHeight;

	const rawTop = vvOffsetTop;
	const rawBottom = vvOffsetTop + vvHeight;

	let unobstructedTop = rawTop;
	if (headerRect) {
		const hTop = Number.isFinite(Number(headerRect.top)) ? Number(headerRect.top) : 0;
		const hBottom = Number.isFinite(Number(headerRect.bottom)) ? Number(headerRect.bottom) : 0;
		const hHeight = Number.isFinite(Number(headerRect.height))
			? Number(headerRect.height)
			: hBottom - hTop;
		if (hHeight > 0 && hBottom > rawTop && hTop < rawBottom) {
			unobstructedTop = Math.max(unobstructedTop, hBottom);
		}
	}

	let unobstructedBottom = rawBottom;
	if (bottomBarRect) {
		const bTop = Number.isFinite(Number(bottomBarRect.top)) ? Number(bottomBarRect.top) : rawBottom;
		const bBottom = Number.isFinite(Number(bottomBarRect.bottom))
			? Number(bottomBarRect.bottom)
			: rawBottom;
		const bHeight = Number.isFinite(Number(bottomBarRect.height))
			? Number(bottomBarRect.height)
			: bBottom - bTop;
		if (bHeight > 0 && bTop < rawBottom && bBottom > unobstructedTop) {
			unobstructedBottom = Math.min(unobstructedBottom, bTop);
		}
	}

	const safeTopPadding = Math.max(0, Number(topPadding) || 0);
	const safeBottomPadding = Math.max(0, Number(bottomPadding) || 0);
	const safeBottomBarGap = Math.max(0, Number(bottomBarGap) || 0);

	const topLimit = Math.min(unobstructedBottom, unobstructedTop + safeTopPadding);
	const rawBottomLimit = rawBottom - safeBottomPadding;
	const barBottomLimit =
		unobstructedBottom < rawBottom ? unobstructedBottom - safeBottomBarGap : rawBottomLimit;
	const bottomLimit = Math.max(unobstructedTop, Math.min(rawBottomLimit, barBottomLimit));

	return {
		x: vvOffsetLeft,
		y: unobstructedTop,
		width: vvWidth,
		height: Math.max(0, unobstructedBottom - unobstructedTop),
		viewportTop: rawTop,
		viewportBottom: rawBottom,
		unobstructedTop,
		unobstructedBottom,
		topLimit,
		bottomLimit
	};
}

/**
 * @param {{
 *   anchorRect?: { top?: number; bottom?: number } | null;
 *   viewportWidth?: number;
 *   viewportHeight?: number;
 *   visualViewport?: {
 *     width?: number;
 *     height?: number;
 *     offsetTop?: number;
 *     offsetLeft?: number;
 *   } | null;
 *   headerRect?: { top?: number; bottom?: number; height?: number } | null;
 *   bottomBarRect?: { top?: number; bottom?: number; height?: number } | null;
 *   preferredMaxHeight?: number;
 *   mobileMaxHeight?: number;
 *   desktopMaxHeight?: number;
 *   breakpointWidth?: number;
 *   menuGap?: number;
 *   flipThreshold?: number;
 *   footerMinHeight?: number;
 *   topPadding?: number;
 *   bottomPadding?: number;
 *   bottomBarGap?: number;
 * }} [options]
 */
export function computeComboboxPlacement({
	anchorRect = null,
	viewportWidth = 0,
	viewportHeight = 0,
	visualViewport = null,
	headerRect = null,
	bottomBarRect = null,
	preferredMaxHeight = undefined,
	mobileMaxHeight = 224,
	desktopMaxHeight = 320,
	breakpointWidth = 640,
	menuGap = 4,
	flipThreshold = COMBOBOX_FLIP_THRESHOLD_PX,
	footerMinHeight = COMBOBOX_FLIP_THRESHOLD_PX,
	topPadding = 8,
	bottomPadding = 8,
	bottomBarGap = 8
} = {}) {
	const effectiveWidth =
		Number(viewportWidth) || (visualViewport && Number(visualViewport.width)) || 0;
	const cap =
		Number.isFinite(Number(preferredMaxHeight)) && Number(preferredMaxHeight) > 0
			? Number(preferredMaxHeight)
			: effectiveWidth > 0 && effectiveWidth < breakpointWidth
				? mobileMaxHeight
				: desktopMaxHeight;

	if (!anchorRect) {
		return {
			openUpward: false,
			maxHeight: cap,
			showFooter: cap >= footerMinHeight,
			spaceAbove: cap,
			spaceBelow: cap,
			topLimit: 0,
			bottomLimit: Number(viewportHeight) || cap,
			bounds: null
		};
	}

	const bounds = getComboboxViewportBounds({
		viewportWidth: effectiveWidth,
		viewportHeight,
		visualViewport,
		headerRect,
		bottomBarRect,
		topPadding,
		bottomPadding,
		bottomBarGap
	});

	const gap = Math.max(0, Number(menuGap) || 0);
	const anchorTop = Number(anchorRect.top) || 0;
	const anchorBottom = Number(anchorRect.bottom) || 0;
	const rawSpaceBelow = bounds.bottomLimit - anchorBottom - gap;
	const rawSpaceAbove = anchorTop - bounds.topLimit - gap;
	const spaceBelow = Math.max(0, Math.floor(rawSpaceBelow));
	const spaceAbove = Math.max(0, Math.floor(rawSpaceAbove));

	const openUpward = rawSpaceBelow < flipThreshold && rawSpaceAbove > rawSpaceBelow;
	const availableSpace = openUpward ? spaceAbove : spaceBelow;
	const maxHeight = Math.max(0, Math.min(cap, availableSpace));

	return {
		openUpward,
		maxHeight,
		showFooter: maxHeight >= footerMinHeight,
		spaceAbove,
		spaceBelow,
		topLimit: bounds.topLimit,
		bottomLimit: bounds.bottomLimit,
		bounds
	};
}

/**
 * @param {{
 *   getBoundingClientRect?: () => { top?: number; bottom?: number };
 *   ownerDocument?: Document | null;
 * } | null | undefined} anchorEl
 * @param {Parameters<typeof computeComboboxPlacement>[0] & {
 *   headerSelector?: string;
 *   bottomBarSelector?: string;
 *   targetWindow?: (Window & typeof globalThis) | null;
 * }} [options]
 */
export function measureComboboxPlacement(anchorEl, options = {}) {
	const win =
		options.targetWindow ??
		anchorEl?.ownerDocument?.defaultView ??
		(typeof window !== 'undefined' ? window : null);
	if (!win || !anchorEl || typeof anchorEl.getBoundingClientRect !== 'function') {
		return computeComboboxPlacement(options);
	}
	const doc =
		anchorEl.ownerDocument || win.document || (typeof document !== 'undefined' ? document : null);
	const headerSelector = options.headerSelector ?? '.app-header';
	const bottomBarSelector = options.bottomBarSelector ?? '#volunteer-form-action-bar';
	const headerEl = doc && headerSelector ? doc.querySelector?.(headerSelector) : null;
	const bottomBarEl = doc && bottomBarSelector ? doc.querySelector?.(bottomBarSelector) : null;

	return computeComboboxPlacement({
		...options,
		anchorRect: anchorEl.getBoundingClientRect(),
		viewportWidth: win.innerWidth,
		viewportHeight: win.innerHeight,
		visualViewport: win.visualViewport || null,
		headerRect: headerEl?.getBoundingClientRect?.() || null,
		bottomBarRect: bottomBarEl?.getBoundingClientRect?.() || null
	});
}

/**
 * @param {() => void} onUpdate
 * @param {{
 *   addEventListener?: (type: string, listener: () => void, options?: any) => void;
 *   removeEventListener?: (type: string, listener: () => void, options?: any) => void;
 *   visualViewport?: {
 *     addEventListener?: (type: string, listener: () => void, options?: any) => void;
 *     removeEventListener?: (type: string, listener: () => void, options?: any) => void;
 *   } | null;
 * } | null} [targetWindow]
 */
export function observeComboboxViewport(
	onUpdate,
	targetWindow = typeof window !== 'undefined' ? window : null
) {
	if (!targetWindow || typeof onUpdate !== 'function') {
		return () => {};
	}
	const handleViewportChange = () => onUpdate();
	targetWindow.addEventListener?.('resize', handleViewportChange, { passive: true });
	targetWindow.addEventListener?.('scroll', handleViewportChange, { capture: true, passive: true });
	const vv = targetWindow.visualViewport;
	vv?.addEventListener?.('resize', handleViewportChange, { passive: true });
	vv?.addEventListener?.('scroll', handleViewportChange, { passive: true });

	return () => {
		targetWindow.removeEventListener?.('resize', handleViewportChange);
		targetWindow.removeEventListener?.('scroll', handleViewportChange, true);
		vv?.removeEventListener?.('resize', handleViewportChange);
		vv?.removeEventListener?.('scroll', handleViewportChange);
	};
}

export function reorderListItem(items, fromIndex, toIndex) {
	if (!Array.isArray(items) || items.length === 0) return [];
	if (fromIndex < 0 || fromIndex >= items.length) return [...items];
	const clampedTarget = Math.min(items.length - 1, Math.max(0, Math.trunc(Number(toIndex) || 0)));
	if (clampedTarget === fromIndex) return [...items];
	const next = [...items];
	const [moved] = next.splice(fromIndex, 1);
	next.splice(clampedTarget, 0, moved);
	return next;
}

/**
 * @param {unknown} node
 */
function isControlDisabled(node) {
	return Boolean(node && typeof node === 'object' && 'disabled' in node && node.disabled);
}

/**
 * Restores keyboard focus to a reordered control identified by `data-focus-key`,
 * falling back to its enabled sibling (`-up` <-> `-down`) or `-pos` select at list boundaries.
 * @param {string} focusKey
 * @param {{
 *   wait?: (() => Promise<unknown> | unknown) | undefined;
 *   root?: { querySelector?: (selector: string) => any } | null;
 * }} [options]
 */
export async function restoreControlFocus(
	focusKey,
	{ wait = undefined, root = typeof document !== 'undefined' ? document : null } = {}
) {
	if (!focusKey || !root || typeof root.querySelector !== 'function') return null;
	if (typeof wait === 'function') {
		await wait();
	}
	const escapeSelector = (/** @type {string} */ value) =>
		typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
			? CSS.escape(value)
			: String(value).replace(/["\\]/g, '\\$&');
	const queryByKey = (/** @type {string} */ key) =>
		root.querySelector?.(`[data-focus-key="${escapeSelector(key)}"]`) ?? null;

	let el = queryByKey(focusKey);
	if (!el || isControlDisabled(el)) {
		const fallbackKey = focusKey.endsWith('-up')
			? focusKey.replace(/-up$/, '-down')
			: focusKey.endsWith('-down')
				? focusKey.replace(/-down$/, '-up')
				: focusKey;
		const fallback = fallbackKey !== focusKey ? queryByKey(fallbackKey) : null;
		if (fallback && !isControlDisabled(fallback)) {
			el = fallback;
		} else {
			const posKey = focusKey.replace(/-(up|down|group)$/, '-pos');
			const posEl = queryByKey(posKey);
			if (posEl && !isControlDisabled(posEl)) {
				el = posEl;
			} else if (isControlDisabled(el)) {
				el = null;
			}
		}
	}
	if (el && typeof el.focus === 'function') {
		el.focus();
		return el;
	}
	return null;
}

/**
 * @param {any[]} articles
 * @param {any[]} subcategories
 * @param {{ articleId?: any; targetSubcategorySlug?: any; targetIndex?: number }} [options]
 */
export function reassignAndOrderLearnArticles(
	articles,
	subcategories,
	{ articleId = undefined, targetSubcategorySlug = undefined, targetIndex = undefined } = {}
) {
	const safeArticles = Array.isArray(articles) ? articles : [];
	const safeSubcategories = Array.isArray(subcategories) ? subcategories : [];

	const orderedGroupIds = ['uncategorized', ...safeSubcategories.map((sub) => sub.slug)];
	/** @type {Map<string, any[]>} */
	const groupMap = new Map(orderedGroupIds.map((groupId) => [groupId, []]));

	for (const article of safeArticles) {
		const groupId = article.subcategory_slug || 'uncategorized';
		if (!groupMap.has(groupId)) {
			groupMap.set(groupId, []);
			orderedGroupIds.push(groupId);
		}
		groupMap.get(groupId)?.push({ ...article });
	}

	let sourceGroupId = null;
	let sourceIndex = -1;
	for (const groupId of orderedGroupIds) {
		const list = groupMap.get(groupId) || [];
		const idx = list.findIndex((item) => item.id === articleId);
		if (idx !== -1) {
			sourceGroupId = groupId;
			sourceIndex = idx;
			break;
		}
	}

	if (sourceGroupId === null || sourceIndex === -1) {
		const unchanged = orderedGroupIds.flatMap((groupId) => {
			const slug = groupId === 'uncategorized' ? null : groupId;
			return (groupMap.get(groupId) || []).map((item, idx) => ({
				...item,
				subcategory_slug: slug,
				sort_order: idx
			}));
		});
		return {
			articles: unchanged,
			payload: unchanged.map((item) => ({
				id: item.id,
				sort_order: item.sort_order,
				subcategory_slug: item.subcategory_slug
			})),
			movedArticle: null,
			position: 1,
			sectionCount: 0,
			sectionSlug: null
		};
	}

	const nextSlug =
		targetSubcategorySlug === undefined
			? sourceGroupId === 'uncategorized'
				? null
				: sourceGroupId
			: targetSubcategorySlug
				? String(targetSubcategorySlug).trim()
				: null;
	const destGroupId = nextSlug || 'uncategorized';
	if (!groupMap.has(destGroupId)) {
		groupMap.set(destGroupId, []);
		orderedGroupIds.push(destGroupId);
	}

	let finalIndex = sourceIndex;
	if (destGroupId === sourceGroupId) {
		const currentList = groupMap.get(sourceGroupId) || [];
		const desiredIndex = targetIndex === undefined ? sourceIndex : targetIndex;
		const reordered = reorderListItem(currentList, sourceIndex, desiredIndex);
		finalIndex = Math.min(
			Math.max(0, Math.trunc(Number(desiredIndex) || 0)),
			Math.max(0, reordered.length - 1)
		);
		groupMap.set(sourceGroupId, reordered);
	} else {
		const sourceList = [...(groupMap.get(sourceGroupId) || [])];
		const [moved] = sourceList.splice(sourceIndex, 1);
		groupMap.set(sourceGroupId, sourceList);

		const destList = [...(groupMap.get(destGroupId) || [])];
		const insertAt =
			targetIndex === undefined
				? destList.length
				: Math.min(destList.length, Math.max(0, Math.trunc(Number(targetIndex) || 0)));
		destList.splice(insertAt, 0, { ...moved, subcategory_slug: nextSlug });
		finalIndex = insertAt;
		groupMap.set(destGroupId, destList);
	}

	const nextArticles = orderedGroupIds.flatMap((groupId) => {
		const slug = groupId === 'uncategorized' ? null : groupId;
		return (groupMap.get(groupId) || []).map((item, idx) => ({
			...item,
			subcategory_slug: slug,
			sort_order: idx
		}));
	});

	const destList = groupMap.get(destGroupId) || [];
	const movedArticle = nextArticles.find((item) => item.id === articleId) || null;

	return {
		articles: nextArticles,
		payload: nextArticles.map((item) => ({
			id: item.id,
			sort_order: item.sort_order,
			subcategory_slug: item.subcategory_slug
		})),
		movedArticle,
		position: finalIndex + 1,
		sectionCount: destList.length,
		sectionSlug: nextSlug
	};
}

export const DEFAULT_DISPLAY_GROUPS_BY_KIND = {
	asset: ['Where money lives', 'Other'],
	income: ['Money in', 'Other'],
	expense: ['Money out', 'Other'],
	liability: ['What we owe', 'Other'],
	equity: ['Group balance', 'Other']
};

export function buildAccountingBucketOptions(kind, existingGroups = [], currentGroup = '') {
	const seen = new Set();
	const options = [];
	const pushOption = (raw) => {
		const label = String(raw || '').trim();
		if (!label || seen.has(label)) return;
		seen.add(label);
		options.push(label);
	};

	pushOption(currentGroup);
	for (const group of Array.isArray(existingGroups) ? existingGroups : []) {
		pushOption(typeof group === 'string' ? group : group?.displayGroup);
	}
	for (const fallback of DEFAULT_DISPLAY_GROUPS_BY_KIND[kind] || ['Other']) {
		pushOption(fallback);
	}
	return options;
}

export const IMAGE_FRAME_PRESETS = [
	{ id: 'top-left', label: 'Top left', panX: -100, panY: -100 },
	{ id: 'top', label: 'Top', panX: 0, panY: -100 },
	{ id: 'top-right', label: 'Top right', panX: 100, panY: -100 },
	{ id: 'left', label: 'Left', panX: -100, panY: 0 },
	{ id: 'center', label: 'Center', panX: 0, panY: 0 },
	{ id: 'right', label: 'Right', panX: 100, panY: 0 },
	{ id: 'bottom-left', label: 'Bottom left', panX: -100, panY: 100 },
	{ id: 'bottom', label: 'Bottom', panX: 0, panY: 100 },
	{ id: 'bottom-right', label: 'Bottom right', panX: 100, panY: 100 }
];

export function isImageFramePresetUnlocked(preset, { canPanX = false, canPanY = false } = {}) {
	if (!preset || (!canPanX && !canPanY)) return false;
	const movesX = Number(preset.panX) !== 0;
	const movesY = Number(preset.panY) !== 0;
	if (movesX && !canPanX) return false;
	if (movesY && !canPanY) return false;
	return true;
}

export function getImageOutputDimensions(target) {
	if (target === 'logo') {
		return {
			width: 800,
			height: 800,
			aspectRatio: 1,
			aspectCss: '1 / 1',
			label: '1:1'
		};
	}
	return {
		width: 1600,
		height: 900,
		aspectRatio: 16 / 9,
		aspectCss: '16 / 9',
		label: '16:9'
	};
}

const PAN_OFFSET_EPSILON = 1e-6;

export function computeBoundedImageFrame({
	naturalWidth,
	naturalHeight,
	frameWidth,
	frameHeight,
	zoom = 1,
	panX = 0,
	panY = 0,
	minZoom = 1,
	maxZoom = 3
}) {
	const clampedZoom = clampNumber(zoom, minZoom, maxZoom);
	const clampedPanX = clampNumber(panX, -100, 100);
	const clampedPanY = clampNumber(panY, -100, 100);

	if (
		!Number.isFinite(naturalWidth) ||
		!Number.isFinite(naturalHeight) ||
		!Number.isFinite(frameWidth) ||
		!Number.isFinite(frameHeight) ||
		naturalWidth <= 0 ||
		naturalHeight <= 0 ||
		frameWidth <= 0 ||
		frameHeight <= 0
	) {
		return {
			zoom: clampedZoom,
			panX: clampedPanX,
			panY: clampedPanY,
			effectivePanX: 0,
			effectivePanY: 0,
			canPanX: false,
			canPanY: false,
			baseScale: 1,
			scale: clampedZoom,
			drawWidth: frameWidth || 0,
			drawHeight: frameHeight || 0,
			drawX: 0,
			drawY: 0,
			maxOffsetX: 0,
			maxOffsetY: 0,
			widthPercent: 100 * clampedZoom,
			heightPercent: 100 * clampedZoom,
			leftPercent: (1 - clampedZoom) * 50,
			topPercent: (1 - clampedZoom) * 50
		};
	}

	const baseScale = Math.max(frameWidth / naturalWidth, frameHeight / naturalHeight);
	const scale = baseScale * clampedZoom;
	const drawWidth = naturalWidth * scale;
	const drawHeight = naturalHeight * scale;
	const rawMaxOffsetX = Math.max(0, (drawWidth - frameWidth) / 2);
	const rawMaxOffsetY = Math.max(0, (drawHeight - frameHeight) / 2);
	const maxOffsetX = rawMaxOffsetX > PAN_OFFSET_EPSILON ? rawMaxOffsetX : 0;
	const maxOffsetY = rawMaxOffsetY > PAN_OFFSET_EPSILON ? rawMaxOffsetY : 0;
	const canPanX = maxOffsetX > 0;
	const canPanY = maxOffsetY > 0;
	const effectivePanX = canPanX ? clampedPanX || 0 : 0;
	const effectivePanY = canPanY ? clampedPanY || 0 : 0;
	const offsetX = canPanX ? -(effectivePanX / 100) * maxOffsetX : 0;
	const offsetY = canPanY ? -(effectivePanY / 100) * maxOffsetY : 0;
	const drawX = (frameWidth - drawWidth) / 2 + offsetX;
	const drawY = (frameHeight - drawHeight) / 2 + offsetY;

	return {
		zoom: clampedZoom,
		panX: clampedPanX,
		panY: clampedPanY,
		effectivePanX,
		effectivePanY,
		canPanX,
		canPanY,
		baseScale,
		scale,
		drawWidth,
		drawHeight,
		drawX,
		drawY,
		maxOffsetX,
		maxOffsetY,
		widthPercent: (drawWidth / frameWidth) * 100,
		heightPercent: (drawHeight / frameHeight) * 100,
		leftPercent: (drawX / frameWidth) * 100,
		topPercent: (drawY / frameHeight) * 100
	};
}
