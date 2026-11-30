/**
 * Accept only same-origin paths for post-authentication redirects.
 *
 * This is shared by server routes and the browser confirmation page so the
 * redirect contract cannot drift between the two sides of the login flow.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSafeInternalPath(value) {
	if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return false;
	if (
		value.includes('\\') ||
		[...value].some((character) => {
			const code = character.charCodeAt(0);
			return code < 0x20 || code > 0x7e;
		})
	) {
		return false;
	}

	try {
		const decoded = decodeURIComponent(value);
		if (
			decoded.startsWith('//') ||
			decoded.includes('\\') ||
			[...decoded].some((character) => {
				const code = character.charCodeAt(0);
				return code < 0x20 || code === 0x7f;
			})
		) {
			return false;
		}
		const parsed = new URL(value, 'https://internal.invalid');
		return parsed.origin === 'https://internal.invalid' && !parsed.pathname.startsWith('//');
	} catch {
		return false;
	}
}

/**
 * @typedef {{
 *   full_name?: unknown;
 *   fullName?: unknown;
 *   email?: unknown;
 *   phone?: unknown;
 * }} LoginMembershipContactDraft
 */

/**
 * @type {{
 *   pathname: string;
 *   build: (context?: { email?: string }) => string;
 *   buildMembershipContact: ((context?: { email?: string }) => LoginMembershipContactDraft | null) | null;
 * } | null}
 */
let registeredLoginReturnPathEntry = null;

/**
 * @param {unknown} value
 * @param {number} maxLength
 * @returns {string}
 */
function sanitizeLoginContactField(value, maxLength) {
	if (value === null || value === undefined) return '';
	let cleaned = '';
	for (const ch of String(value)) {
		const code = ch.charCodeAt(0);
		if (ch === '\\' || code < 0x20 || code === 0x7f) continue;
		cleaned += ch;
	}
	return cleaned.trim().slice(0, maxLength);
}

/**
 * @param {string} rawPath
 * @returns {boolean}
 */
function hasDotPathSegment(rawPath) {
	let decodedPath = rawPath;
	try {
		decodedPath = decodeURIComponent(rawPath);
	} catch {
		return true;
	}
	const pathnameOnly = decodedPath.split(/[?#]/, 1)[0] || '';
	return pathnameOnly.split('/').some((segment) => segment === '.' || segment === '..');
}

/**
 * Register a route-scoped builder that enriches the post-login `returnTo` query
 * string (and optional server-sealed membership contact payload) for `pathname`
 * without mutating `window`. Returns an unregister cleanup.
 *
 * @param {string} pathname
 * @param {(context?: { email?: string }) => string} build
 * @param {{
 *   buildMembershipContact?: ((context?: { email?: string }) => LoginMembershipContactDraft | null) | null;
 * }} [options]
 * @returns {() => void}
 */
export function registerLoginReturnPathBuilder(pathname, build, options = {}) {
	if (typeof pathname !== 'string' || !pathname.startsWith('/') || typeof build !== 'function') {
		return () => {};
	}
	const entry = {
		pathname,
		build,
		buildMembershipContact:
			typeof options?.buildMembershipContact === 'function' ? options.buildMembershipContact : null
	};
	registeredLoginReturnPathEntry = entry;
	return () => {
		if (registeredLoginReturnPathEntry === entry) {
			registeredLoginReturnPathEntry = null;
		}
	};
}

/**
 * Resolve a registered login return path only when it targets the exact active
 * `currentPathname` and passes `isSafeInternalPath`.
 *
 * @param {string} currentPathname
 * @param {{ email?: string }} [context]
 * @returns {string}
 */
export function resolveRegisteredLoginReturnPath(currentPathname, context = {}) {
	if (
		!registeredLoginReturnPathEntry ||
		typeof currentPathname !== 'string' ||
		registeredLoginReturnPathEntry.pathname !== currentPathname
	) {
		return '';
	}
	try {
		const candidate = String(registeredLoginReturnPathEntry.build(context) || '').trim();
		if (!isSafeInternalPath(candidate) || hasDotPathSegment(candidate)) {
			return '';
		}
		const parsed = new URL(candidate, 'https://internal.invalid');
		if (parsed.pathname !== currentPathname) {
			return '';
		}
		return `${parsed.pathname}${parsed.search}${parsed.hash}`;
	} catch {
		return '';
	}
}

/**
 * Resolve an optional membership contact draft registered for `currentPathname`
 * so header magic-link login can seal contact details into the encrypted server
 * handoff without using origin-wide browser storage.
 *
 * @param {string} currentPathname
 * @param {{ email?: string }} [context]
 * @returns {{ full_name: string; email: string; phone: string } | null}
 */
export function resolveRegisteredLoginMembershipContact(currentPathname, context = {}) {
	if (
		!registeredLoginReturnPathEntry ||
		typeof currentPathname !== 'string' ||
		registeredLoginReturnPathEntry.pathname !== currentPathname ||
		typeof registeredLoginReturnPathEntry.buildMembershipContact !== 'function'
	) {
		return null;
	}
	try {
		const raw = registeredLoginReturnPathEntry.buildMembershipContact(context);
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
			return null;
		}
		const full_name = sanitizeLoginContactField(raw.fullName ?? raw.full_name ?? '', 120);
		const typedEmail = sanitizeLoginContactField(raw.email ?? '', 254).toLowerCase();
		const loginEmail = sanitizeLoginContactField(context?.email ?? '', 254).toLowerCase();
		const phone = sanitizeLoginContactField(raw.phone ?? '', 40);
		if (typedEmail && loginEmail && typedEmail !== loginEmail) {
			return null;
		}
		const email = typedEmail || loginEmail;
		if (!full_name && !typedEmail && !phone) {
			return null;
		}
		return { full_name, email, phone };
	} catch {
		return null;
	}
}
