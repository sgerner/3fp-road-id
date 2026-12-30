<script>
	import { onMount, untrack } from 'svelte';
	import { page } from '$app/state';
	import { beforeNavigate, goto, replaceState } from '$app/navigation';
	import { createUnsavedNavigationGuard } from '#lib/client/navigation';
	import IconLoader from '@lucide/svelte/icons/loader-circle';
	import IconSave from '@lucide/svelte/icons/save';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconTrash from '@lucide/svelte/icons/trash';
	import IconUsers from '@lucide/svelte/icons/users';
	import IconCreditCard from '@lucide/svelte/icons/credit-card';
	import IconSettings from '@lucide/svelte/icons/settings';
	import IconChevronDown from '@lucide/svelte/icons/chevron-down';
	import IconLink from '@lucide/svelte/icons/link';
	import IconCheck from '@lucide/svelte/icons/check';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconMail from '@lucide/svelte/icons/mail';
	import IconPhone from '@lucide/svelte/icons/phone';
	import IconFileText from '@lucide/svelte/icons/file-text';
	import IconArrowUp from '@lucide/svelte/icons/arrow-up';
	import IconArrowDown from '@lucide/svelte/icons/arrow-down';
	import { slide } from 'svelte/transition';
	import GroupStripePaymentCard from '#lib/components/groups/GroupStripePaymentCard.svelte';
	import ManageActionRow from '#lib/components/groups/ManageActionRow.svelte';
	import ManageCardHeader from '#lib/components/groups/ManageCardHeader.svelte';
	import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';
	import UnsavedNavigationDialog from '#lib/components/ui/UnsavedNavigationDialog.svelte';
	import PageTitle from '#lib/components/ui/PageTitle.svelte';
	import RovingTab from '#lib/components/ui/RovingTab.svelte';
	import RovingTabList from '#lib/components/ui/RovingTabList.svelte';
	import TabPanelShell from '#lib/components/ui/TabPanelShell.svelte';
	import {
		normalizeMembershipManageViewParam,
		resolveInitialMembershipManageView
	} from '#lib/groups/membershipHandoff';
	import {
		DEFAULT_MEMBERSHIP_TIER_TEMPLATES,
		buildMembershipTierTemplateKey
	} from '#lib/groups/membershipTemplates';

	/** @type {Record<string, any>} */
	let { data } = $props();

	/** @type {any} */
	const slug = $derived(data?.slug || data?.program_data?.group?.slug || '');
	const groupInfo = $derived(data?.program_data?.group || null);
	const MAX_TIER_PRICE_CENTS = 2_147_483_647;
	const MEMBERSHIP_VIEWS = ['members', 'program'];
	const TIER_PRICE_ERROR =
		'Enter a non-negative amount with up to two decimals (maximum $21,474,836.47).';
	/** @type {any} */
	const DEFAULT_PROGRAM = {
		enabled: false,
		access_mode: 'public',
		cta_label: 'Follow',
		contribution_mode: 'donation',
		default_tier_id: null,
		policy_markdown: `By joining, you agree to this membership policy.\n\nCancellation:\n- You can cancel anytime.\n- Cancellation takes effect at the end of your current billing cycle.\n\nRefunds:\n- Payments are non-refundable unless required by law.\n\nQuestions:\n- Contact group organizers through the group page.`,
		policy_version: 1
	};

	/**
	 * @param {any} rawTier
	 * @param {number} [index]
	 */
	function normalizeLocalTier(rawTier, index = 0) {
		const cloned = $state.snapshot(rawTier || {});
		const allowCustom = cloned.allow_custom_amount === true;
		return {
			...cloned,
			id: cloned.id || `draft-tier-${index + 1}`,
			name: cloned.name ?? '',
			description: cloned.description ?? '',
			monthly_amount_cents:
				cloned.monthly_amount_cents === undefined ? null : cloned.monthly_amount_cents,
			annual_amount_cents:
				cloned.annual_amount_cents === undefined ? null : cloned.annual_amount_cents,
			allow_custom_amount: allowCustom,
			min_amount_cents:
				cloned.min_amount_cents === undefined || cloned.min_amount_cents === null
					? allowCustom
						? 0
						: null
					: Number(cloned.min_amount_cents),
			is_active: cloned.is_active !== false,
			is_default: cloned.is_default === true,
			sort_order: Number.isFinite(Number(cloned.sort_order)) ? Number(cloned.sort_order) : index
		};
	}

	/**
	 * @param {any} rawField
	 * @param {number} [index]
	 */
	function normalizeLocalFormField(rawField, index = 0) {
		const cloned = $state.snapshot(rawField || {});
		const options = Array.isArray(cloned.options_json)
			? cloned.options_json.map((/** @type {any} */ s) => String(s ?? '').trim()).filter(Boolean)
			: typeof cloned.options_text === 'string'
				? cloned.options_text
						.split(/\r?\n/)
						.map((/** @type {string} */ s) => s.trim())
						.filter(Boolean)
				: [];
		return {
			...cloned,
			id: cloned.id || `draft-field-${index + 1}`,
			field_type: cloned.field_type || 'text',
			label: cloned.label ?? '',
			help_text: cloned.help_text ?? '',
			required: cloned.required === true,
			active: cloned.active !== false,
			sort_order: Number.isFinite(Number(cloned.sort_order))
				? Number(cloned.sort_order)
				: index * 10,
			options_json: options,
			options_text: options.join('\n')
		};
	}

	/**
	 * @param {any} rawProgram
	 * @param {any} rawTiers
	 */
	function syncInitialProgramAndTiers(rawProgram, rawTiers) {
		/** @type {any} */
		const nextProgram = $state.snapshot(rawProgram || DEFAULT_PROGRAM);
		/** @type {any[]} */
		const nextTiers = Array.isArray(rawTiers)
			? rawTiers.map((tier, idx) => normalizeLocalTier(tier, idx))
			: [];
		const activeDefaultId =
			(nextProgram.default_tier_id &&
				nextTiers.find((t) => t.id === nextProgram.default_tier_id && t.is_active !== false)?.id) ||
			nextTiers.find((t) => t.is_default === true && t.is_active !== false)?.id ||
			null;
		nextProgram.default_tier_id = activeDefaultId;
		for (const tier of nextTiers) {
			tier.is_default = Boolean(activeDefaultId && tier.id === activeDefaultId);
		}
		return { nextProgram, nextTiers };
	}

	/**
	 * @param {any} value
	 */
	function dollarToCents(value) {
		const raw = String(value ?? '').trim();
		if (!raw) return null;
		if (!/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(raw)) return undefined;
		const num = Number(raw);
		const cents = Math.round(num * 100);
		return Number.isSafeInteger(cents) && cents <= MAX_TIER_PRICE_CENTS ? cents : undefined;
	}

	/**
	 * @param {{
	 *   programState: any;
	 *   tiersState: any[];
	 *   deletedTiers: string[];
	 *   fieldsState: any[];
	 *   deletedFields: string[];
	 *   priceDrafts?: Record<string, any>;
	 * }} input
	 */
	function serializeProgramSetupSnapshot({
		programState,
		tiersState,
		deletedTiers,
		fieldsState,
		deletedFields,
		priceDrafts = {}
	}) {
		/**
		 * @param {any} tierId
		 * @param {string} field
		 * @param {any} fallback
		 */
		const resolveDraftPrice = (tierId, field, fallback) => {
			const key = `${tierId ?? 'new'}:${field}`;
			if (!Object.hasOwn(priceDrafts, key)) return fallback ?? null;
			const parsed = dollarToCents(priceDrafts[key]);
			if (parsed === undefined) return `__invalid__:${priceDrafts[key]}`;
			if (field === 'min_amount_cents') return parsed ?? 0;
			return parsed;
		};

		return JSON.stringify({
			program: {
				enabled: programState?.enabled !== false,
				access_mode: programState?.access_mode || 'public',
				cta_label: String(programState?.cta_label ?? '').trim(),
				contribution_mode: programState?.contribution_mode || 'donation',
				default_tier_id: programState?.default_tier_id || null,
				policy_markdown: String(programState?.policy_markdown ?? '')
			},
			tiers: (tiersState || []).map((tier, idx) => ({
				id: tier.id,
				name: String(tier.name ?? ''),
				description: String(tier.description ?? ''),
				monthly_amount_cents: resolveDraftPrice(
					tier.id,
					'monthly_amount_cents',
					tier.monthly_amount_cents
				),
				annual_amount_cents: resolveDraftPrice(
					tier.id,
					'annual_amount_cents',
					tier.annual_amount_cents
				),
				allow_custom_amount: tier.allow_custom_amount === true,
				min_amount_cents:
					tier.allow_custom_amount === true
						? (resolveDraftPrice(tier.id, 'min_amount_cents', tier.min_amount_cents ?? 0) ?? 0)
						: null,
				is_active: tier.is_active !== false,
				is_default: Boolean(
					programState?.default_tier_id && programState.default_tier_id === tier.id
				),
				sort_order: Number.isFinite(Number(tier.sort_order)) ? Number(tier.sort_order) : idx
			})),
			deleted_tier_ids: [...(deletedTiers || [])].sort(),
			form_fields: (fieldsState || []).map((field, idx) => {
				const needsOptions = field.field_type === 'select' || field.field_type === 'multiselect';
				const options = needsOptions
					? String(field.options_text ?? '')
							.split(/\r?\n/)
							.map((/** @type {string} */ s) => s.trim())
							.filter(Boolean)
					: [];
				return {
					id: field.id,
					field_type: field.field_type || 'text',
					label: String(field.label ?? ''),
					help_text: String(field.help_text ?? ''),
					required: field.required === true,
					active: field.active !== false,
					sort_order: Number.isFinite(Number(field.sort_order))
						? Number(field.sort_order)
						: idx * 10,
					options_json: options
				};
			}),
			deleted_field_ids: [...(deletedFields || [])].sort()
		});
	}

	const initialSynced = untrack(() =>
		syncInitialProgramAndTiers(data?.program_data?.program, data?.program_data?.tiers)
	);
	const initialFormFields = untrack(() =>
		Array.isArray(data?.program_data?.form_fields)
			? data.program_data.form_fields.map((/** @type {any} */ field, /** @type {number} */ idx) =>
					normalizeLocalFormField(field, idx)
				)
			: []
	);

	const isGroupOwner = $derived(Boolean(data?.is_owner || data?.program_data?.is_owner));
	/** @type {boolean | null} */
	let ownerPaymentEmailsOverride = $state(null);
	let savingOwnerPaymentEmails = $state(false);
	let confirmDialogOpen = $state(false);
	/**
	 * @type {{
	 *   title: string;
	 *   description: string;
	 *   details: Array<{ label: string; value: string }>;
	 *   warning: string;
	 *   confirmLabel: string;
	 *   busyLabel: string;
	 *   cancelLabel: string;
	 *   tone: 'danger' | 'warning' | 'primary';
	 *   returnFocusEl: HTMLElement | null;
	 *   onConfirm: () => void | Promise<void>;
	 * }}
	 */
	let confirmDialogConfig = $state({
		title: '',
		description: '',
		details: [],
		warning: '',
		confirmLabel: 'Confirm',
		busyLabel: '',
		cancelLabel: 'Cancel',
		tone: 'danger',
		returnFocusEl: null,
		onConfirm: () => {}
	});

	/**
	 * @param {Event | null | undefined} [event]
	 * @returns {HTMLElement | null}
	 */
	function resolveTriggerElement(event) {
		if (event?.currentTarget instanceof HTMLElement) {
			return event.currentTarget;
		}
		if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
			return document.activeElement;
		}
		return null;
	}

	/**
	 * @param {string} elementId
	 */
	function setConfirmReturnFocus(elementId) {
		if (typeof document === 'undefined') return;
		const target = document.getElementById(elementId);
		if (target instanceof HTMLElement) {
			confirmDialogConfig = {
				...confirmDialogConfig,
				returnFocusEl: target
			};
		}
	}

	/**
	 * @param {{
	 *   title: string;
	 *   description?: string;
	 *   details?: Array<{ label: string; value: string }>;
	 *   warning?: string;
	 *   confirmLabel?: string;
	 *   busyLabel?: string;
	 *   cancelLabel?: string;
	 *   tone?: 'danger' | 'warning' | 'primary';
	 *   returnFocusEl?: HTMLElement | null;
	 *   onConfirm: () => void | Promise<void>;
	 * }} config
	 */
	function openConfirmDialog(config) {
		confirmDialogConfig = {
			title: config.title,
			description: config.description || '',
			details: Array.isArray(config.details) ? config.details : [],
			warning: config.warning || '',
			confirmLabel: config.confirmLabel || 'Confirm',
			busyLabel: config.busyLabel || '',
			cancelLabel: config.cancelLabel || 'Cancel',
			tone: config.tone || 'danger',
			returnFocusEl: config.returnFocusEl ?? null,
			onConfirm: config.onConfirm
		};
		confirmDialogOpen = true;
	}
	let ownerPaymentEmailsNotice = $state('');
	let ownerPaymentEmailsError = $state('');
	const ownerPaymentEmailsEnabled = $derived(
		ownerPaymentEmailsOverride !== null
			? ownerPaymentEmailsOverride
			: data?.owner_payment_emails_enabled !== false &&
					data?.program_data?.owner_payment_emails_enabled !== false
	);

	/**
	 * @param {boolean} nextEnabled
	 */
	async function toggleOwnerPaymentEmails(nextEnabled) {
		if (savingOwnerPaymentEmails || !slug) return;
		const previous = ownerPaymentEmailsEnabled;
		ownerPaymentEmailsOverride = nextEnabled;
		savingOwnerPaymentEmails = true;
		ownerPaymentEmailsNotice = '';
		ownerPaymentEmailsError = '';
		try {
			const updated = await api(`/api/groups/${slug}/membership/program`, {
				method: 'PATCH',
				body: JSON.stringify({ owner_payment_emails_enabled: nextEnabled })
			});
			const resolved =
				typeof updated?.paymentEmailsEnabled === 'boolean'
					? updated.paymentEmailsEnabled
					: nextEnabled;
			ownerPaymentEmailsOverride = resolved;
			ownerPaymentEmailsNotice = resolved
				? 'Owner membership payment alert emails enabled.'
				: 'Owner membership payment alert emails muted.';
		} catch (/** @type {any} */ err) {
			ownerPaymentEmailsOverride = previous;
			ownerPaymentEmailsError = err?.message || 'Unable to update owner payment email preferences.';
		} finally {
			savingOwnerPaymentEmails = false;
		}
	}

	// Notification states
	/** @type {any} */
	let busy = $state(false);
	let savingProgram = $state(false);
	/** @type {any} */
	let notice = $state('');
	/** @type {any} */
	let error = $state('');

	// Data & Draft Staging State
	/** @type {any} */
	let program = $state(initialSynced.nextProgram);
	/** @type {any[]} */
	let tiers = $state(initialSynced.nextTiers);
	/** @type {string[]} */
	let deletedTierIds = $state([]);
	/** @type {any[]} */
	let formFields = $state(initialFormFields);
	/** @type {string[]} */
	let deletedFieldIds = $state([]);
	let draftEntitySeq = $state(0);
	/** @type {any} */
	let stripeConnectionState = $state(
		untrack(() =>
			data?.program_data?.stripe_connection
				? $state.snapshot(data.program_data.stripe_connection)
				: null
		)
	);
	/** @type {Record<string, any>} */
	let tierPriceDrafts = $state({});
	let savedSetupSnapshot = $state(
		untrack(() =>
			serializeProgramSetupSnapshot({
				programState: initialSynced.nextProgram,
				tiersState: initialSynced.nextTiers,
				deletedTiers: [],
				fieldsState: initialFormFields,
				deletedFields: [],
				priceDrafts: {}
			})
		)
	);

	/** @type {any[]} */
	let applications = $state(
		untrack(() => (Array.isArray(data?.applications) ? $state.snapshot(data.applications) : []))
	);
	/** @type {Record<string, string>} */
	let applicationReviewNotes = $state({});
	/** @type {Record<string, boolean>} */
	let expandedApplicationIds = $state({});

	/** @type {any[]} */
	let members = $state(
		untrack(() => (Array.isArray(data?.members) ? $state.snapshot(data.members) : []))
	);

	// Split Management View ('members' | 'program')
	let activeView = $state(
		untrack(() =>
			resolveInitialMembershipManageView({
				requestedView: data?.initial_view,
				tiers: initialSynced.nextTiers
			})
		)
	);

	$effect(() => {
		const urlView = normalizeMembershipManageViewParam(
			page.url.searchParams.get('view') || page.url.searchParams.get('tab')
		);
		if (urlView && urlView !== untrack(() => activeView)) {
			activeView = urlView;
		}
	});

	/**
	 * @param {'members' | 'program' | string} view
	 */
	function setActiveView(view) {
		const next = view === 'program' ? 'program' : 'members';
		activeView = next;
		if (typeof window !== 'undefined') {
			const nextUrl = new URL(window.location.href);
			nextUrl.searchParams.set('view', next);
			nextUrl.searchParams.delete('tab');
			try {
				replaceState(`${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`, page.state);
			} catch {
				window.history.replaceState({}, '', `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`);
			}
		}
	}

	// Filters
	const STATUS_OPTIONS = ['active', 'past_due', 'cancelled'];
	/** @type {any} */
	let memberFilterStatus = $state('all');
	/** @type {any} */
	let memberFilterQuery = $state('');
	/** @type {any} */
	let expandedMemberId = $state(null);

	// Manual membership
	/** @type {any} */
	let manualMembership = $state({
		user_email: '',
		full_name: '',
		tier_id: '',
		status: 'active'
	});
	/** @type {any} */
	let manualLookupState = $state({ checking: false, found: null, full_name: '' });
	/** @type {any} */
	let manualLookupTimer = null;

	// New tier form (local staging)
	/** @type {any} */
	let newTier = $state({
		name: '',
		description: '',
		monthly_amount_cents: null,
		annual_amount_cents: null,
		allow_custom_amount: false,
		min_amount_cents: 0,
		is_default: false,
		is_active: true
	});

	// New custom question form (local staging)
	/** @type {any} */
	let newField = $state({
		field_type: 'text',
		label: '',
		help_text: '',
		required: false,
		active: true,
		sort_order: initialFormFields.length * 10,
		options_text: ''
	});

	// Computed
	/** @type {any} */
	const publicMembershipUrl = $derived(`/groups/${slug}/membership`);
	const activeTiers = $derived(tiers.filter((tier) => tier.is_active !== false));
	const hasPendingNewTierDraft = $derived.by(() => {
		if (String(newTier?.name ?? '').trim() !== '') return true;
		if (String(newTier?.description ?? '').trim() !== '') return true;
		if (newTier?.allow_custom_amount === true) return true;
		if (newTier?.is_default === true) return true;
		const monthlyDraft = Object.hasOwn(tierPriceDrafts, 'new:monthly_amount_cents')
			? String(tierPriceDrafts['new:monthly_amount_cents'] ?? '').trim()
			: '';
		const annualDraft = Object.hasOwn(tierPriceDrafts, 'new:annual_amount_cents')
			? String(tierPriceDrafts['new:annual_amount_cents'] ?? '').trim()
			: '';
		if (monthlyDraft !== '' || newTier?.monthly_amount_cents !== null) return true;
		if (annualDraft !== '' || newTier?.annual_amount_cents !== null) return true;
		return false;
	});
	const hasPendingNewFieldDraft = $derived.by(() => {
		if (String(newField?.label ?? '').trim() !== '') return true;
		if (String(newField?.help_text ?? '').trim() !== '') return true;
		if (String(newField?.options_text ?? '').trim() !== '') return true;
		if (newField?.required === true) return true;
		if (newField?.active === false) return true;
		if (String(newField?.field_type || 'text') !== 'text') return true;
		return false;
	});
	const isProgramDirty = $derived(
		hasPendingNewTierDraft ||
			hasPendingNewFieldDraft ||
			serializeProgramSetupSnapshot({
				programState: program,
				tiersState: tiers,
				deletedTiers: deletedTierIds,
				fieldsState: formFields,
				deletedFields: deletedFieldIds,
				priceDrafts: tierPriceDrafts
			}) !== savedSetupSnapshot
	);

	let leaveConfirmOpen = $state(false);
	const unsavedNavigationGuard = createUnsavedNavigationGuard({
		isDirty: () => isProgramDirty && !savingProgram && !busy,
		navigate: (target) => goto(target),
		onOpenChange: (open) => {
			leaveConfirmOpen = open;
		}
	});

	beforeNavigate((navigation) => {
		unsavedNavigationGuard.handleBeforeNavigate(navigation);
	});

	onMount(() => {
		/** @param {BeforeUnloadEvent} event */
		const warn = (event) => {
			if (!isProgramDirty || savingProgram || busy) return;
			event.preventDefault();
			event.returnValue = '';
		};
		window.addEventListener('beforeunload', warn);
		return () => window.removeEventListener('beforeunload', warn);
	});
	/** @type {any} */
	const pendingApplications = $derived(
		applications.filter((a) => ['submitted', 'under_review', 'payment_pending'].includes(a.status))
	);
	/** @type {any} */
	const filteredMembers = $derived(
		members.filter((m) => {
			if (memberFilterStatus !== 'all' && m.status !== memberFilterStatus) return false;
			if (!memberFilterQuery) return true;
			const query = memberFilterQuery.toLowerCase();
			return (
				(m.profile?.full_name || '').toLowerCase().includes(query) ||
				(m.profile?.email || '').toLowerCase().includes(query) ||
				(m.profile?.phone || '').toLowerCase().includes(query) ||
				(m.tier?.name || '').toLowerCase().includes(query)
			);
		})
	);
	/** @type {any} */
	const activeCount = $derived(members.filter((m) => m.status === 'active').length);
	/** @type {any} */
	const pastDueCount = $derived(members.filter((m) => m.status === 'past_due').length);
	const liveActivePaidTierCount = $derived(
		activeTiers.filter(
			(t) =>
				(t.monthly_amount_cents || 0) > 0 ||
				(t.annual_amount_cents || 0) > 0 ||
				(t.amount_cents || 0) > 0 ||
				(t.allow_custom_amount === true && program.contribution_mode === 'paid')
		).length
	);
	const liveActiveSubscriptionCount = $derived(
		members.filter(
			(/** @type {any} */ m) =>
				['active', 'past_due', 'paused'].includes(m.status) &&
				Boolean(m.billing?.stripe_subscription_id)
		).length
	);
	const hasPaidTiers = $derived(liveActivePaidTierCount > 0);
	const stripeReady = $derived(
		Boolean(stripeConnectionState?.connected && stripeConnectionState?.charges_enabled)
	);
	const effectiveBillingGuard = $derived({
		active_tier_count: activeTiers.length,
		active_paid_tier_count: Math.max(
			Number(stripeConnectionState?.active_paid_tier_count || 0),
			liveActivePaidTierCount
		),
		active_subscription_count: Math.max(
			Number(stripeConnectionState?.active_subscription_count || 0),
			liveActiveSubscriptionCount
		),
		past_due_count: Math.max(Number(stripeConnectionState?.past_due_count || 0), pastDueCount),
		manage_url: `/groups/${encodeURIComponent(slug)}/manage/membership?view=program`
	});

	const hasValidManualEmail = $derived(
		/^\S+@\S+\.\S+$/.test((manualMembership.user_email || '').trim())
	);
	const hasValidManualTier = $derived(
		Boolean(
			manualMembership.tier_id &&
			!String(manualMembership.tier_id).startsWith('draft-') &&
			activeTiers.some((tier) => tier.id === manualMembership.tier_id)
		)
	);
	const persistedActiveTiers = $derived(
		activeTiers.filter((tier) => !String(tier.id).startsWith('draft-'))
	);
	const canSubmitManualMember = $derived(!busy && hasValidManualEmail && hasValidManualTier);

	// Helpers
	/**
	 * @param {any} [nextNotice]
	 * @param {any} [nextError]
	 */
	function setMessage(nextNotice = '', nextError = '') {
		notice = nextNotice;
		error = nextError;
		if (nextNotice) setTimeout(() => (notice = ''), 4500);
	}

	/**
	 * @param {string | null | undefined} nextTierId
	 */
	function selectDefaultTier(nextTierId) {
		const normalized = nextTierId || null;
		program = {
			...program,
			default_tier_id: normalized
		};
		tiers = tiers.map((tier) => ({
			...tier,
			is_default: Boolean(normalized && tier.id === normalized)
		}));
	}

	/**
	 * @param {any} bundle
	 */
	function applyProgramBundle(bundle) {
		if (!bundle) return;
		const { nextProgram, nextTiers } = syncInitialProgramAndTiers(
			bundle.program || bundle,
			bundle.tiers ?? tiers
		);
		const nextFields = Array.isArray(bundle.form_fields)
			? bundle.form_fields.map((/** @type {any} */ field, /** @type {number} */ idx) =>
					normalizeLocalFormField(field, idx)
				)
			: formFields;

		program = nextProgram;
		tiers = nextTiers;
		formFields = nextFields;
		deletedTierIds = [];
		deletedFieldIds = [];
		tierPriceDrafts = {};
		newField.sort_order = nextFields.length * 10;
		if (bundle.stripe_connection) {
			stripeConnectionState = bundle.stripe_connection;
		}
		savedSetupSnapshot = serializeProgramSetupSnapshot({
			programState: nextProgram,
			tiersState: nextTiers,
			deletedTiers: [],
			fieldsState: nextFields,
			deletedFields: [],
			priceDrafts: {}
		});
	}

	/**
	 * @param {any} cents
	 */
	function centsToDollar(cents) {
		if (cents === null || cents === undefined || cents === '') return '';
		return (Number(cents) / 100).toFixed(2);
	}

	/**
	 * @param {any} id
	 * @param {any} field
	 * @param {any} cents
	 */
	function getTierPriceDraft(id, field, cents) {
		const key = `${id ?? 'new'}:${field}`;
		return Object.hasOwn(tierPriceDrafts, key) ? tierPriceDrafts[key] : centsToDollar(cents);
	}

	/**
	 * @param {any} id
	 * @param {any} field
	 * @param {any} value
	 */
	function setTierPriceDraft(id, field, value) {
		tierPriceDrafts = {
			...tierPriceDrafts,
			[`${id ?? 'new'}:${field}`]: value
		};
	}

	/**
	 * @param {any} id
	 */
	function clearTierPriceDraftsForId(id) {
		const prefix = `${id ?? 'new'}:`;
		const next = { ...tierPriceDrafts };
		for (const key of Object.keys(next)) {
			if (key.startsWith(prefix)) {
				delete next[key];
			}
		}
		tierPriceDrafts = next;
	}

	/**
	 * @param {any} id
	 * @param {any} field
	 */
	function isTierPriceInvalid(id, field) {
		const key = `${id ?? 'new'}:${field}`;
		return Object.hasOwn(tierPriceDrafts, key) && dollarToCents(tierPriceDrafts[key]) === undefined;
	}

	/**
	 * @param {any} id
	 * @param {any} tier
	 * @param {any} field
	 */
	function commitTierPriceDraft(id, tier, field) {
		const key = `${id ?? 'new'}:${field}`;
		if (!Object.hasOwn(tierPriceDrafts, key)) return true;

		const cents = dollarToCents(tierPriceDrafts[key]);
		if (cents === undefined) return false;
		tier[field] = field === 'min_amount_cents' ? (cents ?? 0) : cents;
		const next = { ...tierPriceDrafts };
		delete next[key];
		tierPriceDrafts = next;
		return true;
	}

	/**
	 * @param {any} id
	 * @param {any} tier
	 */
	function commitTierPriceDrafts(id, tier) {
		const monthlyValid = commitTierPriceDraft(id, tier, 'monthly_amount_cents');
		const annualValid = commitTierPriceDraft(id, tier, 'annual_amount_cents');
		const minValid =
			tier.allow_custom_amount === true ? commitTierPriceDraft(id, tier, 'min_amount_cents') : true;
		return monthlyValid && annualValid && minValid;
	}

	/**
	 * @param {any} path
	 * @param {any} [options]
	 */
	async function api(path, options = {}) {
		const response = await fetch(path, {
			headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
			...options
		});
		const payload = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(payload?.error || 'Request failed');
		return payload?.data;
	}

	async function copyJoinLink() {
		try {
			await navigator.clipboard.writeText(window.location.origin + publicMembershipUrl);
			setMessage('Join link copied to clipboard');
		} catch {
			setMessage('', 'Unable to copy link');
		}
	}

	async function refreshMembers() {
		const params = new URLSearchParams();
		if (memberFilterStatus !== 'all') params.set('status', memberFilterStatus);
		if (memberFilterQuery.trim()) params.set('query', memberFilterQuery.trim());
		members = await api(`/api/groups/${slug}/membership/members?${params.toString()}`);
	}

	/**
	 * @param {any} member
	 * @param {any} newStatus
	 * @returns {Promise<boolean>}
	 */
	async function updateMemberStatus(member, newStatus) {
		try {
			busy = true;
			await api(`/api/groups/${slug}/membership/members/${member.id}/status`, {
				method: 'POST',
				body: JSON.stringify({ status: newStatus })
			});
			setMessage('Member status updated');
			await refreshMembers();
			expandedMemberId = null;
			return true;
		} catch (/** @type {any} */ e) {
			setMessage('', e?.message || 'Unable to update member');
			return false;
		} finally {
			busy = false;
		}
	}

	/**
	 * @param {any} member
	 * @param {string} status
	 * @param {Event | null} [event]
	 */
	function requestMemberStatusChange(member, status, event = null) {
		if (status !== 'cancelled') {
			void updateMemberStatus(member, status);
			return;
		}

		const memberName =
			String(member?.profile?.full_name || member?.profile?.email || '').trim() || 'Member';
		const tierName = String(member?.tier?.name || '').trim() || 'No tier';

		openConfirmDialog({
			title: 'Cancel membership?',
			description:
				'Mark this member as cancelled? Their membership status will be updated immediately.',
			details: [
				{ label: 'Member', value: memberName },
				{ label: 'Tier', value: tierName }
			],
			warning: 'This changes the member status to cancelled immediately.',
			confirmLabel: 'Cancel membership',
			busyLabel: 'Cancelling...',
			cancelLabel: 'Keep membership',
			tone: 'danger',
			returnFocusEl: resolveTriggerElement(event),
			onConfirm: async () => {
				const updated = await updateMemberStatus(member, 'cancelled');
				if (updated) {
					setConfirmReturnFocus('member-roster-heading');
				}
			}
		});
	}

	/**
	 * @param {any} app
	 */
	function isPendingApplication(app) {
		return ['submitted', 'under_review', 'payment_pending'].includes(app?.status);
	}

	/**
	 * @param {any} app
	 */
	function isApplicationExpanded(app) {
		if (!app?.id) return false;
		if (Object.hasOwn(expandedApplicationIds, app.id)) {
			return Boolean(expandedApplicationIds[app.id]);
		}
		return isPendingApplication(app);
	}

	/**
	 * @param {any} app
	 */
	function toggleApplicationExpanded(app) {
		if (!app?.id) return;
		expandedApplicationIds = {
			...expandedApplicationIds,
			[app.id]: !isApplicationExpanded(app)
		};
	}

	/**
	 * @param {any} app
	 */
	function getApplicationReviewNotes(app) {
		if (!app?.id) return '';
		if (Object.hasOwn(applicationReviewNotes, app.id)) {
			return applicationReviewNotes[app.id];
		}
		return String(app?.review_notes ?? '');
	}

	/**
	 * @param {string} appId
	 * @param {string} value
	 */
	function setApplicationReviewNotes(appId, value) {
		applicationReviewNotes = {
			...applicationReviewNotes,
			[appId]: value
		};
	}

	/**
	 * @param {any} answer
	 */
	function resolveApplicationAnswerLabel(answer) {
		const matchedField = formFields.find((field) => field.id === answer?.field_id);
		if (matchedField?.label) return matchedField.label;
		if (answer?.field_label) return answer.field_label;
		return 'Application question';
	}

	/**
	 * @param {any} valueJson
	 */
	function formatApplicationAnswerValue(valueJson) {
		if (valueJson === null || valueJson === undefined || valueJson === '') return '—';
		if (typeof valueJson === 'boolean') return valueJson ? 'Yes' : 'No';
		if (Array.isArray(valueJson)) {
			const cleaned = valueJson.map((entry) => String(entry ?? '').trim()).filter(Boolean);
			return cleaned.length > 0 ? cleaned.join(', ') : '—';
		}
		if (typeof valueJson === 'object') {
			return JSON.stringify(valueJson);
		}
		return String(valueJson);
	}

	/**
	 * @param {any} app
	 */
	async function approveApplication(app) {
		const reviewNotes = getApplicationReviewNotes(app).trim() || null;
		try {
			busy = true;
			await api(`/api/groups/${slug}/membership/applications/${app.id}/approve`, {
				method: 'POST',
				body: JSON.stringify({ review_notes: reviewNotes })
			});
			setMessage('Application approved');
			applications = await api(`/api/groups/${slug}/membership/applications`);
			await refreshMembers();
		} catch (/** @type {any} */ e) {
			setMessage('', e?.message || 'Unable to approve application');
		} finally {
			busy = false;
		}
	}

	/**
	 * @param {any} app
	 * @returns {Promise<boolean>}
	 */
	async function rejectApplication(app) {
		const reviewNotes = getApplicationReviewNotes(app).trim() || null;
		try {
			busy = true;
			await api(`/api/groups/${slug}/membership/applications/${app.id}/reject`, {
				method: 'POST',
				body: JSON.stringify({ review_notes: reviewNotes })
			});
			setMessage('Application rejected');
			applications = await api(`/api/groups/${slug}/membership/applications`);
			return true;
		} catch (/** @type {any} */ e) {
			setMessage('', e?.message || 'Unable to reject application');
			return false;
		} finally {
			busy = false;
		}
	}

	/**
	 * @param {any} app
	 * @param {Event | null} [event]
	 */
	function requestRejectApplication(app, event = null) {
		const applicantName =
			String(app?.applicant_profile?.full_name || app?.applicant_profile?.email || '').trim() ||
			'Applicant';
		const tierName = String(app?.selected_tier?.name || '').trim() || 'No tier';

		openConfirmDialog({
			title: 'Reject membership application?',
			description: 'Reject this pending application? This decision is recorded immediately.',
			details: [
				{ label: 'Applicant', value: applicantName },
				{ label: 'Tier', value: tierName }
			],
			warning: 'The applicant will receive a rejection email immediately.',
			confirmLabel: 'Reject application',
			busyLabel: 'Rejecting...',
			cancelLabel: 'Cancel',
			tone: 'danger',
			returnFocusEl: resolveTriggerElement(event),
			onConfirm: async () => {
				const rejected = await rejectApplication(app);
				if (rejected) {
					setConfirmReturnFocus('membership-applications-heading');
				}
			}
		});
	}

	async function addManualMembership() {
		if (!hasValidManualEmail) {
			setMessage('', 'Enter a valid email address.');
			return;
		}
		if (!hasValidManualTier) {
			setMessage('', 'Select a saved membership tier before adding a member.');
			return;
		}
		try {
			busy = true;
			await api(`/api/groups/${slug}/membership/members/manual`, {
				method: 'POST',
				body: JSON.stringify(manualMembership)
			});
			setMessage('Member added successfully');
			manualMembership = {
				user_email: '',
				full_name: '',
				tier_id: persistedActiveTiers.length === 1 ? persistedActiveTiers[0].id : '',
				status: 'active'
			};
			manualLookupState = { checking: false, found: null, full_name: '' };
			await refreshMembers();
		} catch (/** @type {any} */ e) {
			setMessage('', e?.message || 'Unable to add member');
		} finally {
			busy = false;
		}
	}

	function queueEmailLookup() {
		if (manualLookupTimer) clearTimeout(manualLookupTimer);
		const email = manualMembership.user_email.trim().toLowerCase();
		if (!email || !email.includes('@')) {
			manualLookupState = { checking: false, found: null, full_name: '' };
			return;
		}
		manualLookupTimer = setTimeout(async () => {
			manualLookupState = { ...manualLookupState, checking: true };
			try {
				const result = await api(
					`/api/groups/${slug}/membership/members/lookup?email=${encodeURIComponent(email)}`
				);
				manualLookupState = {
					checking: false,
					found: result?.found === true,
					full_name: result?.full_name || ''
				};
				if (result?.full_name) {
					manualMembership.full_name = result.full_name;
				}
			} catch {
				manualLookupState = { checking: false, found: false, full_name: '' };
			}
		}, 350);
	}

	async function saveProgramAndTiers() {
		if (hasPendingNewTierDraft) {
			if (!(newTier.name || '').trim()) {
				setMessage('', 'Enter a tier name in Stage New Tier or clear its fields before saving.');
				return;
			}
			if (!commitTierPriceDrafts('new', newTier)) {
				setMessage('', TIER_PRICE_ERROR);
				return;
			}
			createTier();
		}

		if (hasPendingNewFieldDraft) {
			const trimmedNewLabel = String(newField.label || '').trim();
			if (!trimmedNewLabel) {
				setMessage(
					'',
					'Enter a question label in Stage Custom Question or clear its fields before saving.'
				);
				return;
			}
			const newNeedsOptions =
				newField.field_type === 'select' || newField.field_type === 'multiselect';
			if (newNeedsOptions) {
				const parsedNewOptions = String(newField.options_text ?? '')
					.split(/\r?\n/)
					.map((/** @type {string} */ s) => s.trim())
					.filter(Boolean);
				if (!parsedNewOptions.length) {
					setMessage(
						'',
						`Enter at least one option for "${trimmedNewLabel || 'select question'}" before saving.`
					);
					return;
				}
			}
			createField();
		}

		for (const tier of tiers) {
			if (!commitTierPriceDrafts(tier.id, tier)) {
				setMessage('', TIER_PRICE_ERROR);
				return;
			}
			if (!(tier.name || '').trim()) {
				setMessage('', 'Every tier must have a name before saving.');
				return;
			}
		}

		for (const field of formFields) {
			if (!String(field.label || '').trim()) {
				setMessage('', 'Every custom question must have a label before saving.');
				return;
			}
			if (field.field_type === 'select' || field.field_type === 'multiselect') {
				const parsedOptions = String(field.options_text ?? '')
					.split(/\r?\n/)
					.map((/** @type {string} */ s) => s.trim())
					.filter(Boolean);
				if (!parsedOptions.length) {
					setMessage(
						'',
						`Enter at least one option for "${String(field.label).trim() || 'select question'}".`
					);
					return;
				}
			}
		}

		try {
			busy = true;
			savingProgram = true;
			const updated = await api(`/api/groups/${slug}/membership/program`, {
				method: 'PUT',
				body: JSON.stringify({
					enabled: program.enabled !== false,
					access_mode: program.access_mode,
					cta_label: program.cta_label,
					contribution_mode: program.contribution_mode,
					default_tier_id: program.default_tier_id || null,
					policy_markdown: program.policy_markdown ?? '',
					deleted_tier_ids: deletedTierIds,
					tiers: tiers.map((tier, index) => ({
						id: tier.id,
						name: String(tier.name || '').trim(),
						description: tier.description ?? '',
						monthly_amount_cents: tier.monthly_amount_cents,
						annual_amount_cents: tier.annual_amount_cents,
						currency: tier.currency || 'usd',
						is_default: Boolean(program.default_tier_id && program.default_tier_id === tier.id),
						is_active: tier.is_active !== false,
						allow_custom_amount: tier.allow_custom_amount === true,
						min_amount_cents:
							tier.allow_custom_amount === true ? Number(tier.min_amount_cents ?? 0) : null,
						sort_order: Number.isFinite(Number(tier.sort_order)) ? Number(tier.sort_order) : index
					})),
					deleted_field_ids: deletedFieldIds,
					form_fields: formFields.map((field, index) => {
						const needsOptions =
							field.field_type === 'select' || field.field_type === 'multiselect';
						const options = needsOptions
							? String(field.options_text ?? '')
									.split(/\r?\n/)
									.map((/** @type {string} */ s) => s.trim())
									.filter(Boolean)
							: [];
						return {
							id: field.id,
							field_type: field.field_type || 'text',
							label: String(field.label || '').trim(),
							help_text: String(field.help_text || '').trim(),
							required: field.required === true,
							active: field.active !== false,
							sort_order: Number.isFinite(Number(field.sort_order))
								? Number(field.sort_order)
								: index * 10,
							options_json: options
						};
					})
				})
			});
			applyProgramBundle(updated);
			setMessage('Program, tiers, and custom questions saved.');
		} catch (/** @type {any} */ e) {
			setMessage('', e?.message || 'Unable to save program and tiers');
		} finally {
			busy = false;
			savingProgram = false;
		}
	}

	function createTier() {
		if (!(newTier.name || '').trim()) {
			setMessage('', 'Tier name is required');
			return;
		}
		if (!commitTierPriceDrafts('new', newTier)) {
			setMessage('', TIER_PRICE_ERROR);
			return;
		}

		draftEntitySeq += 1;
		const draftId = `draft-tier-${draftEntitySeq}`;
		const shouldMakeDefault = Boolean(newTier.is_default || activeTiers.length === 0);
		const stagedTier = normalizeLocalTier(
			{
				id: draftId,
				name: newTier.name.trim(),
				description: newTier.description.trim(),
				monthly_amount_cents: newTier.monthly_amount_cents,
				annual_amount_cents: newTier.annual_amount_cents,
				allow_custom_amount: newTier.allow_custom_amount === true,
				min_amount_cents:
					newTier.allow_custom_amount === true ? Number(newTier.min_amount_cents ?? 0) : null,
				is_default: shouldMakeDefault,
				is_active: true,
				sort_order: tiers.length
			},
			tiers.length
		);

		tiers = [...tiers, stagedTier];
		if (shouldMakeDefault) {
			selectDefaultTier(draftId);
		}
		clearTierPriceDraftsForId('new');
		newTier = {
			name: '',
			description: '',
			monthly_amount_cents: null,
			annual_amount_cents: null,
			allow_custom_amount: false,
			min_amount_cents: 0,
			is_default: false,
			is_active: true
		};
		setMessage('Tier staged in draft — click Save Program and Tiers to publish.');
	}

	/**
	 * @param {any} tierId
	 * @param {Event | null} [event]
	 */
	function deleteTier(tierId, event = null) {
		const idStr = String(tierId || '');
		const targetTier = tiers.find((tier) => tier.id === idStr);
		const tierName = String(targetTier?.name || '').trim() || 'Untitled tier';

		openConfirmDialog({
			title: 'Remove membership tier?',
			description:
				'Remove this tier from your setup draft? Changes take effect when you click Save Program and Tiers.',
			details: [{ label: 'Tier', value: tierName }],
			confirmLabel: 'Remove tier',
			cancelLabel: 'Cancel',
			tone: 'danger',
			returnFocusEl: resolveTriggerElement(event),
			onConfirm: () => {
				const remaining = tiers.filter((tier) => tier.id !== idStr);
				tiers = remaining;
				clearTierPriceDraftsForId(idStr);

				if (program.default_tier_id === idStr) {
					const fallbackDefault = remaining.find((tier) => tier.is_active !== false)?.id || null;
					selectDefaultTier(fallbackDefault);
				}
				if (idStr && !idStr.startsWith('draft-') && !deletedTierIds.includes(idStr)) {
					deletedTierIds = [...deletedTierIds, idStr];
				}
				setConfirmReturnFocus('membership-tiers-heading');
				setMessage('Tier removal staged — click Save Program and Tiers to publish.');
			}
		});
	}

	function applyDefaultTiers() {
		const nextTiers = tiers.map((tier, idx) => normalizeLocalTier(tier, idx));
		let createdCount = 0;
		let updatedCount = 0;
		/** @type {string | null} */
		let templateDefaultId = null;

		for (const template of DEFAULT_MEMBERSHIP_TIER_TEMPLATES) {
			const key = buildMembershipTierTemplateKey(template);
			const existingIndex = nextTiers.findIndex(
				(tier) => buildMembershipTierTemplateKey(tier) === key
			);
			if (existingIndex >= 0) {
				const existing = nextTiers[existingIndex];
				clearTierPriceDraftsForId(existing.id);
				nextTiers[existingIndex] = normalizeLocalTier(
					{
						...existing,
						name: template.name,
						description: template.description,
						monthly_amount_cents: template.monthly_amount_cents,
						annual_amount_cents: template.annual_amount_cents,
						allow_custom_amount: template.allow_custom_amount,
						min_amount_cents: template.min_amount_cents,
						is_active: true,
						sort_order: template.sort_order
					},
					existingIndex
				);
				updatedCount += 1;
				if (template.is_default) {
					templateDefaultId = existing.id;
				}
			} else {
				draftEntitySeq += 1;
				const draftId = `draft-tier-${draftEntitySeq}`;
				nextTiers.push(
					normalizeLocalTier(
						{
							...template,
							id: draftId
						},
						nextTiers.length
					)
				);
				createdCount += 1;
				if (template.is_default) {
					templateDefaultId = draftId;
				}
			}
		}

		tiers = nextTiers;
		if (templateDefaultId) {
			selectDefaultTier(templateDefaultId);
		}
		setMessage(
			`Starter tiers staged (${createdCount} added, ${updatedCount} updated) — click Save Program and Tiers to publish.`
		);
	}

	/**
	 * @param {Event | null} [event]
	 */
	function installDefaultTiers(event = null) {
		if (tiers.length > 0) {
			openConfirmDialog({
				title: 'Import starter tiers?',
				description:
					'Stage the starter tier catalog in your draft? Matching tiers will be updated and missing tiers will be added until you click Save Program and Tiers.',
				details: [
					{
						label: 'Existing tiers',
						value: `${tiers.length} ${tiers.length === 1 ? 'tier' : 'tiers'}`
					}
				],
				confirmLabel: 'Import starter tiers',
				cancelLabel: 'Cancel',
				tone: 'warning',
				returnFocusEl: resolveTriggerElement(event),
				onConfirm: () => {
					applyDefaultTiers();
				}
			});
			return;
		}
		applyDefaultTiers();
	}

	function createField() {
		const trimmedLabel = String(newField.label || '').trim();
		if (!trimmedLabel) {
			setMessage('', 'Question label is required');
			return;
		}
		const needsOptions = newField.field_type === 'select' || newField.field_type === 'multiselect';
		const options = needsOptions
			? String(newField.options_text || '')
					.split(/\r?\n/)
					.map((/** @type {string} */ s) => s.trim())
					.filter(Boolean)
			: [];
		if (needsOptions && options.length === 0) {
			setMessage('', 'Enter at least one option for select or multiselect questions.');
			return;
		}

		draftEntitySeq += 1;
		const draftId = `draft-field-${draftEntitySeq}`;
		const nextOrder = Number.isFinite(Number(newField.sort_order))
			? Number(newField.sort_order)
			: formFields.length * 10;

		const stagedField = normalizeLocalFormField(
			{
				id: draftId,
				field_type: newField.field_type || 'text',
				label: trimmedLabel,
				help_text: String(newField.help_text || '').trim(),
				required: newField.required === true,
				active: newField.active !== false,
				sort_order: nextOrder,
				options_json: options
			},
			formFields.length
		);

		const nextFields = [...formFields, stagedField];
		formFields = nextFields;
		newField = {
			field_type: 'text',
			label: '',
			help_text: '',
			required: false,
			active: true,
			sort_order: nextFields.length * 10,
			options_text: ''
		};
		setMessage('Question staged in draft — click Save Program and Tiers to publish.');
	}

	/**
	 * @param {any} fieldId
	 * @param {Event | null} [event]
	 */
	function deleteField(fieldId, event = null) {
		const idStr = String(fieldId || '');
		const targetField = formFields.find((field) => field.id === idStr);
		const fieldLabel = String(targetField?.label || '').trim() || 'Untitled question';

		openConfirmDialog({
			title: 'Remove custom question?',
			description:
				'Remove this custom question from your setup draft? Questions with submitted answers are retired (marked Inactive) so historical application answers remain intact.',
			details: [{ label: 'Question', value: fieldLabel }],
			warning: 'Changes take effect when you click Save Program and Tiers.',
			confirmLabel: 'Remove question',
			cancelLabel: 'Cancel',
			tone: 'danger',
			returnFocusEl: resolveTriggerElement(event),
			onConfirm: () => {
				formFields = formFields.filter((field) => field.id !== idStr);
				if (idStr && !idStr.startsWith('draft-') && !deletedFieldIds.includes(idStr)) {
					deletedFieldIds = [...deletedFieldIds, idStr];
				}
				setConfirmReturnFocus('custom-questions-heading');
				setMessage('Question removal staged — click Save Program and Tiers to publish.');
			}
		});
	}

	/**
	 * @param {number} index
	 * @param {number} delta
	 */
	function moveField(index, delta) {
		const targetIndex = index + delta;
		if (targetIndex < 0 || targetIndex >= formFields.length) return;
		const reordered = [...formFields];
		const [moved] = reordered.splice(index, 1);
		reordered.splice(targetIndex, 0, moved);
		formFields = reordered.map((field, idx) => ({
			...field,
			sort_order: idx * 10
		}));
	}

	/**
	 * @param {any} value
	 */
	function formatDate(value) {
		if (!value) return '';
		const date = new Date(value);
		if (Number.isNaN(date.getTime())) return '';
		return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
	}

	/**
	 * @param {any} name
	 */
	function getInitials(name) {
		if (!name) return '?';
		return String(name)
			.split(' ')
			.filter(Boolean)
			.map((n) => n[0])
			.join('')
			.toUpperCase()
			.slice(0, 2);
	}

	// Auto-select tier in manual add when exactly one saved active tier exists, and clear stale selection
	$effect(() => {
		if (
			manualMembership.tier_id &&
			!persistedActiveTiers.some((tier) => tier.id === manualMembership.tier_id)
		) {
			manualMembership.tier_id =
				persistedActiveTiers.length === 1 ? persistedActiveTiers[0].id : '';
		} else if (persistedActiveTiers.length === 1 && !manualMembership.tier_id) {
			manualMembership.tier_id = persistedActiveTiers[0].id;
		}
	});
