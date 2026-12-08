export const DEFAULT_STATUS_DEBOUNCE_MS = 300;
/** @internal */
export const DEFAULT_REANNOUNCE_GAP_MS = 50;

/**
 * Normalizes a status announcement string.
 * @internal
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeStatusMessage(value) {
	return String(value ?? '')
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * Computes an optional screen-reader-only trailing context suffix for CopyStatusButton
 * so visible button text always forms the accessible name prefix across idle, copied,
 * and error states (WCAG 2.2 SC 2.5.3 Label in Name).
 *
 * @param {{
 *   copyState?: 'idle' | 'copied' | 'error',
 *   label?: string,
 *   copiedLabel?: string,
 *   errorLabel?: string,
 *   ariaLabel?: string
 * }} options
 * @returns {string}
 */
export function formatCopyButtonSrSuffix({
	copyState = 'idle',
	label = '',
	copiedLabel = '',
	errorLabel = '',
	ariaLabel = ''
}) {
	const activeLabel =
		copyState === 'copied' ? copiedLabel : copyState === 'error' ? errorLabel : label;
	const visible = String(activeLabel ?? '').trim();
	const full = String(ariaLabel ?? '').trim();
	if (!visible || !full || full.toLowerCase() === visible.toLowerCase()) {
		return '';
	}

	if (full.toLowerCase().startsWith(visible.toLowerCase())) {
		const rest = full.slice(visible.length);
		if (!rest.trim()) return '';
		return /^[,:;.\-–—]/.test(rest.trimStart()) ? rest : `, ${rest.trimStart()}`;
	}

	if (copyState !== 'idle' && /^copy\b/i.test(full)) {
		const rest = full.replace(/^copy\s*/i, '').trim();
		if (!rest || rest.toLowerCase() === visible.toLowerCase()) return '';
		return /^[,:;.\-–—]/.test(rest) ? rest : `, ${rest}`;
	}

	return `, ${full}`;
}

/**
 * Creates a framework-agnostic polite live-status controller that:
 * 1. Suppresses announcements during initial page load (`arm()` captures baseline without emitting).
 * 2. Debounces rapid updates by `debounceMs` (default 300ms).
 * 3. Re-announces identical consecutive messages when `announceKey` changes by briefly clearing
 *    the live container before re-inserting the message.
 *
 * @param {{
 *   onUpdate: (text: string) => void,
 *   debounceMs?: number,
 *   reannounceGapMs?: number,
 *   setTimer?: (callback: () => void, delay?: number) => any,
 *   clearTimer?: (id: any) => void
 * }} options
 */
export function createLiveStatusController({
	onUpdate,
	debounceMs = DEFAULT_STATUS_DEBOUNCE_MS,
	reannounceGapMs = DEFAULT_REANNOUNCE_GAP_MS,
	setTimer = setTimeout,
	clearTimer = clearTimeout
}) {
	let armed = false;
	let currentAnnounced = '';
	let lastMessage = '';
	/** @type {unknown} */
	let lastKey = undefined;
	/** @type {ReturnType<typeof setTimeout> | null} */
	let debounceTimer = null;
	/** @type {ReturnType<typeof setTimeout> | null} */
	let reannounceTimer = null;

	function clearTimers() {
		if (debounceTimer !== null) {
			clearTimer(debounceTimer);
			debounceTimer = null;
		}
		if (reannounceTimer !== null) {
			clearTimer(reannounceTimer);
			reannounceTimer = null;
		}
	}

	/**
	 * @param {string} nextText
	 */
	function emit(nextText) {
		currentAnnounced = nextText;
		onUpdate(nextText);
	}

	/**
	 * @param {string} nextMessage
	 */
	function commit(nextMessage) {
		if (!nextMessage) {
			if (currentAnnounced !== '') emit('');
			return;
		}

		if (currentAnnounced === nextMessage) {
			emit('');
			const gap = Math.max(16, Number(reannounceGapMs) || DEFAULT_REANNOUNCE_GAP_MS);
			reannounceTimer = setTimer(() => {
				reannounceTimer = null;
				emit(nextMessage);
			}, gap);
			return;
		}

		emit(nextMessage);
	}

	/**
	 * Records the initial page-load baseline without emitting an announcement.
	 * @param {unknown} initialMessage
	 * @param {unknown} [initialKey]
	 */
	function arm(initialMessage = '', initialKey = undefined) {
		lastMessage = normalizeStatusMessage(initialMessage);
		lastKey = initialKey;
		armed = true;
	}

	/**
	 * Schedules an announcement if armed and either the message or announceKey changed.
	 * @param {unknown} message
	 * @param {unknown} [announceKey]
	 * @param {number} [overrideDebounceMs]
	 */
	function update(message, announceKey = undefined, overrideDebounceMs = debounceMs) {
		const nextMessage = normalizeStatusMessage(message);
		if (!armed) {
			lastMessage = nextMessage;
			lastKey = announceKey;
			return;
		}

		if (nextMessage === lastMessage && Object.is(announceKey, lastKey)) {
			return;
		}

		lastMessage = nextMessage;
		lastKey = announceKey;
		clearTimers();

		if (!nextMessage) {
			if (currentAnnounced !== '') emit('');
			return;
		}

		const delay = Math.max(
			0,
			Number.isFinite(Number(overrideDebounceMs)) ? Number(overrideDebounceMs) : debounceMs
		);
		if (delay === 0) {
			commit(nextMessage);
			return;
		}

		debounceTimer = setTimer(() => {
			debounceTimer = null;
			commit(nextMessage);
		}, delay);
	}

	function destroy() {
		clearTimers();
		armed = false;
	}

	return {
		arm,
		update,
		destroy,
		get isArmed() {
			return armed;
		},
		get current() {
			return currentAnnounced;
		}
	};
}
