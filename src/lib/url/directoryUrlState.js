import { resolveEffectiveGroupTypeNames } from '#lib/groups/taxonomyClassifier.js';

const VALID_DIRECTORY_VIEWS = new Set(['list', 'calendar', 'map']);
const VALID_RIDE_SORTS = new Set(['proximity', 'date', 'soonest', 'name']);
const TRUTHY_PARAM_VALUES = new Set(['1', 'true', 'yes', 'on']);

function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

function coerceTruthyParam(value) {
	if (typeof value === 'boolean') return value;
	const normalized = safeTrim(value).toLowerCase();
	return TRUTHY_PARAM_VALUES.has(normalized);
}

function parsePositiveIntParam(value, fallback = 1) {
	const parsed = Number.parseInt(safeTrim(value), 10);
	return Number.isFinite(parsed) && parsed >= 1 ? parsed : fallback;
}

export function formatMonthParam(date) {
	if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

export function parseMonthParam(value) {
	const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(safeTrim(value));
	if (!match) return null;
	const year = Number(match[1]);
	const monthIndex = Number(match[2]) - 1;
	const date = new Date(year, monthIndex, 1);
	return Number.isNaN(date.getTime()) ? null : date;
}

export function normalizeDirectoryView(value, fallback = 'list') {
	const normalized = safeTrim(value).toLowerCase();
	return VALID_DIRECTORY_VIEWS.has(normalized) ? normalized : fallback;
}

/**
 * @typedef {{ get(name: string): string | null; getAll?(name: string): string[] } | URLSearchParams | URL | string | null | undefined} SearchParamsInput
 */

/**
 * @param {SearchParamsInput} input
 * @returns {{ get(name: string): string | null; getAll?(name: string): string[] }}
 */
function asSearchParams(input) {
	if (input instanceof URLSearchParams) return input;
	if (input instanceof URL) return input.searchParams;
	if (input && typeof input === 'object' && typeof input.get === 'function') return input;
	return new URLSearchParams(typeof input === 'string' ? input : '');
}

/**
 * @param {{ get(name: string): string | null; getAll?(name: string): string[] }} sp
 * @param {string} name
 * @returns {number[]}
 */
function parsePositiveIntListParam(sp, name) {
	const rawValues =
		typeof sp.getAll === 'function' ? sp.getAll(name) : sp.get(name) !== null ? [sp.get(name)] : [];
	/** @type {Set<number>} */
	const seen = new Set();
	/** @type {number[]} */
	const ids = [];
	for (const raw of rawValues) {
		for (const part of String(raw ?? '').split(',')) {
			const trimmed = safeTrim(part);
			if (!/^\d+$/.test(trimmed)) continue;
			const parsed = Number.parseInt(trimmed, 10);
			if (Number.isFinite(parsed) && parsed > 0 && !seen.has(parsed)) {
				seen.add(parsed);
				ids.push(parsed);
			}
		}
	}
	return ids;
}

/**
 * @param {Iterable<number | string> | null | undefined} values
 * @returns {number[]}
 */
function normalizePositiveIntList(values) {
	if (!values) return [];
	/** @type {Set<number>} */
	const seen = new Set();
	/** @type {number[]} */
	const ids = [];
	for (const value of values) {
		const trimmed = safeTrim(value);
		if (!/^\d+$/.test(trimmed)) continue;
		const parsed = Number.parseInt(trimmed, 10);
		if (Number.isFinite(parsed) && parsed > 0 && !seen.has(parsed)) {
			seen.add(parsed);
			ids.push(parsed);
		}
	}
	return ids;
}

/**
 * @param {URL | string} urlInput
 */
function cloneUrl(urlInput) {
	return urlInput instanceof URL ? new URL(urlInput.toString()) : new URL(String(urlInput));
}

/**
 * @param {SearchParamsInput} searchParamsInput
 * @param {{ difficultyOptions?: string[] }} [options]
 */
export function parseRideUrlState(searchParamsInput, { difficultyOptions = [] } = {}) {
	const sp = asSearchParams(searchParamsInput);
	const q = safeTrim(sp.get('q') ?? sp.get('search'));
	const rawDifficulty = safeTrim(sp.get('difficulty'));
	let difficulty = 'all';
	if (rawDifficulty && rawDifficulty.toLowerCase() !== 'all') {
		const matched = difficultyOptions.find(
			(option) => safeTrim(option).toLowerCase() === rawDifficulty.toLowerCase()
		);
		difficulty = matched ?? rawDifficulty;
	}

	const hostParam = safeTrim(sp.get('host')).toLowerCase();
	const needsHost =
		coerceTruthyParam(sp.get('needsHost') ?? sp.get('needs_host')) ||
		hostParam === 'unclaimed' ||
		hostParam === 'needed';
	const host_group_id = safeTrim(sp.get('host_group_id') ?? sp.get('hostGroupId'));
	const country = safeTrim(sp.get('country')).toUpperCase();
	const state_region = safeTrim(sp.get('state_region') ?? sp.get('region'));
	const city = safeTrim(sp.get('city'));
	const rawScope = safeTrim(sp.get('scope')).toLowerCase();
	const scope = rawScope === 'global' ? 'global' : '';
	const rawSort = safeTrim(sp.get('sort')).toLowerCase();
	const sort = VALID_RIDE_SORTS.has(rawSort) ? rawSort : '';
	const view = normalizeDirectoryView(sp.get('view'), 'list');
	const page = parsePositiveIntParam(sp.get('page'), 1);
	const monthDate = parseMonthParam(sp.get('month'));

	return {
		q,
		difficulty,
		needsHost,
		host_group_id,
		country,
		state_region,
		city,
		scope,
		sort,
		view,
		page,
		monthDate,
		month: monthDate ? formatMonthParam(monthDate) : ''
	};
}

/**
 * @param {URL | string} urlInput
 * @param {{
 *   q?: string;
 *   difficulty?: string;
 *   needsHost?: boolean;
 *   host_group_id?: string;
 *   hostGroupId?: string;
 *   country?: string;
 *   state_region?: string;
 *   stateRegion?: string;
 *   city?: string;
 *   scope?: string;
 *   sort?: string;
 *   view?: string;
 *   page?: number;
 *   monthDate?: Date | null;
 *   defaultMonthDate?: Date | null;
 *   monthTouched?: boolean;
 * }} [options]
 */
export function applyRideUrlState(
	urlInput,
	{
		q = '',
		difficulty = 'all',
		needsHost = false,
		host_group_id = '',
		hostGroupId = '',
		country = '',
		state_region = '',
		stateRegion = '',
		city = '',
		scope = '',
		sort = '',
		view = 'list',
		page = 1,
		monthDate = null,
		defaultMonthDate = null,
		monthTouched = false
	} = {}
) {
	const url = cloneUrl(urlInput);
	const sp = url.searchParams;

	sp.delete('search');
	sp.delete('needs_host');
	sp.delete('host');
	sp.delete('hostGroupId');
	sp.delete('region');

	const trimmedQ = safeTrim(q);
	if (trimmedQ) sp.set('q', trimmedQ);
	else sp.delete('q');

	const trimmedDifficulty = safeTrim(difficulty);
	if (trimmedDifficulty && trimmedDifficulty.toLowerCase() !== 'all') {
		sp.set('difficulty', trimmedDifficulty);
	} else {
		sp.delete('difficulty');
	}

	if (needsHost) sp.set('needsHost', '1');
	else sp.delete('needsHost');

	const trimmedHostGroupId = safeTrim(host_group_id || hostGroupId);
	if (trimmedHostGroupId) sp.set('host_group_id', trimmedHostGroupId);
	else sp.delete('host_group_id');

	const trimmedCountry = safeTrim(country).toUpperCase();
	if (trimmedCountry) sp.set('country', trimmedCountry);
	else sp.delete('country');

	const trimmedRegion = safeTrim(state_region || stateRegion);
	if (trimmedRegion) sp.set('state_region', trimmedRegion);
	else sp.delete('state_region');

	const trimmedCity = safeTrim(city);
	if (trimmedCity) sp.set('city', trimmedCity);
	else sp.delete('city');

	if (safeTrim(scope).toLowerCase() === 'global') sp.set('scope', 'global');
	else sp.delete('scope');

	const normalizedSort = safeTrim(sort).toLowerCase();
	if (normalizedSort && normalizedSort !== 'proximity' && VALID_RIDE_SORTS.has(normalizedSort)) {
		sp.set('sort', normalizedSort);
	} else {
		sp.delete('sort');
	}

	const normalizedView = normalizeDirectoryView(view, 'list');
	if (normalizedView !== 'list') sp.set('view', normalizedView);
	else sp.delete('view');

	const normalizedPage = parsePositiveIntParam(page, 1);
	if (normalizedPage > 1) sp.set('page', String(normalizedPage));
	else sp.delete('page');

	const monthKey = formatMonthParam(monthDate);
	const defaultMonthKey = formatMonthParam(defaultMonthDate);
	if (monthKey && monthTouched && monthKey !== defaultMonthKey) {
		sp.set('month', monthKey);
	} else {
		sp.delete('month');
	}

	return url;
}

/**
 * @param {SearchParamsInput} searchParamsInput
 */
export function parseVolunteerUrlState(searchParamsInput) {
	const sp = asSearchParams(searchParamsInput);
	const search = sp.get('search') ?? sp.get('q') ?? '';
	const location = sp.get('location') ?? '';
	const hostGroupId = safeTrim(sp.get('hostGroupId'));
	const eventType = safeTrim(sp.get('eventType'));
	const view = normalizeDirectoryView(sp.get('view'), 'list');
	const monthDate = parseMonthParam(sp.get('month'));

	return {
		search,
		location,
		hostGroupId,
		eventType,
		view,
		monthDate,
		month: monthDate ? formatMonthParam(monthDate) : ''
	};
}

/**
 * @param {URL | string} urlInput
 * @param {{
 *   search?: string;
 *   location?: string;
 *   hostGroupId?: string;
 *   eventType?: string;
 *   view?: string;
 *   monthDate?: Date | null;
 *   defaultMonthDate?: Date | null;
 *   monthTouched?: boolean;
 * }} [options]
 */
export function applyVolunteerUrlState(
	urlInput,
	{
		search = '',
		location = '',
		hostGroupId = '',
		eventType = '',
		view = 'list',
		monthDate = null,
		defaultMonthDate = null,
		monthTouched = false
	} = {}
) {
	const url = cloneUrl(urlInput);
	const sp = url.searchParams;

	sp.delete('q');

	const trimmedSearch = safeTrim(search);
	if (trimmedSearch) sp.set('search', trimmedSearch);
	else sp.delete('search');

	const trimmedLocation = safeTrim(location);
	if (trimmedLocation) sp.set('location', trimmedLocation);
	else sp.delete('location');

	const trimmedHostGroupId = safeTrim(hostGroupId);
	if (trimmedHostGroupId) sp.set('hostGroupId', trimmedHostGroupId);
	else sp.delete('hostGroupId');

	const trimmedEventType = safeTrim(eventType);
	if (trimmedEventType) sp.set('eventType', trimmedEventType);
	else sp.delete('eventType');

	const normalizedView = normalizeDirectoryView(view, 'list');
	if (normalizedView !== 'list') sp.set('view', normalizedView);
	else sp.delete('view');

	const monthKey = formatMonthParam(monthDate);
	const defaultMonthKey = formatMonthParam(defaultMonthDate);
	if (monthKey && monthTouched && monthKey !== defaultMonthKey) {
		sp.set('month', monthKey);
	} else {
		sp.delete('month');
	}

	return url;
}

/**
 * @param {SearchParamsInput} searchParamsInput
 * @param {{
 *   pageSize?: number;
 *   categoryPairs?: Array<[string, string]>;
 *   categories?: string[];
 * }} [options]
 */
export function parseLearnUrlState(
	searchParamsInput,
	{ pageSize = 12, categoryPairs = [], categories = [] } = {}
) {
	const sp = asSearchParams(searchParamsInput);
	const search = sp.get('q') ?? sp.get('search') ?? '';
	const rawCategory = safeTrim(sp.get('category'));
	let category = 'all';
	if (rawCategory && rawCategory.toLowerCase() !== 'all') {
		const lower = rawCategory.toLowerCase();
		const fromPair = categoryPairs.find(
			([catName, catSlug]) =>
				safeTrim(catName).toLowerCase() === lower || safeTrim(catSlug).toLowerCase() === lower
		);
		const fromList = categories.find((catName) => safeTrim(catName).toLowerCase() === lower);
		category = fromPair?.[0] ?? fromList ?? rawCategory;
	}

	const rawVisible = parsePositiveIntParam(sp.get('visible') ?? sp.get('count'), 0);
	const page = parsePositiveIntParam(sp.get('page'), 1);
	const visibleCount =
		rawVisible > pageSize ? Math.ceil(rawVisible / pageSize) * pageSize : page * pageSize;

	return {
		search,
		category,
		page: Math.max(1, Math.ceil(visibleCount / pageSize)),
		visibleCount
	};
}

/**
 * @param {URL | string} urlInput
 * @param {{
 *   search?: string;
 *   category?: string;
 *   visibleCount?: number;
 *   pageSize?: number;
 * }} [options]
 */
export function applyLearnUrlState(
	urlInput,
	{ search = '', category = 'all', visibleCount = 12, pageSize = 12 } = {}
) {
	const url = cloneUrl(urlInput);
	const sp = url.searchParams;

	sp.delete('search');
	sp.delete('visible');
	sp.delete('count');

	const trimmedSearch = safeTrim(search);
	if (trimmedSearch) sp.set('q', trimmedSearch);
	else sp.delete('q');

	const trimmedCategory = safeTrim(category);
	if (trimmedCategory && trimmedCategory.toLowerCase() !== 'all') {
		sp.set('category', trimmedCategory);
	} else {
		sp.delete('category');
	}

	const safePageSize = Math.max(1, pageSize);
	const page = Math.max(1, Math.ceil(Math.max(safePageSize, visibleCount) / safePageSize));
	if (page > 1) sp.set('page', String(page));
	else sp.delete('page');

	return url;
}

/**
 * @param {SearchParamsInput} searchParamsInput
 */
export function parseGroupsUrlState(searchParamsInput) {
	const sp = asSearchParams(searchParamsInput);
	const q = safeTrim(sp.get('q') ?? sp.get('search'));
	const country = safeTrim(sp.get('country')).toUpperCase();
	const state_region = safeTrim(sp.get('state_region'));
	const group_type_ids = parsePositiveIntListParam(sp, 'group_type_ids');
	const skill_level_ids = parsePositiveIntListParam(sp, 'skill_level_ids');
	const audience_focus_ids = parsePositiveIntListParam(sp, 'audience_focus_ids');
	const riding_discipline_ids = parsePositiveIntListParam(sp, 'riding_discipline_ids');
	const rawSort = safeTrim(sp.get('sort')).toLowerCase();
	const sort = rawSort === 'name' || rawSort === 'proximity' ? rawSort : '';
	const view = normalizeDirectoryView(sp.get('view'), 'list') === 'map' ? 'map' : 'list';
	const page = parsePositiveIntParam(sp.get('page'), 1);

	return {
		q,
		country,
		state_region,
		group_type_ids,
		skill_level_ids,
		audience_focus_ids,
		riding_discipline_ids,
		sort,
		view,
		page
	};
}

/**
 * @param {URL | string} urlInput
 * @param {{
 *   q?: string;
 *   country?: string;
 *   state_region?: string;
 *   group_type_ids?: Iterable<number | string> | null;
 *   skill_level_ids?: Iterable<number | string> | null;
 *   audience_focus_ids?: Iterable<number | string> | null;
 *   riding_discipline_ids?: Iterable<number | string> | null;
 *   sort?: string;
 *   view?: string;
 *   page?: number;
 * }} [options]
 */
export function applyGroupsUrlState(
	urlInput,
	{
		q = '',
		country = '',
		state_region = '',
		group_type_ids = [],
		skill_level_ids = [],
		audience_focus_ids = [],
		riding_discipline_ids = [],
		sort = '',
		view = 'list',
		page = 1
	} = {}
) {
	const url = cloneUrl(urlInput);
	const sp = url.searchParams;

	sp.delete('search');

	const trimmedQ = safeTrim(q);
	if (trimmedQ) sp.set('q', trimmedQ);
	else sp.delete('q');

	const trimmedCountry = safeTrim(country).toUpperCase();
	if (trimmedCountry) sp.set('country', trimmedCountry);
	else sp.delete('country');

	const trimmedRegion = safeTrim(state_region);
	if (trimmedRegion) sp.set('state_region', trimmedRegion);
	else sp.delete('state_region');

	const normalizedSort = safeTrim(sort).toLowerCase();
	if (normalizedSort === 'name') sp.set('sort', 'name');
	else sp.delete('sort');

	sp.delete('group_type_ids');
	for (const id of normalizePositiveIntList(group_type_ids)) {
		sp.append('group_type_ids', String(id));
	}

	sp.delete('skill_level_ids');
	for (const id of normalizePositiveIntList(skill_level_ids)) {
		sp.append('skill_level_ids', String(id));
	}

	sp.delete('audience_focus_ids');
	for (const id of normalizePositiveIntList(audience_focus_ids)) {
		sp.append('audience_focus_ids', String(id));
	}

	sp.delete('riding_discipline_ids');
	for (const id of normalizePositiveIntList(riding_discipline_ids)) {
		sp.append('riding_discipline_ids', String(id));
	}

	const normalizedView = normalizeDirectoryView(view, 'list') === 'map' ? 'map' : 'list';
	if (normalizedView === 'map') sp.set('view', 'map');
	else sp.delete('view');

	const normalizedPage = parsePositiveIntParam(page, 1);
	if (normalizedPage > 1) sp.set('page', String(normalizedPage));
	else sp.delete('page');

	return url;
}

/**
 * @internal
 * @param {Array<{ id: number | string }>} [groupTypes]
 * @param {Array<number | string>} [selectedGroupTypeIds]
 * @param {number} [visibleLimit]
 */
export function countOverflowGroupTypes(
	groupTypes = [],
	selectedGroupTypeIds = [],
	visibleLimit = 6
) {
	if (!Array.isArray(groupTypes) || !Array.isArray(selectedGroupTypeIds)) return 0;
	if (!selectedGroupTypeIds.length || groupTypes.length <= visibleLimit) return 0;
	const selectedSet = new Set(normalizePositiveIntList(selectedGroupTypeIds));
	return groupTypes.slice(Math.max(0, visibleLimit)).reduce((count, type) => {
		const id = Number(type?.id);
		return count + (Number.isFinite(id) && selectedSet.has(id) ? 1 : 0);
	}, 0);
}

/**
 * @param {{
 *   groupTypes?: Array<{ id: number | string }>;
 *   group_type_ids?: Array<number | string>;
 *   skill_level_ids?: Array<number | string>;
 *   audience_focus_ids?: Array<number | string>;
 *   riding_discipline_ids?: Array<number | string>;
 *   visibleTypeLimit?: number;
 * }} [options]
 */
export function countAdvancedGroupFilters({
	groupTypes = [],
	group_type_ids = [],
	skill_level_ids = [],
	audience_focus_ids = [],
	riding_discipline_ids = [],
	visibleTypeLimit = 6
} = {}) {
	return (
		normalizePositiveIntList(skill_level_ids).length +
		normalizePositiveIntList(audience_focus_ids).length +
		normalizePositiveIntList(riding_discipline_ids).length +
		countOverflowGroupTypes(groupTypes, group_type_ids, visibleTypeLimit)
	);
}

/**
 * @param {{
 *   id?: string | number | null;
 *   badge?: string | null;
 *   group_x_group_types?: Array<{ group_type_id?: number | string | null }> | null;
 * } | null | undefined} point
 * @param {Array<{ id: number | string; name?: string | null }>} [groupTypes]
 * @param {Record<string, string[]>} [fallbackTypesMap]
 */
export function resolveGroupMapBadge(point, groupTypes = [], fallbackTypesMap = {}) {
	if (!point || typeof point !== 'object') return '';
	const existingBadge = safeTrim(point.badge);
	if (existingBadge) return existingBadge;

	/** @type {string[]} */
	const explicitNames = [];
	if (Array.isArray(point.group_x_group_types) && point.group_x_group_types.length > 0) {
		/** @type {Map<number, string>} */
		const typeNameById = new Map();
		for (const type of groupTypes || []) {
			const id = Number(type?.id);
			const name = safeTrim(type?.name);
			if (Number.isFinite(id) && name) {
				typeNameById.set(id, name);
			}
		}
		for (const relation of point.group_x_group_types) {
			const typeId = Number(relation?.group_type_id);
			const name = typeNameById.get(typeId);
			if (name) explicitNames.push(name);
		}
	}

	if (explicitNames.length === 0) {
		const key = point.id !== null && point.id !== undefined ? String(point.id) : '';
		const fallbackList = key && fallbackTypesMap ? fallbackTypesMap[key] : undefined;
		if (Array.isArray(fallbackList)) {
			for (const item of fallbackList) {
				const trimmed = safeTrim(item);
				if (trimmed) explicitNames.push(trimmed);
			}
		}
	}

	const effectiveNames = resolveEffectiveGroupTypeNames(point, explicitNames, groupTypes);
	return effectiveNames.length > 0 ? safeTrim(effectiveNames[0]) : '';
}

/**
 * @param {Record<string, any>} point
 * @param {Array<{ id: number | string; name?: string | null }>} [groupTypes]
 * @param {Record<string, string[]>} [fallbackTypesMap]
 */
export function mapGroupPointWithBadge(point, groupTypes = [], fallbackTypesMap = {}) {
	const badge = resolveGroupMapBadge(point, groupTypes, fallbackTypesMap);
	/** @type {Record<string, any>} */
	const mapped = { ...(point || {}), badge };
	delete mapped.group_x_group_types;
	return mapped;
}

/**
 * @param {Element | null | undefined} inputEl
 * @returns {boolean}
 */
export function isInputFocused(inputEl) {
	return Boolean(inputEl && typeof document !== 'undefined' && document.activeElement === inputEl);
}

/**
 * @param {string} currentValue
 * @param {string} nextValue
 * @param {Element | null | undefined} inputEl
 * @param {boolean} [forceInputs]
 * @returns {string}
 */
export function resolveSyncedInputValue(currentValue, nextValue, inputEl, forceInputs = false) {
	if (forceInputs) return nextValue;
	if (isInputFocused(inputEl)) return currentValue;
	if (nextValue && currentValue.trim() === nextValue) return currentValue;
	return nextValue;
}

/**
 * @param {Node | null | undefined} containerEl
 * @returns {boolean}
 */
export function isFocusInsideContainer(containerEl) {
	return Boolean(
		containerEl &&
		typeof document !== 'undefined' &&
		typeof Node !== 'undefined' &&
		document.activeElement instanceof Node &&
		containerEl.contains(document.activeElement)
	);
}

/**
 * @typedef {{
 *   type?: string | null;
 *   to?: { url?: URL | null } | null;
 * } | null | undefined} DirectoryNavigationLike
 */

/**
 * Dependency-injected URL sync controller for directory routes that navigate with `goto`.
 * Kept free of `$app/*` imports so server modules and Node tests can import this module directly.
 *
 * @param {{
 *   goto: (target: string, options: { replace: boolean; reset: false }) => any;
 *   debounceMs?: number;
 *   getHref?: () => string;
 *   setTimeoutFn?: typeof setTimeout;
 *   clearTimeoutFn?: typeof clearTimeout;
 * }} deps
 */
export function createDirectoryUrlSyncController({
	goto,
	debounceMs = 280,
	getHref = () => window.location.href,
	setTimeoutFn = setTimeout,
	clearTimeoutFn = clearTimeout
}) {
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let applyTimer;
	let hasPendingApply = false;
	/** @type {string | null} */
	let activeGotoTarget = null;
	let activeGotoToken = 0;
	let gotoRequestSeq = 0;

	function cancelPendingApply() {
		clearTimeoutFn(applyTimer);
		applyTimer = undefined;
		hasPendingApply = false;
	}

	function clearActiveGoto() {
		activeGotoTarget = null;
		activeGotoToken = 0;
	}

	function canSyncFromServer() {
		return !hasPendingApply && activeGotoTarget === null;
	}

	/**
	 * @param {() => void} callback
	 */
	function scheduleApply(callback) {
		clearTimeoutFn(applyTimer);
		hasPendingApply = true;
		applyTimer = setTimeoutFn(() => {
			hasPendingApply = false;
			applyTimer = undefined;
			callback();
		}, debounceMs);
	}

	/**
	 * @param {DirectoryNavigationLike} navigation
	 * @param {() => void} [onNonGoto]
	 */
	function handleBeforeNavigate(navigation, onNonGoto) {
		if (navigation?.type !== 'goto') {
			cancelPendingApply();
			clearActiveGoto();
			onNonGoto?.();
		}
	}

	/**
	 * @param {DirectoryNavigationLike} navigation
	 * @param {() => void} [onNonGoto]
	 */
	function handleAfterNavigate(navigation, onNonGoto) {
		if (navigation?.type === 'goto') {
			if (activeGotoTarget !== null && navigation.to?.url) {
				const committedTarget = `${navigation.to.url.pathname}${navigation.to.url.search}`;
				if (committedTarget === activeGotoTarget) {
					clearActiveGoto();
				}
			}
			return;
		}
		cancelPendingApply();
		clearActiveGoto();
		onNonGoto?.();
	}

	/**
	 * @param {(baseUrl: URL, currentUrl: URL) => URL | null | undefined} buildNextUrl
	 * @param {{
	 *   replace?: boolean;
	 *   onSettled?: () => void;
	 * }} [options]
	 * @returns {boolean}
	 */
	function navigate(buildNextUrl, { replace = true, onSettled } = {}) {
		let gotoToken = 0;
		try {
			cancelPendingApply();
			const currentUrl = new URL(getHref());
			const baseUrl =
				activeGotoTarget !== null ? new URL(activeGotoTarget, currentUrl.origin) : currentUrl;

			const nextUrl = buildNextUrl(baseUrl, currentUrl);
			if (!nextUrl) return false;

			const currentTarget = `${currentUrl.pathname}${currentUrl.search}`;
			const baselineTarget = activeGotoTarget ?? currentTarget;
			const target = `${nextUrl.pathname}${nextUrl.search}`;
			if (target === baselineTarget) return false;

			gotoToken = ++gotoRequestSeq;
			activeGotoToken = gotoToken;
			activeGotoTarget = target;

			void Promise.resolve(goto(target, { replace, reset: false })).then(
				() => {
					if (gotoToken === activeGotoToken) {
						clearActiveGoto();
					}
					onSettled?.();
				},
				() => {
					if (gotoToken === activeGotoToken) {
						clearActiveGoto();
					}
				}
			);
			return true;
		} catch {
			if (gotoToken && gotoToken === activeGotoToken) {
				clearActiveGoto();
			}
			return false;
		}
	}

	function destroy() {
		cancelPendingApply();
	}

	return {
		cancelPendingApply,
		clearActiveGoto,
		canSyncFromServer,
		scheduleApply,
		handleBeforeNavigate,
		handleAfterNavigate,
		navigate,
		destroy
	};
}