</script>

{#snippet tierPriceInput(tier, tierId, cycle, label, id)}
	{@const field = `${cycle}_amount_cents`}
	{@const placeholderText =
		cycle === 'monthly' ? 'Monthly' : cycle === 'annual' ? 'Annual' : 'Minimum (0.00)'}
	<input
		{id}
		type="text"
		inputmode="decimal"
		class="tier-input price"
		aria-label={label}
		placeholder={placeholderText}
		aria-invalid={isTierPriceInvalid(tierId, field) || undefined}
		aria-describedby={isTierPriceInvalid(tierId, field) ? `${id}-error` : undefined}
		value={getTierPriceDraft(tierId, field, tier[field])}
		oninput={(event) => setTierPriceDraft(tierId, field, event.currentTarget.value)}
		onblur={() => commitTierPriceDraft(tierId, tier, field)}
	/>
	{#if isTierPriceInvalid(tierId, field)}
		<p id="{id}-error" class="price-error">{TIER_PRICE_ERROR}</p>
	{/if}
{/snippet}

<PageTitle
	title={activeView === 'program' ? 'Program and Tiers · Membership Studio' : 'Membership Studio'}
	context={groupInfo?.name || data?.group?.name || 'Group'}
	separator=" | "
/>

<div class="membership-manage dark">
	<!-- View Switcher Header -->
	<div class="view-header">
		<RovingTabList
			class="view-tabs"
			ariaLabel="Membership management views"
			value={activeView}
			values={MEMBERSHIP_VIEWS}
			onSelect={setActiveView}
		>
			<RovingTab
				id="membership-tab-members"
				panelId="membership-panel-members"
				value="members"
				class={`view-tab${activeView === 'members' ? ' active' : ''}`}
			>
				<IconUsers class="h-4 w-4" />
				<span>Members</span>
				<span class="tab-tag">{members.length}</span>
				{#if pendingApplications.length > 0}
					<span class="tab-tag warning">{pendingApplications.length} pending</span>
				{/if}
			</RovingTab>
			<RovingTab
				id="membership-tab-program"
				panelId="membership-panel-program"
				value="program"
				class={`view-tab${activeView === 'program' ? ' active' : ''}`}
			>
				<IconSettings class="h-4 w-4" />
				<span>Program and Tiers</span>
				<span class="tab-tag">{activeTiers.length}</span>
				{#if isProgramDirty}
					<span class="tab-tag warning" data-testid="unsaved-setup-tag">Unsaved</span>
				{/if}
			</RovingTab>
		</RovingTabList>
	</div>

	<!-- Notifications -->
	{#if notice}
		<div class="banner success" role="status">
			<div class="banner-content">
				<div class="banner-icon success" aria-hidden="true">
					<IconCheck class="h-4 w-4" />
				</div>
				<div>
					<p class="banner-title">{notice}</p>
				</div>
			</div>
		</div>
	{/if}
	{#if error}
		<div class="banner error" role="alert">
			<div class="banner-content">
				<div class="banner-icon error" aria-hidden="true">
					<IconTrash class="h-4 w-4" />
				</div>
				<div>
					<p class="banner-title">{error}</p>
				</div>
			</div>
		</div>
	{/if}

	{#if hasPaidTiers && !stripeReady}
		<div class="banner warning stripe-connect-banner">
			<div class="banner-content">
				<div class="banner-icon warning" aria-hidden="true">
					<IconCreditCard class="h-4 w-4" />
				</div>
				<div class="min-w-0 flex-1" role="alert">
					<p class="banner-title">Connect Stripe to accept paid memberships</p>
					<p class="banner-subtitle">
						You have paid tiers configured. Members cannot complete payment until Stripe is
						connected.
					</p>
				</div>
				<a
					class="btn preset-outlined-warning-500 stripe-connect-action"
					href="/api/donations/connect/start?recipient=group&group={encodeURIComponent(
						slug
					)}&return_to={encodeURIComponent(`/groups/${slug}/manage/membership?view=program`)}"
				>
					<IconCreditCard class="h-4 w-4" aria-hidden="true" />
					Connect Stripe
				</a>
			</div>
		</div>
	{/if}

	<TabPanelShell
		panelId="membership-panel-members"
		tabId="membership-tab-members"
		active={activeView === 'members'}
		class="view-panel"
	>
		<!-- Stats Row -->
		<div class="stats-grid">
			<div class="stat-card">
				<div class="stat-label">Total Members</div>
				<div class="stat-value">{members.length}</div>
			</div>
			<div class="stat-card">
				<div class="stat-label">Active</div>
				<div class="stat-value success">{activeCount}</div>
			</div>
			<div class="stat-card">
				<div class="stat-label">Past Due</div>
				<div class="stat-value warning">{pastDueCount}</div>
			</div>
			<div class="stat-card">
				<div class="stat-label">Pending Applications</div>
				<div class="stat-value">{pendingApplications.length}</div>
			</div>
		</div>

		<!-- Member Roster -->
		<section class="card" aria-labelledby="member-roster-heading">
			<div class="card-accent" aria-hidden="true"></div>
			<div id="member-roster-heading" tabindex="-1">
				<ManageCardHeader
					title="Member Roster"
					titleClass="text-[0.9375rem] font-semibold tracking-tight"
					icon={IconUsers}
					tone="primary"
					iconVariant="tile"
					padded
					divider
				>
					{#snippet badges()}
						{#if pendingApplications.length > 0}
							<span class="badge warning">{pendingApplications.length} pending</span>
						{/if}
					{/snippet}
					{#snippet actions()}
						<button
							type="button"
							class="btn preset-outlined-surface-500"
							data-testid="copy-join-link"
							onclick={copyJoinLink}
						>
							<IconLink class="h-4 w-4" />
							<span>Copy Join Link</span>
						</button>
					{/snippet}
				</ManageCardHeader>
			</div>

			<div class="card-body">
				<div class="filters-row">
					<div class="search-input">
						<IconSearch class="search-icon h-4 w-4" />
						<input
							type="text"
							aria-label="Search members"
							placeholder="Search members..."
							bind:value={memberFilterQuery}
							oninput={refreshMembers}
						/>
					</div>
					<select
						class="select"
						aria-label="Filter members by status"
						bind:value={memberFilterStatus}
						onchange={refreshMembers}
					>
						<option value="all">All statuses</option>
						{#each STATUS_OPTIONS as status}
							<option value={status}>{status}</option>
						{/each}
					</select>
				</div>

				{#if filteredMembers.length === 0}
					<div class="empty-state">
						<div class="empty-icon" aria-hidden="true">
							<IconUsers class="h-8 w-8" />
						</div>
						<p class="empty-title">No members found</p>
						<p class="empty-subtitle">
							{memberFilterQuery || memberFilterStatus !== 'all'
								? 'Try adjusting your filters'
								: persistedActiveTiers.length === 0
									? 'Set up and save your membership tiers first, then invite or add members.'
									: 'Add members manually below or share your join link'}
						</p>
						{#if persistedActiveTiers.length === 0}
							<button
								type="button"
								class="btn preset-filled-primary-500 mt-4 px-7 py-4"
								onclick={() => setActiveView('program')}
							>
								Open Program and Tiers
							</button>
						{/if}
					</div>
				{:else}
					<div class="member-list">
						{#each filteredMembers as member (member.id)}
							<div class="member-row" class:expanded={expandedMemberId === member.id}>
								<button
									type="button"
									class="member-row-header"
									onclick={() =>
										(expandedMemberId = expandedMemberId === member.id ? null : member.id)}
									aria-expanded={expandedMemberId === member.id}
								>
									{#if member.profile?.avatar_url}
										<img
											src={member.profile.avatar_url}
											alt={`${member.profile?.full_name || 'Member'} avatar`}
											class="member-avatar"
										/>
									{:else}
										<div class="member-avatar-fallback" aria-hidden="true">
											{getInitials(member.profile?.full_name)}
										</div>
									{/if}
									<div class="member-info">
										<div class="member-name">
											{member.profile?.full_name || member.profile?.email || 'Unknown'}
										</div>
										<div class="member-meta">
											<span class="tier-badge">{member.tier?.name || 'No tier'}</span>
											<span class="dot" aria-hidden="true">·</span>
											<span class="source">{member.source}</span>
										</div>
									</div>
									<div class="member-status">
										<span
											class="status-badge"
											class:success={member.status === 'active'}
											class:warning={member.status === 'past_due'}
											class:error={member.status === 'cancelled'}
										>
											{member.status}
										</span>
									</div>
									<IconChevronDown
										class="chevron h-4 w-4 {expandedMemberId === member.id ? 'rotate' : ''}"
									/>
								</button>

								{#if expandedMemberId === member.id}
									<div class="member-details" transition:slide={{ duration: 180 }}>
										<div class="details-grid">
											{#if member.profile?.email}
												<div class="detail-item">
													<IconMail class="h-4 w-4 shrink-0" />
													<a href="mailto:{member.profile.email}">{member.profile.email}</a>
												</div>
											{/if}
											{#if member.profile?.phone}
												<div class="detail-item">
													<IconPhone class="h-4 w-4 shrink-0" />
													<a href="tel:{member.profile.phone}">{member.profile.phone}</a>
												</div>
											{/if}
											<div class="detail-item">
												<span class="detail-label">Joined:</span>
												<span>{formatDate(member.created_at)}</span>
											</div>
										</div>

										<div class="status-actions">
											<span class="action-label">Change status:</span>
											<ManageActionRow>
												{#each STATUS_OPTIONS as status}
													{@const isActive = member.status === status}
													{@const statusPreset =
														status === 'active'
															? 'preset-filled-success-500'
															: status === 'past_due'
																? 'preset-filled-warning-500'
																: status === 'cancelled'
																	? 'preset-filled-error-500'
																	: 'preset-filled-surface-500'}
													{@const inactivePreset =
														status === 'active'
															? 'preset-outlined-success-500'
															: status === 'past_due'
																? 'preset-outlined-warning-500'
																: status === 'cancelled'
																	? 'preset-outlined-error-500'
																	: 'preset-outlined-surface-500'}
													<button
														type="button"
														class="btn btn-sm {isActive ? statusPreset : inactivePreset}"
														disabled={isActive || busy}
														onclick={(event) => requestMemberStatusChange(member, status, event)}
													>
														{status}
													</button>
												{/each}
											</ManageActionRow>
										</div>
									</div>
								{/if}
							</div>
						{/each}
					</div>
				{/if}
			</div>
		</section>

		<!-- Applications Queue -->
		{#if applications.length > 0}
			<section class="card" aria-labelledby="membership-applications-heading">
				<div class="card-accent warning" aria-hidden="true"></div>
				<div id="membership-applications-heading" tabindex="-1">
					<ManageCardHeader
						title="Applications"
						titleClass="text-[0.9375rem] font-semibold tracking-tight"
						icon={IconUsers}
						tone="warning"
						iconVariant="tile"
						padded
						divider
					>
						{#snippet badges()}
							<span class="badge warning">{pendingApplications.length} pending</span>
						{/snippet}
					</ManageCardHeader>
				</div>

				<div class="card-body">
					<div class="application-list">
						{#each applications as app (app.id)}
							{@const isExpanded = isApplicationExpanded(app)}
							{@const isPending = isPendingApplication(app)}
							{@const applicantName =
								app.applicant_profile?.full_name || app.applicant_profile?.email || 'Applicant'}
							<div
								class="application-row"
								class:expanded={isExpanded}
								data-testid="membership-application-row"
							>
								<button
									type="button"
									class="application-row-header"
									aria-expanded={isExpanded}
									onclick={() => toggleApplicationExpanded(app)}
								>
									<div class="application-info">
										<div class="application-name">{applicantName}</div>
										<div class="application-meta">
											{#if app.applicant_profile?.email}
												<span class="application-email">{app.applicant_profile.email}</span>
												<span class="dot" aria-hidden="true">·</span>
											{/if}
											<span class="tier-badge">{app.selected_tier?.name || 'No tier'}</span>
											{#if app.submitted_at}
												<span class="dot" aria-hidden="true">·</span>
												<span>{formatDate(app.submitted_at)}</span>
											{/if}
											{#if app.policy_version_accepted !== null && app.policy_version_accepted !== undefined}
												<span class="dot" aria-hidden="true">·</span>
												<span class="tier-badge">Policy v{app.policy_version_accepted}</span>
											{/if}
										</div>
									</div>
									<div class="application-status">
										<span
											class="status-badge"
											class:success={app.status === 'approved'}
											class:warning={isPending}
											class:error={app.status === 'rejected'}
										>
											{app.status}
										</span>
									</div>
									<IconChevronDown class="chevron h-4 w-4 {isExpanded ? 'rotate' : ''}" />
								</button>

								{#if isExpanded}
									<div class="application-details" transition:slide={{ duration: 180 }}>
										<div class="details-grid">
											<div class="detail-item">
												<IconMail class="h-4 w-4 shrink-0" />
												{#if app.applicant_profile?.email}
													<a href="mailto:{app.applicant_profile.email}">
														{app.applicant_profile.email}
													</a>
												{:else}
													<span class="detail-label">No email on file</span>
												{/if}
											</div>
											{#if app.applicant_profile?.phone}
												<div class="detail-item">
													<IconPhone class="h-4 w-4 shrink-0" />
													<a href="tel:{app.applicant_profile.phone}">
														{app.applicant_profile.phone}
													</a>
												</div>
											{/if}
											<div class="detail-item">
												<span class="detail-label">Accepted policy:</span>
												<span>
													{app.policy_version_accepted !== null &&
													app.policy_version_accepted !== undefined
														? `Version ${app.policy_version_accepted}`
														: 'Not recorded'}
												</span>
											</div>
										</div>

										<div class="application-answers-box">
											<h4 class="eyebrow-label">Submitted answers</h4>
											{#if Array.isArray(app.answers) && app.answers.length > 0}
												<dl class="answers-list">
													{#each app.answers as answer, answerIdx (answer.id || answer.field_id || answerIdx)}
														<div class="answer-item">
															<dt class="answer-question">
																{resolveApplicationAnswerLabel(answer)}
															</dt>
															<dd class="answer-value">
																{formatApplicationAnswerValue(answer.value_json)}
															</dd>
														</div>
													{/each}
												</dl>
											{:else}
												<p class="empty-answer-text">No custom question responses submitted.</p>
											{/if}
										</div>

										{#if isPending}
											<div class="application-review-form">
												<div class="form-field">
													<label for="review-notes-{app.id}">Review notes (optional)</label>
													<textarea
														id="review-notes-{app.id}"
														class="review-notes-textarea"
														rows="2"
														placeholder="Internal review notes saved with this decision..."
														value={getApplicationReviewNotes(app)}
														oninput={(event) =>
															setApplicationReviewNotes(app.id, event.currentTarget.value)}
													></textarea>
												</div>
												<ManageActionRow>
													<button
														type="button"
														class="btn preset-outlined-success-500"
														disabled={busy}
														onclick={() => approveApplication(app)}
													>
														<IconCheck class="h-4 w-4" />
														Approve
													</button>
													<button
														type="button"
														class="btn preset-outlined-error-500"
														disabled={busy}
														onclick={(event) => requestRejectApplication(app, event)}
													>
														<IconTrash class="h-4 w-4" />
														Reject
													</button>
												</ManageActionRow>
											</div>
										{:else if app.review_notes}
											<div class="reviewed-notes-box">
												<span class="eyebrow-label">Review notes</span>
												<p class="mt-1 text-sm">{app.review_notes}</p>
											</div>
										{/if}
									</div>
								{/if}
							</div>
						{/each}
					</div>
				</div>
			</section>
		{/if}

		<!-- Add Member (Manual — Members view only) -->
		<section
			class="card"
			data-testid="manual-add-member-section"
			aria-labelledby="manual-add-member-heading"
		>
			<div class="card-accent success" aria-hidden="true"></div>
			<div id="manual-add-member-heading">
				<ManageCardHeader
					title="Add Member"
					titleClass="text-[0.9375rem] font-semibold tracking-tight"
					icon={IconPlus}
					tone="success"
					iconVariant="tile"
					padded
					divider
				/>
			</div>

			<div class="card-body">
				<p class="card-description">
					Enter an email and select a membership tier to add a member manually. If no account
					exists, we'll create one and send an invite.
				</p>
				{#if persistedActiveTiers.length === 0}
					<div class="notes-callout mb-4">
						<div class="notes-callout-body">
							<p class="font-medium">No saved active membership tiers yet</p>
							<p class="text-xs opacity-80">
								Create and save at least one tier in Program and Tiers before adding members
								manually.
							</p>
						</div>
						<button
							type="button"
							class="btn btn-sm {filteredMembers.length > 0
								? 'preset-filled-primary-500 px-7 py-4'
								: 'preset-outlined-primary-500'}"
							onclick={() => setActiveView('program')}
						>
							Set up Program and Tiers
						</button>
					</div>
				{/if}
				<div class="manual-form">
					<div class="form-row">
						<div class="form-field">
							<label for="manual-email">Email address</label>
							<input
								id="manual-email"
								type="email"
								bind:value={manualMembership.user_email}
								oninput={queueEmailLookup}
								placeholder="member@example.com"
							/>
							{#if manualLookupState.checking}
								<span class="field-hint">Checking...</span>
							{:else if manualLookupState.found === true}
								<span class="field-hint success">Existing user found</span>
							{:else if manualLookupState.found === false}
								<span class="field-hint">New account will be created</span>
							{/if}
						</div>
						<div class="form-field">
							<label for="manual-name">Full name</label>
							<input
								id="manual-name"
								type="text"
								bind:value={manualMembership.full_name}
								placeholder={manualLookupState.full_name || 'Full name'}
								disabled={manualLookupState.found === true}
							/>
						</div>
					</div>
					<div class="form-row three-col">
						<div class="form-field">
							<label for="manual-tier">Tier *</label>
							<select id="manual-tier" bind:value={manualMembership.tier_id}>
								<option value="">Select tier</option>
								{#each persistedActiveTiers as tier (tier.id)}
									<option value={tier.id}>{tier.name}</option>
								{/each}
							</select>
							{#if manualMembership.user_email && !hasValidManualTier && persistedActiveTiers.length > 0}
								<span class="field-hint warning">Select a tier to enable adding this member</span>
							{/if}
						</div>
						<div class="form-field">
							<label for="manual-status">Status</label>
							<select id="manual-status" bind:value={manualMembership.status}>
								{#each STATUS_OPTIONS as status}
									<option value={status}>{status}</option>
								{/each}
							</select>
						</div>
						<div class="form-field submit-field">
							<div class="submit-label-spacer" aria-hidden="true"></div>
							<button
								id="manual-add-member"
								type="button"
								class="btn {persistedActiveTiers.length > 0
									? 'preset-filled-primary-500 px-7 py-4'
									: 'preset-outlined-surface-500'}"
								disabled={!canSubmitManualMember}
								onclick={addManualMembership}
							>
								<IconPlus class="h-4 w-4" />
								Add Member
							</button>
						</div>
					</div>
				</div>
			</div>
		</section>
	</TabPanelShell>

	<TabPanelShell
		panelId="membership-panel-program"
		tabId="membership-tab-program"
		active={activeView === 'program'}
		class="view-panel"
	>
		{#if activeTiers.length === 0 && (groupInfo?.membership_info || '').trim()}
			<section
				class="card"
				data-testid="membership-notes-reference"
				aria-labelledby="membership-notes-heading"
			>
				<div class="card-accent" aria-hidden="true"></div>
				<div id="membership-notes-heading">
					<ManageCardHeader
						title="Saved Membership Notes from Group Profile"
						titleClass="text-[0.9375rem] font-semibold tracking-tight"
						subtitle="Use your existing notes as a reference when setting up structured tiers below, or stage starter tiers to get started quickly."
						icon={IconFileText}
						tone="primary"
						iconVariant="tile"
						padded
						divider
					/>
				</div>
				<div class="card-body">
					<div class="reference-notes-box">{groupInfo.membership_info}</div>
				</div>
			</section>
		{/if}

		<!-- Program Options -->
		<section class="card" aria-labelledby="program-options-heading">
			<div class="card-accent" aria-hidden="true"></div>
			<div id="program-options-heading">
				<ManageCardHeader
					title="Program Options"
					titleClass="text-[0.9375rem] font-semibold tracking-tight"
					icon={IconSettings}
					tone="primary"
					iconVariant="tile"
					padded
					divider
				/>
			</div>
			<div class="card-body">
				<div class="settings-grid">
					<div class="setting-item">
						<label class="setting-label" for="setting-enabled">Membership enabled</label>
						<label class="checkbox-label">
							<input
								id="setting-enabled"
								type="checkbox"
								checked={program.enabled !== false}
								onchange={(e) => (program = { ...program, enabled: e.currentTarget.checked })}
							/>
							<span>{program.enabled !== false ? 'Enabled' : 'Disabled'}</span>
						</label>
					</div>
					<div class="setting-item">
						<label class="setting-label" for="setting-access">Access mode</label>
						<select id="setting-access" class="setting-select" bind:value={program.access_mode}>
							<option value="public">Public</option>
							<option value="private_request">Private (review required)</option>
						</select>
					</div>
					<div class="setting-item">
						<label class="setting-label" for="setting-contribution">Contribution mode</label>
						<select
							id="setting-contribution"
							class="setting-select"
							bind:value={program.contribution_mode}
						>
							<option value="donation">Donation ($0 default)</option>
							<option value="paid">Paid (requires payment)</option>
						</select>
					</div>
					<div class="setting-item">
						<label class="setting-label" for="setting-default-tier">Default tier</label>
						<select
							id="setting-default-tier"
							class="setting-select"
							value={program.default_tier_id ?? ''}
							onchange={(e) => selectDefaultTier(e.currentTarget.value || null)}
						>
							<option value="">No default</option>
							{#each activeTiers as tier (tier.id)}
								<option value={tier.id}>{tier.name || 'Untitled tier'}</option>
							{/each}
						</select>
					</div>
					<div class="setting-item full-width">
						<label class="setting-label" for="setting-cta">CTA Label</label>
						<input
							id="setting-cta"
							class="setting-input"
							bind:value={program.cta_label}
							maxlength="80"
							placeholder="Join, Subscribe, etc."
						/>
					</div>
				</div>
			</div>
		</section>

		<!-- Tiers Setup -->
		<section class="card" aria-labelledby="membership-tiers-heading">
			<div class="card-accent success" aria-hidden="true"></div>
			<div id="membership-tiers-heading" tabindex="-1">
				<ManageCardHeader
					title="Membership Tiers"
					titleClass="text-[0.9375rem] font-semibold tracking-tight"
					icon={IconPlus}
					tone="success"
					iconVariant="tile"
					padded
					divider
				>
					{#snippet badges()}
						<span class="badge">{activeTiers.length} active</span>
						{#if deletedTierIds.length > 0}
							<span class="badge warning">{deletedTierIds.length} staged removal</span>
						{/if}
					{/snippet}
					{#snippet actions()}
						<button
							type="button"
							class="btn btn-sm preset-outlined-surface-500"
							disabled={busy}
							onclick={installDefaultTiers}
						>
							Import Starter Tiers
						</button>
					{/snippet}
				</ManageCardHeader>
			</div>

			<div class="card-body">
				{#if tiers.length === 0}
					<div class="quick-start">
						<div class="quick-start-content">
							<div class="quick-start-icon" aria-hidden="true">
								<IconPlus class="h-5 w-5" />
							</div>
							<div>
								<p class="quick-start-title">Create your first membership tier</p>
								<p class="quick-start-desc">
									Stage recommended free and supporter tiers in your draft, or define a custom tier
									below before saving.
								</p>
							</div>
						</div>
						<button
							type="button"
							class="btn preset-outlined-primary-500"
							disabled={busy}
							onclick={installDefaultTiers}
						>
							Import Starter Tiers
						</button>
					</div>
				{:else}
					<div class="tier-list">
						{#each tiers as tier (tier.id)}
							<div class="tier-row" data-testid="manage-tier-row">
								<div class="tier-fields">
									<input
										class="tier-input"
										aria-label={`Tier name for ${tier.name || 'tier'}`}
										placeholder="Tier name"
										bind:value={tier.name}
									/>
									<input
										class="tier-input"
										aria-label={`Description for ${tier.name || 'tier'}`}
										placeholder="Description"
										bind:value={tier.description}
									/>
									<div class="price-inputs">
										<div class="price-field">
											<span class="price-prefix">$</span>
											{@render tierPriceInput(
												tier,
												tier.id,
												'monthly',
												`Monthly contribution for ${tier.name || 'tier'}`,
												`tier-${tier.id}-monthly-price`
											)}
										</div>
										<div class="price-field">
											<span class="price-prefix">$</span>
											{@render tierPriceInput(
												tier,
												tier.id,
												'annual',
												`Annual contribution for ${tier.name || 'tier'}`,
												`tier-${tier.id}-annual-price`
											)}
										</div>
									</div>
								</div>

								{#if tier.allow_custom_amount === true}
									<div class="tier-min-amount-row">
										<label class="setting-label" for={`tier-${tier.id}-min-price`}>
											Minimum custom amount (USD)
										</label>
										<div class="price-field max-w-xs">
											<span class="price-prefix">$</span>
											{@render tierPriceInput(
												tier,
												tier.id,
												'min',
												`Minimum custom contribution for ${tier.name || 'tier'}`,
												`tier-${tier.id}-min-price`
											)}
										</div>
									</div>
								{/if}

								<ManageActionRow>
									{#snippet lead()}
										<div class="flex flex-wrap items-center gap-4">
											{#if String(tier.id).startsWith('draft-')}
												<span class="badge warning">Draft</span>
											{/if}
											<label class="checkbox-label">
												<input
													type="checkbox"
													checked={program.default_tier_id === tier.id}
													disabled={tier.is_active === false}
													onchange={(e) =>
														selectDefaultTier(e.currentTarget.checked ? tier.id : null)}
												/>
												<span>Default tier</span>
											</label>
											<label class="checkbox-label">
												<input
													type="checkbox"
													checked={tier.is_active !== false}
													onchange={(e) => {
														const checked = e.currentTarget.checked;
														tier.is_active = checked;
														if (!checked && program.default_tier_id === tier.id) {
															selectDefaultTier(null);
														}
													}}
												/>
												<span>Active</span>
											</label>
											<label class="checkbox-label">
												<input
													type="checkbox"
													checked={tier.allow_custom_amount === true}
													onchange={(e) => {
														const checked = e.currentTarget.checked;
														tier.allow_custom_amount = checked;
														if (checked && tier.min_amount_cents === null) {
															tier.min_amount_cents = 0;
														}
													}}
												/>
												<span>Allow custom amount</span>
											</label>
										</div>
									{/snippet}
									<button
										type="button"
										class="btn-text danger"
										aria-label={`Delete ${tier.name || 'tier'}`}
										disabled={busy}
										onclick={(event) => deleteTier(tier.id, event)}
									>
										<IconTrash class="h-4 w-4" />
									</button>
								</ManageActionRow>
							</div>
						{/each}
					</div>
				{/if}

				<!-- New Tier Form (stages into local draft) -->
				<div class="new-tier-form">
					<h3 class="form-subtitle">Stage New Tier</h3>
					<div class="tier-fields">
						<input
							class="tier-input"
							aria-label="New tier name"
							placeholder="Tier name"
							bind:value={newTier.name}
						/>
						<input
							class="tier-input"
							aria-label="New tier description"
							placeholder="Description"
							bind:value={newTier.description}
						/>
						<div class="price-inputs">
							<div class="price-field">
								<span class="price-prefix">$</span>
								{@render tierPriceInput(
									newTier,
									'new',
									'monthly',
									'New tier monthly contribution',
									'new-tier-monthly-price'
								)}
							</div>
							<div class="price-field">
								<span class="price-prefix">$</span>
								{@render tierPriceInput(
									newTier,
									'new',
									'annual',
									'New tier annual contribution',
									'new-tier-annual-price'
								)}
							</div>
						</div>
					</div>
					{#if newTier.allow_custom_amount === true}
						<div class="tier-min-amount-row">
							<label class="setting-label" for="new-tier-min-price">
								Minimum custom amount (USD)
							</label>
							<div class="price-field max-w-xs">
								<span class="price-prefix">$</span>
								{@render tierPriceInput(
									newTier,
									'new',
									'min',
									'New tier minimum custom contribution',
									'new-tier-min-price'
								)}
							</div>
						</div>
					{/if}
					<ManageActionRow>
						{#snippet lead()}
							<div class="flex flex-wrap items-center gap-4">
								<label class="checkbox-label">
									<input type="checkbox" bind:checked={newTier.is_default} />
									<span>Set as default</span>
								</label>
								<label class="checkbox-label">
									<input type="checkbox" bind:checked={newTier.allow_custom_amount} />
									<span>Allow custom amount</span>
								</label>
							</div>
						{/snippet}
						<button
							type="button"
							class="btn preset-outlined-primary-500"
							disabled={busy || !(newTier.name || '').trim()}
							onclick={createTier}
						>
							<IconPlus class="h-4 w-4" />
							Add Tier
						</button>
					</ManageActionRow>
				</div>
			</div>
		</section>

		<!-- Membership Policy -->
		<section class="card" aria-labelledby="membership-policy-manage-heading">
			<div class="card-accent" aria-hidden="true"></div>
			<div id="membership-policy-manage-heading">
				<ManageCardHeader
					title="Membership Policy"
					titleClass="text-[0.9375rem] font-semibold tracking-tight"
					icon={IconFileText}
					tone="primary"
					iconVariant="tile"
					padded
					divider
				>
					{#snippet badges()}
						<span class="version-badge">Version {program.policy_version || 1}</span>
					{/snippet}
				</ManageCardHeader>
			</div>
			<div class="card-body">
				<p class="card-description">
					Shown to prospective members on public join pages. Editing policy text increments the
					policy version when you save Program and Tiers.
				</p>
				<textarea
					class="policy-textarea"
					aria-label="Membership policy"
					bind:value={program.policy_markdown}
					rows="8"
					placeholder="Enter your membership policy..."></textarea>
			</div>
		</section>

		<!-- Custom Application Questions -->
		<section
			class="card"
			data-testid="manage-custom-questions-section"
			aria-labelledby="custom-questions-heading"
		>
			<div class="card-accent warning" aria-hidden="true"></div>
			<div id="custom-questions-heading" tabindex="-1">
				<ManageCardHeader
					title="Custom Questions"
					titleClass="text-[0.9375rem] font-semibold tracking-tight"
					icon={IconUsers}
					tone="warning"
					iconVariant="tile"
					padded
					divider
				>
					{#snippet badges()}
						{#if program.access_mode === 'public'}
							<span class="badge">Private mode only</span>
						{:else}
							<span class="badge">{formFields.filter((f) => f.active !== false).length} active</span
							>
						{/if}
					{/snippet}
				</ManageCardHeader>
			</div>
			<div class="card-body">
				{#if program.access_mode === 'public'}
					<div
						class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
						data-testid="manage-custom-questions-collapsed"
					>
						<p class="card-description m-0">
							Custom questions are only asked when access mode is set to Private (review required).
							{#if formFields.length > 0}
								{formFields.length} saved question{formFields.length === 1 ? '' : 's'}
								{formFields.length === 1 ? 'is' : 'are'} preserved and will reappear if you switch back
								to Private.
							{/if}
						</p>
						<button
							type="button"
							class="btn btn-sm preset-outlined-surface-500 shrink-0 self-start sm:self-center"
							onclick={() => {
								program = { ...program, access_mode: 'private_request' };
							}}
						>
							Switch to Private
						</button>
					</div>
				{:else}
					<p class="card-description">
						Custom fields asked when access mode is set to Private (review required). Edits,
						reordering, additions, and removals save together with Program and Tiers.
					</p>
					{#if formFields.length === 0}
						<p class="empty-text">No custom questions yet.</p>
					{:else}
						<div class="field-list">
							{#each formFields as field, index (field.id)}
								<div class="field-editor-card" data-testid="manage-question-row">
									<div class="field-editor-grid">
										<div class="setting-item">
											<label class="setting-label" for={`question-label-${field.id}`}>
												Question label
											</label>
											<input
												id={`question-label-${field.id}`}
												class="setting-input"
												placeholder="Question label"
												bind:value={field.label}
											/>
										</div>
										<div class="setting-item">
											<label class="setting-label" for={`question-type-${field.id}`}>
												Field type
											</label>
											<select
												id={`question-type-${field.id}`}
												class="setting-select"
												bind:value={field.field_type}
											>
												<option value="text">Text</option>
												<option value="textarea">Textarea</option>
												<option value="email">Email</option>
												<option value="phone">Phone</option>
												<option value="number">Number</option>
												<option value="select">Select</option>
												<option value="multiselect">Multiselect</option>
												<option value="checkbox">Checkbox</option>
												<option value="date">Date</option>
											</select>
										</div>
										<div class="setting-item">
											<label class="setting-label" for={`question-order-${field.id}`}>Order</label>
											<input
												id={`question-order-${field.id}`}
												type="number"
												step="1"
												class="setting-input"
												bind:value={field.sort_order}
											/>
										</div>
										<div class="setting-item full-width">
											<label class="setting-label" for={`question-help-${field.id}`}>
												Help text (optional)
											</label>
											<input
												id={`question-help-${field.id}`}
												class="setting-input"
												placeholder="Clarifying guidance shown below the prompt"
												bind:value={field.help_text}
											/>
										</div>
										{#if field.field_type === 'select' || field.field_type === 'multiselect'}
											<div class="setting-item full-width">
												<label class="setting-label" for={`question-options-${field.id}`}>
													Options (one per line)
												</label>
												<textarea
													id={`question-options-${field.id}`}
													class="setting-input w-full"
													rows="3"
													placeholder="Option A&#10;Option B"
													bind:value={field.options_text}></textarea>
											</div>
										{/if}
									</div>

									<ManageActionRow>
										{#snippet lead()}
											<div class="flex flex-wrap items-center gap-4">
												{#if String(field.id).startsWith('draft-')}
													<span class="badge warning">Draft</span>
												{/if}
												{#if field.active === false}
													<span class="badge">Inactive (answers retained)</span>
												{/if}
												<label class="checkbox-label">
													<input type="checkbox" bind:checked={field.required} />
													<span>Required</span>
												</label>
												<label class="checkbox-label">
													<input type="checkbox" bind:checked={field.active} />
													<span>Active</span>
												</label>
											</div>
										{/snippet}
										<button
											type="button"
											class="btn btn-sm preset-outlined-surface-500"
											aria-label={`Move question ${field.label || index + 1} up`}
											disabled={index === 0 || busy}
											onclick={() => moveField(index, -1)}
										>
											<IconArrowUp class="h-4 w-4" />
										</button>
										<button
											type="button"
											class="btn btn-sm preset-outlined-surface-500"
											aria-label={`Move question ${field.label || index + 1} down`}
											disabled={index === formFields.length - 1 || busy}
											onclick={() => moveField(index, 1)}
										>
											<IconArrowDown class="h-4 w-4" />
										</button>
										<button
											type="button"
											class="btn-text danger"
											aria-label={`Delete question ${field.label || index + 1}`}
											disabled={busy}
											onclick={(event) => deleteField(field.id, event)}
										>
											<IconTrash class="h-4 w-4" />
										</button>
									</ManageActionRow>
								</div>
							{/each}
						</div>
					{/if}

					<div class="new-field-form">
						<h3 class="form-subtitle">Stage Custom Question</h3>
						<div class="field-editor-grid mb-3">
							<div class="setting-item">
								<label class="setting-label" for="new-question-label">
									Question label<span class="sr-only">, application field</span>
								</label>
								<input
									id="new-question-label"
									class="setting-input"
									placeholder="Question label"
									bind:value={newField.label}
								/>
							</div>
							<div class="setting-item">
								<label class="setting-label" for="new-question-type">
									Field type<span class="sr-only">, application field</span>
								</label>
								<select
									id="new-question-type"
									class="setting-select"
									bind:value={newField.field_type}
								>
									<option value="text">Text</option>
									<option value="textarea">Textarea</option>
									<option value="email">Email</option>
									<option value="phone">Phone</option>
									<option value="number">Number</option>
									<option value="select">Select</option>
									<option value="multiselect">Multiselect</option>
									<option value="checkbox">Checkbox</option>
									<option value="date">Date</option>
								</select>
							</div>
							<div class="setting-item">
								<label class="setting-label" for="new-question-order">Order</label>
								<input
									id="new-question-order"
									type="number"
									step="1"
									class="setting-input"
									bind:value={newField.sort_order}
								/>
							</div>
							<div class="setting-item full-width">
								<label class="setting-label" for="new-question-help">Help text (optional)</label>
								<input
									id="new-question-help"
									class="setting-input"
									placeholder="Clarifying guidance shown below the prompt"
									bind:value={newField.help_text}
								/>
							</div>
							{#if newField.field_type === 'select' || newField.field_type === 'multiselect'}
								<div class="setting-item full-width">
									<label class="setting-label" for="new-question-options">
										Options (one per line)<span class="sr-only">, application field</span>
									</label>
									<textarea
										id="new-question-options"
										class="setting-input w-full"
										placeholder="Options (one per line)"
										bind:value={newField.options_text}
										rows="3"></textarea>
								</div>
							{/if}
						</div>
						<ManageActionRow>
							{#snippet lead()}
								<div class="flex flex-wrap items-center gap-4">
									<label class="checkbox-label">
										<input type="checkbox" bind:checked={newField.required} />
										<span>Required</span>
									</label>
									<label class="checkbox-label">
										<input type="checkbox" bind:checked={newField.active} />
										<span>Active</span>
									</label>
								</div>
							{/snippet}
							<button
								type="button"
								class="btn preset-outlined-primary-500"
								disabled={busy || !String(newField.label || '').trim()}
								onclick={createField}
							>
								<IconPlus class="h-4 w-4" />
								Add Question
							</button>
						</ManageActionRow>
					</div>
				{/if}
			</div>
		</section>

		<!-- Shared Payment Status Card -->
		<section class="card" aria-labelledby="payment-status-heading">
			<div class="card-accent" aria-hidden="true"></div>
			<div class="card-body" id="payment-status-heading">
				<GroupStripePaymentCard
					{slug}
					stripeConnection={stripeConnectionState}
					billingGuard={effectiveBillingGuard}
					title="Payment Status & Stripe"
					description="Used across both paid membership tiers and group donations."
					returnTo={`/groups/${slug}/manage/membership?view=program`}
					stripeStatus={data?.stripe_status || ''}
					stripeReason={data?.stripe_reason || ''}
					primaryAction={false}
					onOpenProgramAndTiers={() => setActiveView('program')}
					onDisconnected={() => {
						stripeConnectionState = {
							...(stripeConnectionState || {}),
							connected: false,
							charges_enabled: false,
							payouts_enabled: false,
							stripe_account_id: null,
							stripe_account_email: null
						};
					}}
				/>

				{#if isGroupOwner}
					<div
						class="border-surface-800 bg-surface-950 mt-4 border p-4"
						data-testid="owner-payment-alerts-control"
					>
						<label class="flex min-h-11 cursor-pointer items-start justify-between gap-4">
							<span class="min-w-0 space-y-1">
								<span id="owner-payment-alerts-label" class="block text-sm font-semibold">
									Email me membership payment alerts
								</span>
								<span
									id="owner-payment-alerts-desc"
									class="text-surface-300 block text-xs leading-relaxed"
								>
									Receive owner email notifications when member payments succeed, fail, or renew for
									{groupInfo?.name || 'this group'}.
								</span>
							</span>
							<span class="flex shrink-0 items-center gap-2 pt-0.5">
								<input
									type="checkbox"
									role="switch"
									aria-labelledby="owner-payment-alerts-label"
									aria-describedby="owner-payment-alerts-desc"
									aria-checked={ownerPaymentEmailsEnabled}
									checked={ownerPaymentEmailsEnabled}
									disabled={savingOwnerPaymentEmails}
									onchange={(event) => toggleOwnerPaymentEmails(event.currentTarget.checked)}
									data-testid="owner-payment-alerts-toggle"
								/>
								<span class="text-xs font-bold tracking-wide uppercase">
									{savingOwnerPaymentEmails
										? 'Saving…'
										: ownerPaymentEmailsEnabled
											? 'On'
											: 'Muted'}
								</span>
							</span>
						</label>
						{#if ownerPaymentEmailsNotice}
							<p class="text-success-300 mt-2 mb-0 text-xs font-semibold" role="status">
								{ownerPaymentEmailsNotice}
							</p>
						{/if}
						{#if ownerPaymentEmailsError}
							<p class="text-error-300 mt-2 mb-0 text-xs font-semibold" role="alert">
								{ownerPaymentEmailsError}
							</p>
						{/if}
					</div>
				{/if}
			</div>
		</section>

		<!-- Unified Save Footer (Single Primary Action on Program and Tiers) -->
		<div class="unified-save-bar" class:dirty={isProgramDirty}>
			<div class="unified-save-copy">
				<span class="font-bold tracking-wide uppercase">
					{isProgramDirty ? 'Unsaved setup changes' : 'Program and Tiers saved'}
				</span>
				<span class="text-surface-300 text-xs">
					{isProgramDirty
						? 'Saves program options, policy version, staged tiers, and custom questions atomically.'
						: 'Edit program rules, policy text, tiers, or custom questions above to enable saving.'}
				</span>
			</div>
			<button
				type="button"
				class="btn preset-filled-primary-500 px-4 py-4 whitespace-normal sm:px-7"
				disabled={!isProgramDirty || busy || savingProgram}
				onclick={saveProgramAndTiers}
				data-testid="save-program-and-tiers"
			>
				{#if savingProgram}
					<IconLoader class="h-4 w-4 shrink-0 motion-safe:animate-spin" />
					<span>Saving…</span>
				{:else}
					<IconSave class="h-4 w-4 shrink-0" />
					<span>Save Program and Tiers</span>
				{/if}
			</button>
		</div>
	</TabPanelShell>
</div>

<ConfirmDialog
	bind:open={confirmDialogOpen}
	title={confirmDialogConfig.title}
	description={confirmDialogConfig.description}
	details={confirmDialogConfig.details}
	warning={confirmDialogConfig.warning}
	confirmLabel={confirmDialogConfig.confirmLabel}
	busyLabel={confirmDialogConfig.busyLabel}
	cancelLabel={confirmDialogConfig.cancelLabel}
	tone={confirmDialogConfig.tone}
	{busy}
	returnFocusEl={confirmDialogConfig.returnFocusEl}
	onCancel={() => {
		confirmDialogOpen = false;
	}}
	onConfirm={confirmDialogConfig.onConfirm}
/>

<UnsavedNavigationDialog
	open={leaveConfirmOpen}
	title="Leave Membership Studio?"
	description="You have unsaved membership program changes. If you leave now, your edits will be lost."
	confirmLabel="Leave studio"
	cancelLabel="Stay in studio"
	onConfirm={unsavedNavigationGuard.confirmLeave}
	onCancel={unsavedNavigationGuard.cancelLeave}
/>

<style>
	.membership-manage {
		color-scheme: dark;
		color: var(--color-surface-50);
		--color-error-contrast-500: var(--color-surface-950);
		--card-bg: var(--color-surface-900);
		--card-border: var(--color-surface-800);
		--hover-bg: var(--color-surface-800);
		--active-bg: var(--color-surface-950);
		--active-border: var(--color-primary-500);
		--input-bg: var(--color-surface-950);
		--input-border: var(--color-surface-500);

		max-width: 72rem;
		margin: 0 auto;
		display: flex;
		flex-direction: column;
		gap: 1.25rem;
		padding-bottom: 2rem;
	}

	@media (min-width: 640px) {
		.membership-manage {
			gap: 1.5rem;
		}
	}

	.membership-manage :global(.btn[class*='preset-outlined-']) {
		border-width: 2px;
		color: var(--color-surface-50);
	}

	.view-header {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		background: var(--color-surface-950);
		border-bottom: 2px solid var(--card-border);
	}

	.membership-manage :global(.view-tabs) {
		display: inline-flex;
		flex-wrap: wrap;
		gap: 0;
	}

	.membership-manage :global(.view-tab) {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		min-height: 2.75rem;
		padding: 0.625rem 1rem;
		border-radius: 0;
		border: none;
		border-bottom: 4px solid transparent;
		background: transparent;
		color: var(--color-surface-300);
		font-size: 0.875rem;
		font-weight: 700;
		text-transform: uppercase;
		letter-spacing: 0.06em;
		cursor: pointer;
	}

	.membership-manage :global(.view-tab:hover) {
		color: var(--color-surface-50);
		background: var(--hover-bg);
	}

	.membership-manage :global(.view-tab.active) {
		color: var(--color-primary-500);
		border-bottom-color: var(--color-primary-500);
		background: var(--card-bg);
	}

	.tab-tag {
		font-size: 0.6875rem;
		font-weight: 700;
		padding: 0.125rem 0.45rem;
		border-radius: 0;
		background: var(--color-surface-800);
		color: var(--color-surface-200);
	}

	.tab-tag.warning {
		background: var(--color-warning-500);
		color: var(--color-surface-950);
	}

	.membership-manage :global(.view-panel) {
		display: flex;
		flex-direction: column;
		gap: 1.25rem;
	}

	/* Banners */
	.banner {
		border-radius: 0;
		padding: 1rem 1.25rem;
		background: var(--color-surface-900);
		border: 2px solid var(--card-border);
	}

	.banner.success {
		border-color: var(--color-success-500);
	}

	.banner.warning {
		border-color: var(--color-warning-500);
	}

	.banner.error {
		border-color: var(--color-error-500);
	}

	.banner-content {
		display: flex;
		align-items: center;
		gap: 0.75rem;
	}

	.stripe-connect-banner .banner-content {
		flex-wrap: wrap;
	}

	.stripe-connect-action {
		flex-shrink: 0;
	}

	@media (max-width: 639px) {
		.stripe-connect-banner .banner-content {
			align-items: flex-start;
		}

		.stripe-connect-action {
			width: 100%;
			justify-content: center;
		}
	}

	.banner-icon {
		flex-shrink: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		width: 2rem;
		height: 2rem;
		border-radius: 0;
	}

	.banner-icon.success {
		background: var(--color-success-500);
		color: var(--color-surface-950);
	}

	.banner-icon.error {
		background: var(--color-error-500);
		color: var(--color-surface-950);
	}

	.banner-icon.warning {
		background: var(--color-warning-500);
		color: var(--color-surface-950);
	}

	.banner-title {
		font-size: 0.875rem;
		font-weight: 700;
		line-height: 1.25;
	}

	.banner-subtitle {
		margin-top: 0.125rem;
		font-size: 0.75rem;
		color: var(--color-surface-300);
	}

	/* Stats Grid */
	.stats-grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		border-top: 2px solid var(--card-border);
		border-right: 2px solid var(--card-border);
	}

	@media (min-width: 640px) {
		.stats-grid {
			grid-template-columns: repeat(4, minmax(0, 1fr));
		}
	}

	.stat-card {
		background: var(--card-bg);
		border-bottom: 2px solid var(--card-border);
		border-left: 2px solid var(--card-border);
		border-radius: 0;
		padding: 1rem;
		text-align: left;
	}

	.stat-label {
		font-size: 0.6875rem;
		font-weight: 700;
		color: var(--color-surface-300);
		text-transform: uppercase;
		letter-spacing: 0.14em;
		margin-bottom: 0.25rem;
	}

	.stat-value {
		font-size: 1.75rem;
		font-weight: 800;
		line-height: 1.2;
		font-variant-numeric: tabular-nums;
	}

	.stat-value.success {
		color: var(--color-success-400);
	}

	.stat-value.warning {
		color: var(--color-warning-400);
	}

	/* Cards */
	.card {
		position: relative;
		background: var(--card-bg);
		border: 1px solid var(--card-border);
		border-radius: 0;
		overflow: hidden;
	}

	.card-accent {
		position: absolute;
		top: 0;
		left: 0;
		right: 0;
		height: 4px;
		background: var(--color-primary-500);
		pointer-events: none;
	}

	.card-accent.warning {
		background: var(--color-warning-500);
	}

	.card-accent.success {
		background: var(--color-success-500);
	}

	.card-body {
		padding: 1.25rem;
	}

	.card-description {
		font-size: 0.875rem;
		color: var(--color-surface-300);
		margin-bottom: 1rem;
	}

	.badge {
		font-size: 0.6875rem;
		font-weight: 700;
		padding: 0.2rem 0.5rem;
		border-radius: 0;
		text-transform: uppercase;
		letter-spacing: 0.06em;
		background: var(--color-surface-950);
		border: 1px solid var(--color-surface-600);
		color: var(--color-surface-200);
	}

	.badge.warning {
		background: var(--color-warning-500);
		border-color: var(--color-warning-500);
		color: var(--color-surface-950);
	}

	/* Roster Filters & Rows */
	.filters-row {
		display: flex;
		flex-wrap: wrap;
		gap: 0.75rem;
		margin-bottom: 1rem;
	}

	.search-input {
		position: relative;
		flex: 1;
		min-width: min(100%, 200px);
	}

	.search-input :global(.search-icon) {
		position: absolute;
		left: 0.875rem;
		top: 50%;
		transform: translateY(-50%);
		color: var(--color-surface-400);
		pointer-events: none;
	}

	.search-input input {
		width: 100%;
		padding: 0.625rem 0.875rem 0.625rem 2.5rem;
		font-size: 0.875rem;
		border-radius: 0;
		background: var(--input-bg);
		border: 2px solid var(--input-border);
		color: var(--color-surface-50);
	}

	.search-input input:focus {
		border-color: var(--color-primary-500);
	}

	.search-input input:focus:not(:focus-visible) {
		outline: none;
	}

	.search-input input:focus-visible {
		outline: 2px solid var(--color-primary-500);
		outline-offset: 2px;
	}

	.filters-row .select {
		min-width: min(100%, 140px);
		padding: 0.625rem 2rem 0.625rem 0.875rem;
		font-size: 0.875rem;
		border-radius: 0;
		background: var(--input-bg);
		border: 2px solid var(--input-border);
		color: var(--color-surface-50);
		cursor: pointer;
	}

	.select:focus {
		border-color: var(--color-primary-500);
	}

	.select:focus:not(:focus-visible) {
		outline: none;
	}

	.select:focus-visible {
		outline: 2px solid var(--color-primary-500);
		outline-offset: 2px;
	}

	.member-list,
	.application-list {
		display: flex;
		flex-direction: column;
		border-top: 2px solid var(--card-border);
	}

	.member-row,
	.application-row {
		border-bottom: 1px solid var(--card-border);
		border-left: 1px solid var(--card-border);
		border-right: 1px solid var(--card-border);
		border-radius: 0;
		background: var(--color-surface-950);
	}

	.member-row.expanded,
	.application-row.expanded {
		border-left: 4px solid var(--color-primary-500);
	}

	.member-row-header,
	.application-row-header {
		width: 100%;
		min-height: 3.25rem;
		display: flex;
		align-items: center;
		gap: 0.75rem;
		padding: 0.75rem 1rem;
		background: none;
		border: none;
		color: inherit;
		text-align: left;
		cursor: pointer;
	}

	.member-row-header:hover,
	.application-row-header:hover {
		background: var(--hover-bg);
	}

	.member-avatar,
	.member-avatar-fallback {
		width: 2.25rem;
		height: 2.25rem;
		border-radius: 0;
		flex-shrink: 0;
		object-fit: cover;
	}

	.member-avatar-fallback {
		display: flex;
		align-items: center;
		justify-content: center;
		font-size: 0.75rem;
		font-weight: 800;
		background: var(--color-secondary-500);
		color: var(--color-surface-50);
	}

	.member-info,
	.application-info {
		flex: 1;
		min-width: 0;
	}

	.member-name,
	.application-name {
		font-size: 0.9375rem;
		font-weight: 700;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.member-meta,
	.application-meta {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.375rem;
		min-width: 0;
		font-size: 0.75rem;
		color: var(--color-surface-300);
		margin-top: 0.125rem;
	}

	.application-email {
		min-width: 0;
		max-width: 100%;
		overflow-wrap: anywhere;
		color: var(--color-surface-200);
		font-weight: 500;
	}

	.tier-badge {
		font-size: 0.6875rem;
		font-weight: 700;
		padding: 0.125rem 0.375rem;
		background: var(--color-surface-900);
		border: 1px solid var(--color-surface-700);
		border-radius: 0;
	}

	.dot {
		opacity: 0.5;
	}

	.member-status,
	.application-status {
		flex-shrink: 0;
	}

	.status-badge {
		display: inline-flex;
		align-items: center;
		padding: 0.1875rem 0.5rem;
		border-radius: 0;
		font-size: 0.6875rem;
		font-weight: 800;
		text-transform: uppercase;
		letter-spacing: 0.06em;
		background: var(--color-surface-800);
		color: var(--color-surface-50);
	}

	.status-badge.success {
		background: var(--color-success-500);
		color: var(--color-surface-950);
	}

	.status-badge.warning {
		background: var(--color-warning-500);
		color: var(--color-surface-950);
	}

	.status-badge.error {
		background: var(--color-error-500);
		color: var(--color-surface-950);
	}

	:global(.chevron) {
		transition: transform 180ms ease;
		color: var(--color-surface-300);
		flex-shrink: 0;
	}

	:global(.chevron.rotate) {
		transform: rotate(180deg);
	}

	.member-details,
	.application-details {
		padding: 0.875rem 1rem 1rem;
		border-top: 1px solid var(--card-border);
		background: var(--color-surface-900);
		display: flex;
		flex-direction: column;
		gap: 0.875rem;
	}

	.details-grid {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(200px, 100%), 1fr));
		gap: 0.75rem;
		font-size: 0.8125rem;
	}

	.detail-item {
		display: inline-flex;
		align-items: center;
		gap: 0.375rem;
		min-width: 0;
		max-width: 100%;
	}

	.detail-item a {
		display: inline-flex;
		align-items: center;
		min-height: 2.75rem;
		min-width: 0;
		padding-block: 0.375rem;
		color: inherit;
		text-decoration: underline;
		overflow-wrap: anywhere;
	}

	.detail-label {
		color: var(--color-surface-300);
	}

	.status-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.625rem;
	}

	.action-label {
		font-size: 0.75rem;
		color: var(--color-surface-300);
	}

	.eyebrow-label {
		font-size: 0.6875rem;
		font-weight: 800;
		text-transform: uppercase;
		letter-spacing: 0.14em;
		color: var(--color-surface-300);
	}

	.application-answers-box,
	.reviewed-notes-box {
		padding: 0.75rem 0.875rem;
		background: var(--color-surface-950);
		border: 1px solid var(--card-border);
		border-radius: 0;
	}

	.answers-list {
		margin-top: 0.5rem;
		display: grid;
		gap: 0.625rem;
	}

	.answer-item {
		display: flex;
		flex-direction: column;
		gap: 0.15rem;
		padding-bottom: 0.5rem;
		border-bottom: 1px solid var(--card-border);
	}

	.answer-item:last-child {
		padding-bottom: 0;
		border-bottom: none;
	}

	.answer-question {
		font-size: 0.75rem;
		font-weight: 700;
		color: var(--color-surface-300);
	}

	.answer-value {
		font-size: 0.875rem;
		color: var(--color-surface-50);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}

	.empty-answer-text {
		margin-top: 0.375rem;
		font-size: 0.8125rem;
		color: var(--color-surface-300);
	}

	.application-review-form {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}

	.review-notes-textarea {
		width: 100%;
		padding: 0.625rem 0.875rem;
		font-size: 0.875rem;
		border-radius: 0;
		background: var(--input-bg);
		border: 2px solid var(--input-border);
		color: var(--color-surface-50);
		resize: vertical;
		font-family: inherit;
	}

	.review-notes-textarea:focus {
		border-color: var(--color-primary-500);
	}

	.review-notes-textarea:focus:not(:focus-visible) {
		outline: none;
	}

	.review-notes-textarea:focus-visible {
		outline: 2px solid var(--color-primary-500);
		outline-offset: 2px;
	}

	/* Manual Add Member Form */
	.manual-form {
		display: flex;
		flex-direction: column;
		gap: 0.875rem;
	}

	.form-row {
		display: grid;
		grid-template-columns: minmax(0, 2fr) minmax(0, 1.5fr);
		gap: 0.75rem;
	}

	.form-row.three-col {
		grid-template-columns: minmax(0, 1.5fr) minmax(0, 1fr) minmax(0, auto);
	}

	@media (max-width: 640px) {
		.form-row,
		.form-row.three-col {
			grid-template-columns: minmax(0, 1fr);
		}
	}

	.form-field {
		display: flex;
		flex-direction: column;
		gap: 0.375rem;
	}

	.form-field label,
	.setting-label {
		font-size: 0.75rem;
		font-weight: 700;
		text-transform: uppercase;
		letter-spacing: 0.14em;
		color: var(--color-surface-300);
	}

	.form-field input,
	.form-field select {
		padding: 0.625rem 0.875rem;
		font-size: 0.875rem;
		border-radius: 0;
		background: var(--input-bg);
		border: 2px solid var(--input-border);
		color: var(--color-surface-50);
	}

	.form-field input:focus,
	.form-field select:focus {
		border-color: var(--color-primary-500);
	}

	.form-field input:focus:not(:focus-visible),
	.form-field select:focus:not(:focus-visible) {
		outline: none;
	}

	.form-field input:focus-visible,
	.form-field select:focus-visible {
		outline: 2px solid var(--color-primary-500);
		outline-offset: 2px;
	}

	.submit-field {
		justify-content: flex-end;
	}

	.submit-label-spacer {
		height: 1.25rem;
	}

	@media (max-width: 640px) {
		.submit-label-spacer {
			display: none;
		}
	}

	.field-hint {
		font-size: 0.75rem;
		color: var(--color-surface-300);
	}

	.field-hint.success {
		color: var(--color-success-400);
	}

	.field-hint.warning {
		color: var(--color-warning-400);
	}

	.notes-callout {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		padding: 0.875rem 1rem;
		border-radius: 0;
		background: var(--color-surface-950);
		border: 2px solid var(--color-primary-500);
	}

	.reference-notes-box {
		white-space: pre-wrap;
		font-size: 0.875rem;
		line-height: 1.5;
		padding: 0.875rem 1rem;
		border-radius: 0;
		background: var(--input-bg);
		border: 2px solid var(--input-border);
	}

	/* Program Settings & Tiers */
	.settings-grid {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(200px, 100%), 1fr));
		gap: 1rem;
	}

	.setting-item {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.setting-item.full-width {
		grid-column: 1 / -1;
	}

	.setting-input,
	.setting-select,
	.tier-input {
		padding: 0.625rem 0.875rem;
		font-size: 0.875rem;
		border-radius: 0;
		background: var(--input-bg);
		border: 2px solid var(--input-border);
		color: var(--color-surface-50);
	}

	.setting-input:focus,
	.setting-select:focus,
	.tier-input:focus {
		border-color: var(--color-primary-500);
	}

	.setting-input:focus:not(:focus-visible),
	.setting-select:focus:not(:focus-visible),
	.tier-input:focus:not(:focus-visible) {
		outline: none;
	}

	.setting-input:focus-visible,
	.setting-select:focus-visible,
	.tier-input:focus-visible {
		outline: 2px solid var(--color-primary-500);
		outline-offset: 2px;
	}

	.setting-select {
		cursor: pointer;
	}

	.version-badge {
		display: inline-block;
		font-size: 0.6875rem;
		font-weight: 700;
		text-transform: uppercase;
		letter-spacing: 0.06em;
		padding: 0.2rem 0.5rem;
		background: var(--color-surface-950);
		border: 1px solid var(--color-surface-600);
		border-radius: 0;
	}

	.policy-textarea {
		width: 100%;
		padding: 0.75rem;
		font-size: 0.875rem;
		border-radius: 0;
		background: var(--input-bg);
		border: 2px solid var(--input-border);
		color: var(--color-surface-50);
		resize: vertical;
		min-height: 8rem;
		font-family: inherit;
	}

	.policy-textarea:focus {
		border-color: var(--color-primary-500);
	}

	.policy-textarea:focus:not(:focus-visible) {
		outline: none;
	}

	.policy-textarea:focus-visible {
		outline: 2px solid var(--color-primary-500);
		outline-offset: 2px;
	}

	@media (pointer: coarse) {
		.search-input input,
		.filters-row .select,
		.review-notes-textarea,
		.form-field input,
		.form-field select,
		.setting-input,
		.setting-select,
		.tier-input,
		.policy-textarea {
			font-size: max(16px, 1rem);
		}
	}

	.tier-list,
	.field-list {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
		margin-bottom: 1.5rem;
	}

	.tier-row,
	.field-editor-card {
		background: var(--color-surface-950);
		border-radius: 0;
		padding: 0.875rem;
		border: 1px solid var(--card-border);
	}

	.tier-fields {
		display: grid;
		grid-template-columns: minmax(0, 1.4fr) minmax(0, 1.8fr) minmax(0, 1.2fr);
		gap: 0.5rem;
		margin-bottom: 0.75rem;
	}

	.field-editor-grid {
		display: grid;
		grid-template-columns: minmax(0, 2fr) minmax(0, 1fr) minmax(6rem, 0.6fr);
		gap: 0.75rem;
		margin-bottom: 0.75rem;
	}

	@media (max-width: 640px) {
		.tier-fields,
		.field-editor-grid {
			grid-template-columns: minmax(0, 1fr);
		}
	}

	.tier-min-amount-row {
		display: flex;
		flex-direction: column;
		gap: 0.375rem;
		margin-bottom: 0.75rem;
	}

	.price-inputs {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(8rem, 100%), 1fr));
		gap: 0.5rem;
	}

	.price-field {
		display: grid;
		grid-template-columns: auto minmax(0, 1fr);
		align-content: start;
		align-items: center;
		background: var(--input-bg);
		border-radius: 0;
		border: 2px solid var(--input-border);
	}

	.price-field:focus-within {
		border-color: var(--color-primary-500);
	}

	.price-field:has(:focus-visible) {
		outline: 2px solid var(--color-primary-500);
		outline-offset: 2px;
	}

	.price-prefix {
		padding: 0.5rem;
		font-size: 0.875rem;
		color: var(--color-surface-300);
		border-right: 1px solid var(--input-border);
	}

	.tier-fields > .tier-input {
		min-width: 0;
	}

	.tier-input.price {
		border: none;
		background: transparent;
		border-radius: 0;
		padding: 0.5rem;
		min-width: 0;
	}

	.tier-input.price:focus,
	.tier-input.price:focus-visible {
		outline: none;
		box-shadow: none;
	}

	.price-error {
		grid-column: 1 / -1;
		margin: 0;
		padding: 0.25rem 0.5rem;
		font-size: 0.75rem;
		color: var(--color-error-400);
		overflow-wrap: anywhere;
	}

	.new-tier-form,
	.new-field-form {
		background: var(--color-surface-950);
		border-radius: 0;
		padding: 1rem;
		border: 2px solid var(--card-border);
	}

	.form-subtitle {
		font-size: 0.75rem;
		font-weight: 800;
		text-transform: uppercase;
		letter-spacing: 0.14em;
		margin-bottom: 0.75rem;
		color: var(--color-surface-200);
	}

	.checkbox-label {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		min-height: 2.25rem;
		font-size: 0.8125rem;
		cursor: pointer;
	}

	.checkbox-label input[type='checkbox'] {
		width: 1.125rem;
		height: 1.125rem;
		border-radius: 0;
		border: 2px solid var(--color-surface-500);
		background-color: var(--color-surface-950);
		accent-color: var(--color-secondary-500);
	}

	.checkbox-label input[type='checkbox']:checked {
		background-color: var(--color-secondary-500);
		border-color: var(--color-secondary-500);
	}

	.btn-text {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-width: 2.5rem;
		min-height: 2.5rem;
		background: transparent;
		border: 1px solid transparent;
		padding: 0.375rem;
		border-radius: 0;
		cursor: pointer;
		color: var(--color-surface-200);
	}

	@media (pointer: coarse) {
		.checkbox-label {
			min-height: 2.75rem;
		}

		.btn-text {
			min-width: 2.75rem;
			min-height: 2.75rem;
		}
	}

	.btn-text.danger:hover {
		color: var(--color-error-300);
		border-color: var(--color-error-500);
		background: var(--color-surface-900);
	}

	.empty-text {
		font-size: 0.875rem;
		color: var(--color-surface-300);
		padding: 0.5rem 0 1rem;
	}

	.quick-start {
		background: var(--color-surface-950);
		border: 2px solid var(--color-primary-500);
		border-radius: 0;
		padding: 1.25rem;
		margin-bottom: 1.5rem;
	}

	.quick-start-content {
		display: flex;
		align-items: flex-start;
		gap: 0.75rem;
		margin-bottom: 1rem;
	}

	.quick-start-icon {
		flex-shrink: 0;
		width: 2.5rem;
		height: 2.5rem;
		border-radius: 0;
		background: var(--color-primary-500);
		color: var(--color-surface-950);
		display: flex;
		align-items: center;
		justify-content: center;
	}

	.quick-start-title {
		font-size: 0.9375rem;
		font-weight: 700;
		margin-bottom: 0.25rem;
		color: var(--color-primary-400);
	}

	.quick-start-desc {
		font-size: 0.8125rem;
		color: var(--color-surface-300);
		line-height: 1.4;
	}

	.membership-manage
		:global(#membership-panel-program :is(input, select, textarea, button, a, summary)) {
		scroll-margin-bottom: 7rem;
	}

	.unified-save-bar {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		padding: 1rem 1.25rem;
		border-radius: 0;
		background: var(--card-bg);
		border: 2px solid var(--card-border);
	}

	.unified-save-bar :global(.btn) {
		max-width: 100%;
		min-width: 0;
		white-space: normal;
		text-align: center;
	}

	.unified-save-bar.dirty {
		position: sticky;
		bottom: 0;
		z-index: 30;
		background: var(--color-surface-950);
		border-color: var(--color-primary-500);
		padding-bottom: calc(1rem + env(safe-area-inset-bottom, 0px));
	}

	.unified-save-copy {
		display: flex;
		flex-direction: column;
		gap: 0.2rem;
		min-width: 0;
		flex: 1 1 14rem;
	}

	@media (max-width: 639px) {
		.unified-save-bar.dirty {
			gap: 0.5rem;
			padding: 0.625rem 1rem calc(0.625rem + env(safe-area-inset-bottom, 0px));
		}

		.unified-save-bar.dirty .unified-save-copy span:last-child {
			display: none;
		}

		.unified-save-bar :global(.btn) {
			padding-block: calc(0.75rem - 2px);
			padding-inline: calc(1rem - 2px);
		}

		.unified-save-bar.dirty :global(.btn) {
			width: 100%;
			justify-content: center;
		}
	}

	.empty-state {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		padding: 2.5rem 1.5rem;
		text-align: center;
	}

	.empty-icon {
		display: flex;
		align-items: center;
		justify-content: center;
		width: 3.5rem;
		height: 3.5rem;
		border-radius: 0;
		background: var(--color-surface-950);
		border: 2px solid var(--card-border);
		color: var(--color-surface-300);
		margin-bottom: 1rem;
	}

	.empty-title {
		font-size: 1rem;
		font-weight: 700;
		margin-bottom: 0.25rem;
	}

	.empty-subtitle {
		font-size: 0.8125rem;
		color: var(--color-surface-300);
	}
</style>
