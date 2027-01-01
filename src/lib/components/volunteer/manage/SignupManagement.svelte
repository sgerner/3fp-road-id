<script lang="ts">
	import IconAlertCircle from '@lucide/svelte/icons/circle-alert';
	import IconBell from '@lucide/svelte/icons/bell';
	import IconBellOff from '@lucide/svelte/icons/bell-off';
	import IconBrush from '@lucide/svelte/icons/brush-cleaning';
	import IconCheckCircle from '@lucide/svelte/icons/circle-check-big';
	import IconChevronDown from '@lucide/svelte/icons/chevron-down';
	import IconDownload from '@lucide/svelte/icons/download';
	import IconPrinter from '@lucide/svelte/icons/printer';
	import IconRefreshCw from '@lucide/svelte/icons/refresh-cw';
	import IconUserPlus from '@lucide/svelte/icons/user-plus';
	import IconUsers from '@lucide/svelte/icons/users';
	import IconX from '@lucide/svelte/icons/x';
	import { tick } from 'svelte';
	import { SvelteMap, SvelteSet } from 'svelte/reactivity';
	import { slide } from 'svelte/transition';
	import {
		applyEmailInputToAddVolunteerForm,
		applyProfileToAddVolunteerForm,
		countApprovedVolunteers,
		createAddVolunteerContactSources,
		hasManualProfileFieldConflicts,
		isRosterAssignmentStatus,
		matchesAssignmentStatusFilter,
		normalizeAssignmentStatus,
		updateAddVolunteerContactField,
		type AddVolunteerContactField,
		type AddVolunteerContactSources
	} from '#lib/volunteer/manage-utils.js';
	import ManageActionButton from './ManageActionButton.svelte';
	import ManageActionGrid from './ManageActionGrid.svelte';
	import ManageContactRow from './ManageContactRow.svelte';
	import ManageFilterToolbar, {
		type ToolbarFilterOption,
		type ToolbarPillOption,
		type ToolbarSelectFilter
	} from './ManageFilterToolbar.svelte';
	import ManageShiftHeader, { type ShiftHeaderBadge } from './ManageShiftHeader.svelte';
	import {
		buildVolunteerQuestionCsvColumns,
		buildVolunteerRosterCsv,
		resolveVolunteerResponseEntries,
		type VolunteerCustomQuestion,
		type VolunteerResponseRecord
	} from '#lib/volunteer/responses';

	type FilterOption = {
		value: string | number;
		label?: string;
	};

	type ShiftOptionRecord = {
		id: string;
		groupId?: string | number | null;
		opportunityId?: string | number | null;
		opportunityTitle?: string;
		optionLabel?: string;
		windowLabel?: string;
		startsAt?: string | null;
		timezone?: string | null;
		time_zone?: string | null;
		capacity?: number | null;
	};

	type SignupAssignmentRecord = {
		id: string | null;
		shiftId?: string | null;
		status: string;
		attended?: boolean;
		confirmedAt?: string | Date | null;
	};

	type VolunteerRecord = {
		id?: string;
		signupId?: string;
		name: string;
		email?: string;
		phone?: string;
		status: string;
		attended?: boolean;
		shiftIds?: string[];
		hasMultipleShifts?: boolean;
		emergencyContactName?: string;
		emergencyContactPhone?: string;
		signup?: {
			created_at?: string | Date | null;
			opportunity_id?: string | number | null;
		} | null;
		assignments?: SignupAssignmentRecord[];
		responses?: VolunteerResponseRecord[];
	};

	type ProfileRowInput = {
		id?: string | number | null;
		user_id?: string | number | null;
		email?: string | null;
		full_name?: string | null;
		phone?: string | null;
		emergency_contact_name?: string | null;
		emergency_contact_phone?: string | null;
	};

	type NormalizedProfile = {
		id: string | null;
		userId: string | null;
		email: string;
		name: string;
		phone: string;
		emergencyContactName: string;
		emergencyContactPhone: string;
	};

	type AddVolunteerPayload = {
		email: string;
		name: string;
		phone: string;
		emergencyContactName: string;
		emergencyContactPhone: string;
		shiftId: string;
		status: string;
		profileId: string | null;
		userId: string | null;
	};

	type StatusEmailFailureItem = {
		id: string;
		assignmentId?: string;
		revision?: number;
		shiftId?: string | null;
		volunteerName: string;
		volunteerEmail: string;
		status: string;
		shiftLabel?: string;
		error: string;
		retrying?: boolean;
	};

	type RosterEventRecord = {
		title?: string | null;
	};

	type Props = {
		volunteers?: VolunteerRecord[];
		allVolunteers?: VolunteerRecord[];
		customQuestions?: VolunteerCustomQuestion[];
		event?: RosterEventRecord;
		statusFilters?: FilterOption[];
		activityFilters?: FilterOption[];
		shiftFilters?: FilterOption[];
		shifts?: ShiftOptionRecord[];
		profiles?: ProfileRowInput[];
		eventId?: string | number | null;
		selectedStatus?: string;
		selectedActivity?: string;
		selectedShift?: string;
		searchTerm?: string;
		checkInMode?: boolean;
		sendStatusNotifications?: boolean;
		statusEmailFailures?: StatusEmailFailureItem[];
		onStatusChange?: (value: string) => void;
		onActivityChange?: (value: string) => void;
		onShiftChange?: (value: string) => void;
		onSearch?: (value: string) => void;
		onCheckInModeChange?: (enabled: boolean) => void;
		onSendStatusNotificationsChange?: (enabled: boolean) => void;
		onRetryStatusEmail?: (failureId: string) => void;
		onDismissStatusEmail?: (failureId: string) => void;
		onApprove?: (assignmentId: string) => void;
		onDecline?: (assignmentId: string) => void;
		onWaitlist?: (assignmentId: string) => void;
		onMoveShift?: (
			volunteerId: string,
			shiftId: string | null,
			assignmentId?: string | null
		) => void;
		onPresent?: (assignmentId: string, status: string | boolean) => void;
		onBulkPresent?: (assignmentIds: string[], status: string) => void;
		onAddVolunteer?: (payload: AddVolunteerPayload) => Promise<{
			ok?: boolean;
			error?: string;
			message?: string;
		}>;
	};

	let {
		volunteers = [],
		allVolunteers = undefined,
		customQuestions = [],
		event = {},
		statusFilters: _statusFilters = [],
		activityFilters = [],
		shiftFilters = [],
		shifts = [],
		profiles: _profiles = [],
		eventId = null,
		selectedStatus = 'all',
		selectedActivity = 'all',
		selectedShift = 'all',
		searchTerm = '',
		checkInMode = $bindable(false),
		sendStatusNotifications = $bindable(true),
		statusEmailFailures = [],
		onStatusChange = () => {},
		onActivityChange = () => {},
		onShiftChange = () => {},
		onSearch = () => {},
		onCheckInModeChange = undefined,
		onSendStatusNotificationsChange = undefined,
		onRetryStatusEmail = () => {},
		onDismissStatusEmail = () => {},
		onApprove = () => {},
		onDecline = () => {},
		onWaitlist = () => {},
		onMoveShift = () => {},
		onPresent = () => {},
		onBulkPresent = undefined,
		onAddVolunteer = async () => ({ ok: false, error: 'Not implemented' })
	}: Props = $props();

	const uid = $props.id();
	const sectionHeadingId = `${uid}-heading`;
	const addVolunteerDrawerId = `${uid}-add-volunteer`;

	const rosterSourceVolunteers = $derived(allVolunteers ?? volunteers);
	const shiftMap = $derived(new SvelteMap(shifts.map((shift) => [String(shift.id), shift])));
	const volunteerByIdMap = $derived.by(() => {
		const map = new SvelteMap<string, VolunteerRecord>();
		for (const v of rosterSourceVolunteers) {
			if (v?.id) {
				map.set(String(v.id), v);
			}
		}
		return map;
	});

	const hasMultipleShiftActivities = $derived.by(() => {
		const groups = new Set<string>();
		for (const shift of shifts) {
			const groupKey = String(
				shift?.groupId ?? shift?.opportunityId ?? shift?.opportunityTitle ?? ''
			);
			if (groupKey) groups.add(groupKey);
		}
		return groups.size > 1;
	});

	const statusOptions = [
		{ value: 'approved', label: 'Approved' },
		{ value: 'pending', label: 'Pending review' },
		{ value: 'waitlisted', label: 'Waitlisted' }
	];

	const statusPills: ToolbarPillOption[] = [
		{ value: 'all', label: 'All', tone: 'primary' },
		{ value: 'approved', label: 'Approved', tone: 'success' },
		{ value: 'pending', label: 'Pending', tone: 'warning' },
		{ value: 'waitlisted', label: 'Waitlisted', tone: 'surface' },
		{ value: 'no_show', label: 'No Show', tone: 'error' },
		{ value: 'declined', label: 'Declined', tone: 'error' },
		{ value: 'cancelled', label: 'Cancelled', tone: 'error' }
	];

	// ── Add volunteer form ────────────────────────────────────────────────────
	let selectedProfile = $state<NormalizedProfile | null>(null);
	let addForm = $state({
		email: '',
		name: '',
		phone: '',
		emergencyContactName: '',
		emergencyContactPhone: '',
		shiftActivityId: '',
		shiftId: '',
		status: 'approved'
	});
	let contactFieldSources = $state<AddVolunteerContactSources>(createAddVolunteerContactSources());
	const hasProfileFieldConflicts = $derived(
		hasManualProfileFieldConflicts(addForm, contactFieldSources, selectedProfile)
	);
	let addError = $state('');
	let addSuccess = $state('');
	let addLoading = $state(false);
	let addVolunteer = $state(false);
	let filterToolbarRef = $state<{ focusPrimaryControl?: () => boolean } | null>(null);
	let profileLookupLoading = $state(false);
	let profileLookupError = $state('');
	let profileLookupTimeout: ReturnType<typeof setTimeout> | null = null;
	let profileLookupRequestId = 0;
	let emailSuggestions = $state<NormalizedProfile[]>([]);
	let suggestionTimeout: ReturnType<typeof setTimeout> | null = null;

	const expandedRows = new SvelteSet<string>();

	function toggleRow(key: string) {
		if (expandedRows.has(key)) {
			expandedRows.delete(key);
		} else {
			expandedRows.add(key);
		}
	}

	function handleToggleCheckInMode() {
		const next = !checkInMode;
		checkInMode = next;
		onCheckInModeChange?.(next);
	}

	function handleToggleNotifications() {
		const next = !sendStatusNotifications;
		sendStatusNotifications = next;
		onSendStatusNotificationsChange?.(next);
	}

	function handlePresentChange(assignmentId: string | null, status: string) {
		if (!assignmentId) return;
		onPresent(assignmentId, status);
	}

	function handleMarkAllPresent(items: FlattenedSignupItem[]) {
		const assignmentIds = items
			.map((item) => item.assignment.id)
			.filter((id): id is string => Boolean(id));
		if (!assignmentIds.length) return;
		if (onBulkPresent) {
			onBulkPresent(assignmentIds, 'checked_in');
			return;
		}
		for (const id of assignmentIds) {
			onPresent(id, 'checked_in');
		}
	}

	const totalApprovedVolunteersCount = $derived(countApprovedVolunteers(rosterSourceVolunteers));

	type ShiftCoverageTotals = {
		approved: number;
		pending: number;
		waitlisted: number;
		checkedIn: number;
		noShow: number;
		rosterTotal: number;
	};

	const shiftTotalsMap = $derived.by(() => {
		const map = new SvelteMap<string, ShiftCoverageTotals>();
		for (const volunteer of rosterSourceVolunteers) {
			for (const assignment of volunteer?.assignments ?? []) {
				const shiftId = assignment?.shiftId ? String(assignment.shiftId) : '';
				if (!shiftId) continue;
				if (!map.has(shiftId)) {
					map.set(shiftId, {
						approved: 0,
						pending: 0,
						waitlisted: 0,
						checkedIn: 0,
						noShow: 0,
						rosterTotal: 0
					});
				}
				const bucket = map.get(shiftId);
				if (!bucket) continue;
				const normalized = normalizeAssignmentStatus(assignment.status);
				if (
					normalized === 'approved' ||
					normalized === 'checked_in' ||
					normalized === 'confirmed'
				) {
					bucket.approved += 1;
				} else if (normalized === 'waitlisted') {
					bucket.waitlisted += 1;
				} else if (normalized === 'pending' || normalized === 'registered') {
					bucket.pending += 1;
				}
				if (normalized === 'checked_in') {
					bucket.checkedIn += 1;
				}
				if (normalized === 'no_show') {
					bucket.noShow += 1;
				}
				if (isRosterAssignmentStatus(normalized)) {
					bucket.rosterTotal += 1;
				}
			}
		}
		return map;
	});

	function compareText(a: unknown, b: unknown): number {
		const textA = typeof a === 'string' ? a.trim() : String(a ?? '').trim();
		const textB = typeof b === 'string' ? b.trim() : String(b ?? '').trim();
		return textA.localeCompare(textB, undefined, { numeric: true, sensitivity: 'base' });
	}

	function getShiftStartTimestamp(shift: Partial<ShiftOptionRecord> | null | undefined): number {
		if (!shift?.startsAt) return 0;
		const ms = new Date(shift.startsAt).getTime();
		return Number.isNaN(ms) ? 0 : ms;
	}

	function compareShifts(
		a: Partial<ShiftOptionRecord> | null | undefined,
		b: Partial<ShiftOptionRecord> | null | undefined,
		shiftIdA?: string | null,
		shiftIdB?: string | null
	): number {
		const timeDiff = getShiftStartTimestamp(a) - getShiftStartTimestamp(b);
		if (timeDiff !== 0) return timeDiff;

		const activityDiff = compareText(a?.opportunityTitle ?? '', b?.opportunityTitle ?? '');
		if (activityDiff !== 0) return activityDiff;

		const labelDiff = compareText(
			a?.optionLabel ?? a?.windowLabel ?? '',
			b?.optionLabel ?? b?.windowLabel ?? ''
		);
		if (labelDiff !== 0) return labelDiff;

		return compareText(shiftIdA ?? a?.id ?? '', shiftIdB ?? b?.id ?? '');
	}

	function fillPercent(value = 0, capacity: number | null | undefined = null): number | null {
		if (!capacity || capacity <= 0) return null;
		return Math.min(100, Math.round((value / capacity) * 100));
	}

	type PrintableRosterGroup = {
		shift: Partial<ShiftOptionRecord> & { id: string };
		volunteers: {
			assignmentId: string | null;
			name: string;
			email: string;
			phone: string;
			emergencyContactName: string;
			emergencyContactPhone: string;
			status: string;
			responses?: VolunteerResponseRecord[];
		}[];
	};

	const allRosterGroups = $derived.by<PrintableRosterGroup[]>(() => {
		const map = new SvelteMap<string, PrintableRosterGroup>();
		for (const volunteer of rosterSourceVolunteers) {
			for (const assignment of volunteer?.assignments ?? []) {
				if (!isRosterAssignmentStatus(assignment?.status ?? '')) continue;
				const shiftId = assignment?.shiftId ? String(assignment.shiftId) : '';
				if (!shiftId) continue;
				if (!map.has(shiftId)) {
					const knownShift = shiftMap.get(shiftId) ?? {
						id: shiftId,
						opportunityTitle: 'Volunteer Shift',
						optionLabel: ''
					};
					map.set(shiftId, {
						shift: knownShift,
						volunteers: []
					});
				}
				map.get(shiftId)?.volunteers.push({
					assignmentId: assignment.id,
					name: volunteer.name ?? '',
					email: volunteer.email ?? '',
					phone: volunteer.phone ?? '',
					emergencyContactName: volunteer.emergencyContactName ?? '',
					emergencyContactPhone: volunteer.emergencyContactPhone ?? '',
					status: assignment.status ?? 'approved',
					responses: volunteer.responses
				});
			}
		}

		return Array.from(map.values()).sort((a, b) =>
			compareShifts(a.shift, b.shift, a.shift?.id, b.shift?.id)
		);
	});

	function formatPhoneNumber(value: string | null | undefined): string {
		if (!value) return '';
		const digits = String(value).replace(/\D/g, '');
		if (digits.length < 10) {
			return String(value).trim();
		}
		const tenDigits = digits.slice(-10);
		const area = tenDigits.slice(0, 3);
		const prefix = tenDigits.slice(3, 6);
		const line = tenDigits.slice(6);
		return `${area}-${prefix}-${line}`;
	}

	const orderedCustomQuestions = $derived(buildVolunteerQuestionCsvColumns(customQuestions));

	function exportCsv() {
		const csvBody = buildVolunteerRosterCsv(allRosterGroups, customQuestions);
		const blob = new Blob([csvBody], { type: 'text/csv;charset=utf-8;' });
		const url = URL.createObjectURL(blob);
		const link = document.createElement('a');
		link.setAttribute('href', url);
		link.setAttribute('download', 'approved_volunteers.csv');
		document.body.appendChild(link);
		link.click();
		document.body.removeChild(link);
		URL.revokeObjectURL(url);
	}

	function printRoster() {
		window.print();
	}

	const toolbarFilters = $derived.by<ToolbarSelectFilter[]>(() => {
		const list: ToolbarSelectFilter[] = [];

		if (activityFilters.length > 1) {
			const activityOpts: ToolbarFilterOption[] = [
				{ value: 'all', label: 'All activities' },
				...activityFilters.map((opt) => ({
					value: String(opt.value),
					label: String(opt.label ?? 'Activity')
				}))
			];
			list.push({
				id: 'activity',
				label: 'Activity',
				value: String(selectedActivity),
				options: activityOpts,
				onChange: onActivityChange
			});
		}

		if (shiftFilters.length > 0) {
			const shiftOpts: ToolbarFilterOption[] = [
				{ value: 'all', label: checkInMode ? 'All shifts' : 'All times' },
				...shiftFilters.map((opt) => ({
					value: String(opt.value),
					label: String(opt.label ?? 'Shift')
				}))
			];
			list.push({
				id: 'shift-time',
				label: checkInMode ? 'Active Shift' : 'Shift Time',
				value: String(selectedShift),
				options: shiftOpts,
				onChange: onShiftChange
			});
		} else if (shifts.length > 1) {
			const scopedShifts =
				selectedActivity === 'all'
					? shifts
					: shifts.filter(
							(s) => String(s.groupId ?? s.opportunityId ?? '') === String(selectedActivity)
						);
			if (scopedShifts.length > 0) {
				const shiftOpts: ToolbarFilterOption[] = [
					{ value: 'all', label: checkInMode ? 'All shifts' : 'All times' },
					...scopedShifts.map((s) => ({
						value: String(s.id),
						label:
							selectedActivity === 'all' && hasMultipleShiftActivities
								? `${s.opportunityTitle || 'Shift'} · ${s.optionLabel || s.windowLabel || 'Shift'}`
								: String(s.optionLabel || s.windowLabel || s.opportunityTitle || 'Shift')
					}))
				];
				list.push({
					id: 'shift-time',
					label: checkInMode ? 'Active Shift' : 'Shift Time',
					value: String(selectedShift),
					options: shiftOpts,
					onChange: onShiftChange
				});
			}
		}

		return list;
	});

	const activityLabelMap = $derived.by(() => {
		const map = new SvelteMap<string, string>();
		for (const option of activityFilters) {
			if (!option) continue;
			const rawValue = option.value;
			if (rawValue === undefined || rawValue === null) continue;
			const key = String(rawValue);
			if (!key) continue;
			map.set(key, option.label ?? 'Volunteer activity');
		}
		return map;
	});

	const shiftsByActivity = $derived.by(() => {
		const map = new SvelteMap<string, ShiftOptionRecord[]>();
		for (const shift of shifts) {
			if (!shift) continue;
			const rawActivityId = shift.groupId ?? shift.opportunityId ?? null;
			if (rawActivityId === null || rawActivityId === undefined) continue;
			const activityId = String(rawActivityId);
			if (!activityId) continue;
			if (!map.has(activityId)) {
				map.set(activityId, []);
			}
			map.get(activityId)?.push(shift);
		}

		for (const [, list] of map) {
			list.sort((a, b) => compareShifts(a, b, a?.id, b?.id));
		}

		return map;
	});

	const addActivityOptions = $derived.by(() => {
		const options: { value: string; label: string; shifts: ShiftOptionRecord[] }[] = [];
		const usedIds = new Set<string>();

		for (const option of activityFilters) {
			if (!option) continue;
			const rawValue = option.value;
			if (rawValue === undefined || rawValue === null) continue;
			const activityId = String(rawValue);
			if (!activityId) continue;
			const shiftList = shiftsByActivity.get(activityId) ?? [];
			if (!shiftList.length) continue;
			options.push({
				value: activityId,
				label: option.label ?? 'Volunteer activity',
				shifts: shiftList
			});
			usedIds.add(activityId);
		}

		for (const [activityId, shiftList] of shiftsByActivity) {
			if (!shiftList?.length || usedIds.has(activityId)) continue;
			const label =
				activityLabelMap.get(activityId) ?? shiftList[0]?.opportunityTitle ?? 'Volunteer activity';
			options.push({ value: activityId, label, shifts: shiftList });
		}

		return options;
	});

	const selectedAddActivity = $derived.by(
		() => addActivityOptions.find((option) => option.value === addForm.shiftActivityId) ?? null
	);

	const shiftTimeOptions = $derived.by(() => selectedAddActivity?.shifts ?? []);

	$effect(() => {
		const options = addActivityOptions;
		const currentActivityId = addForm.shiftActivityId;

		if (options.length === 1 && options[0]?.value !== currentActivityId) {
			const onlyOption = options[0];
			const onlyShiftId =
				onlyOption.shifts.length === 1 ? String(onlyOption.shifts[0]?.id ?? '') : '';
			addForm = {
				...addForm,
				shiftActivityId: onlyOption.value,
				shiftId: onlyShiftId
			};
			return;
		}

		const activeOption = options.find((option) => option.value === currentActivityId) ?? null;

		if (!activeOption) {
			if (currentActivityId || addForm.shiftId) {
				addForm = { ...addForm, shiftActivityId: '', shiftId: '' };
			}
			return;
		}

		const hasValidShift = activeOption.shifts.some((shift) => String(shift.id) === addForm.shiftId);
		if (!hasValidShift) {
			const defaultShiftId =
				activeOption.shifts.length === 1 ? String(activeOption.shifts[0]?.id ?? '') : '';
			if (addForm.shiftId !== defaultShiftId) {
				addForm = { ...addForm, shiftId: defaultShiftId };
			}
		}
	});

	async function fetchEmailSuggestions(term: string) {
		if (term.length < 2) {
			emailSuggestions = [];
			return;
		}
		try {
			const url = `/api/v1/volunteer-event-hosts?event_id=${encodeURIComponent(String(eventId || ''))}&lookup_email=${encodeURIComponent(term)}`;
			const response = await fetch(url);
			if (!response.ok) {
				emailSuggestions = [];
				return;
			}
			const result = await response.json();
			emailSuggestions = (result.data || [])
				.map(normalizeProfileRow)
				.filter((item: NormalizedProfile | null): item is NormalizedProfile => Boolean(item));
		} catch {
			emailSuggestions = [];
		}
	}

	function normalizeProfileRow(row: ProfileRowInput | null | undefined): NormalizedProfile | null {
		if (!row) return null;
		const email = String(row.email ?? '').trim();
		if (!email) return null;
		return {
			id: row.id ? String(row.id) : null,
			userId: row.user_id ? String(row.user_id) : null,
			email,
			name: row.full_name ?? '',
			phone: row.phone ?? '',
			emergencyContactName: row.emergency_contact_name ?? '',
			emergencyContactPhone: row.emergency_contact_phone ?? ''
		};
	}

	function clearProfileLookup() {
		if (profileLookupTimeout) {
			clearTimeout(profileLookupTimeout);
			profileLookupTimeout = null;
		}
		profileLookupLoading = false;
		profileLookupRequestId += 1;
	}

	async function lookupProfileByEmail(email: string) {
		const normalizedEmail = email.trim().toLowerCase();
		if (!normalizedEmail) return;
		const currentEmail = addForm.email.trim().toLowerCase();
		if (currentEmail !== normalizedEmail) return;
		profileLookupLoading = true;
		profileLookupError = '';
		const requestId = ++profileLookupRequestId;
		try {
			const url = `/api/v1/volunteer-event-hosts?event_id=${encodeURIComponent(String(eventId || ''))}&lookup_email=${encodeURIComponent(normalizedEmail)}`;
			const response = await fetch(url);
			if (requestId !== profileLookupRequestId) return;
			if (!response.ok) {
				const errorData = await response.json().catch(() => null);
				throw new Error(errorData?.error || response.statusText || 'Failed to fetch profile');
			}
			const result = await response.json();
			const profile = normalizeProfileRow(
				Array.isArray(result.data) ? result.data[0] : result.data
			);
			if (profile) {
				applyProfileToForm(profile);
			} else {
				selectedProfile = null;
			}
		} catch (error: unknown) {
			if (requestId === profileLookupRequestId) {
				profileLookupError =
					error instanceof Error ? error.message : 'Unable to look up volunteer profile.';
			}
		} finally {
			if (requestId === profileLookupRequestId) {
				profileLookupLoading = false;
			}
		}
	}

	function updateContactField(field: AddVolunteerContactField, value: string) {
		const next = updateAddVolunteerContactField(addForm, contactFieldSources, field, value);
		addForm = next.form;
		contactFieldSources = next.sources;
	}

	function applyProfileToForm(profile: NormalizedProfile, options?: { overwriteManual?: boolean }) {
		if (!profile) return;
		clearProfileLookup();
		selectedProfile = profile;
		const next = applyProfileToAddVolunteerForm(addForm, contactFieldSources, profile, options);
		addForm = next.form;
		contactFieldSources = next.sources;
		emailSuggestions = [];
		if (suggestionTimeout) clearTimeout(suggestionTimeout);
	}

	function handleEmailInput(value: string) {
		const next = applyEmailInputToAddVolunteerForm(
			addForm,
			contactFieldSources,
			selectedProfile,
			value
		);
		addForm = next.form;
		contactFieldSources = next.sources;
		if (next.matchedSelectedProfile) return;
		if (suggestionTimeout) clearTimeout(suggestionTimeout);
		selectedProfile = next.selectedProfile;
		clearProfileLookup();
		if (!next.email) {
			profileLookupError = '';
			emailSuggestions = [];
			return;
		}
		suggestionTimeout = setTimeout(() => {
			fetchEmailSuggestions(next.email);
		}, 250);
	}

	async function submitAddVolunteer(submitEvent?: SubmitEvent) {
		submitEvent?.preventDefault?.();
		addError = '';
		addSuccess = '';
		if (!addForm.email) {
			addError = 'Enter an email address to look up or create a volunteer.';
			return;
		}
		if (!addForm.shiftId) {
			addError = 'Choose a shift to assign the volunteer to.';
			return;
		}
		const currentStatus = addForm.status;
		const currentShiftActivityId = addForm.shiftActivityId;
		const currentShiftId = addForm.shiftId;
		addLoading = true;
		try {
			const payload = {
				email: addForm.email,
				name: addForm.name,
				phone: addForm.phone,
				emergencyContactName: addForm.emergencyContactName,
				emergencyContactPhone: addForm.emergencyContactPhone,
				shiftId: addForm.shiftId,
				status: addForm.status,
				profileId: selectedProfile?.id ?? null,
				userId: selectedProfile?.userId ?? null
			};
			const result = await onAddVolunteer(payload);
			if (!result?.ok) {
				throw new Error(result?.error || 'Unable to add volunteer.');
			}
			addSuccess = result?.message || 'Volunteer added to the shift.';
			selectedProfile = null;
			contactFieldSources = createAddVolunteerContactSources();
			addForm = {
				email: '',
				name: '',
				phone: '',
				emergencyContactName: '',
				emergencyContactPhone: '',
				shiftActivityId: currentShiftActivityId,
				shiftId: currentShiftId,
				status: currentStatus
			};
		} catch (error: unknown) {
			addError =
				error instanceof Error ? error.message : 'Unable to add volunteer. Please try again.';
		} finally {
			addLoading = false;
		}
	}

	function formatRelativeTime(date: Date | null): string {
		if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '—';
		const now = new Date();
		let diffInSeconds = Math.floor((now.getTime() - date.getTime()) / 1000);
		if (diffInSeconds < 0) diffInSeconds = 0;
		if (diffInSeconds < 10) return 'just now';
		const units = [
			{ limit: 60, divisor: 1, singular: 'sec', plural: 'sec' },
			{ limit: 3600, divisor: 60, singular: 'min', plural: 'min' },
			{ limit: 86400, divisor: 3600, singular: 'hr', plural: 'hrs' },
			{ limit: 604800, divisor: 86400, singular: 'day', plural: 'days' },
			{ limit: 2629800, divisor: 604800, singular: 'wk', plural: 'wks' },
			{ limit: 31557600, divisor: 2629800, singular: 'mo', plural: 'mos' },
			{ limit: Infinity, divisor: 31557600, singular: 'yr', plural: 'yrs' }
		];
		for (const unit of units) {
			if (diffInSeconds < unit.limit) {
				const value = Math.max(1, Math.floor(diffInSeconds / unit.divisor));
				const label = value === 1 ? unit.singular : unit.plural;
				return `${value} ${label} ago`;
			}
		}
		return '—';
	}

	function parseDateValue(value: unknown): Date | null {
		if (!value) return null;
		const date = value instanceof Date ? value : new Date(String(value));
		if (Number.isNaN(date.getTime())) return null;
		return date;
	}

	function formatExactDate(date: Date | null, timezone: string | null): string {
		if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
		try {
			const formatter = new Intl.DateTimeFormat(undefined, {
				dateStyle: 'medium',
				timeStyle: 'short',
				...(timezone ? { timeZone: timezone } : {})
			});
			return formatter.format(date);
		} catch {
			return date.toLocaleString();
		}
	}

	function buildConfirmationDisplay(confirmedAt: unknown, timezone: string | null) {
		const date = parseDateValue(confirmedAt);
		if (!date) return null;
		const relative = formatRelativeTime(date);
		return {
			date,
			timestamp: date.getTime(),
			relative: relative === '—' ? '' : relative,
			exact: formatExactDate(date, timezone)
		};
	}

	function buildSignupInfo(createdAt: unknown) {
		if (!createdAt) return { createdAt: null, timestamp: 0, relative: '—' };
		const parsed = new Date(String(createdAt));
		if (Number.isNaN(parsed.getTime())) return { createdAt, timestamp: 0, relative: '—' };
		return { createdAt, timestamp: parsed.getTime(), relative: formatRelativeTime(parsed) };
	}

	type FlattenedSignupItem = {
		key: string;
		volunteer: VolunteerRecord;
		assignment: SignupAssignmentRecord;
		shiftId: string | null;
		shiftDetails: Partial<ShiftOptionRecord>;
		hasMultipleShifts: boolean;
		otherAssignedShiftIds: Set<string>;
		signup: {
			createdAt: unknown;
			timestamp: number;
			relative: string;
		};
		confirmation: {
			date: Date;
			timestamp: number;
			relative: string;
			exact: string;
		} | null;
	};

	function assignmentMatchesToolbar(
		assignmentStatus: string,
		assignmentShiftId: string | null,
		shiftDetails: Partial<ShiftOptionRecord>
	): boolean {
		if (checkInMode) {
			if (!assignmentShiftId) return false;
			if (!isRosterAssignmentStatus(assignmentStatus)) return false;
		} else if (!matchesAssignmentStatusFilter(assignmentStatus, selectedStatus)) {
			return false;
		}

		if (selectedActivity !== 'all') {
			const groupId = shiftDetails?.groupId ?? shiftDetails?.opportunityId ?? null;
			if (groupId === null || String(groupId) !== String(selectedActivity)) {
				return false;
			}
		}

		if (selectedShift !== 'all') {
			if (!assignmentShiftId || String(assignmentShiftId) !== String(selectedShift)) {
				return false;
			}
		}

		return true;
	}

	const individualShifts = $derived.by<FlattenedSignupItem[]>(() => {
		const flattened: FlattenedSignupItem[] = [];
		const sourceList = checkInMode ? rosterSourceVolunteers : volunteers;
		const term = searchTerm.trim().toLowerCase();

		for (const volunteer of sourceList) {
			const matchesSearch = term
				? `${volunteer.name ?? ''} ${volunteer.email ?? ''} ${volunteer.phone ?? ''}`
						.toLowerCase()
						.includes(term)
				: true;
			if (!matchesSearch) continue;

			const signupInfo = buildSignupInfo(volunteer.signup?.created_at ?? null);
			const fullVolunteer =
				(volunteer.id ? volunteerByIdMap.get(String(volunteer.id)) : null) ?? volunteer;
			const fullAssignments = fullVolunteer.assignments ?? volunteer.assignments ?? [];
			const hasMultipleShifts =
				Boolean(volunteer.hasMultipleShifts) ||
				fullAssignments.length > 1 ||
				(fullVolunteer.shiftIds?.length ?? 0) > 1;

			const assignments = volunteer.assignments ?? [];
			if (assignments.length === 0) {
				if (checkInMode) continue;
				const fallbackShiftId = volunteer.shiftIds?.[0] ? String(volunteer.shiftIds[0]) : null;
				const fallbackDetails: Partial<ShiftOptionRecord> = fallbackShiftId
					? (shiftMap.get(fallbackShiftId) ?? {})
					: {};
				if (!assignmentMatchesToolbar(volunteer.status, fallbackShiftId, fallbackDetails)) {
					continue;
				}
				flattened.push({
					key: `${volunteer.id}-unassigned`,
					volunteer,
					assignment: { id: null, status: volunteer.status, attended: volunteer.attended },
					shiftId: null,
					shiftDetails: { optionLabel: 'Unassigned', windowLabel: 'No shift selected' },
					hasMultipleShifts: false,
					otherAssignedShiftIds: new Set<string>(),
					signup: signupInfo,
					confirmation: null
				});
			} else {
				for (const assignment of assignments) {
					const assignmentShiftId = assignment.shiftId ? String(assignment.shiftId) : null;
					const shiftDetails: Partial<ShiftOptionRecord> = assignmentShiftId
						? (shiftMap.get(assignmentShiftId) ?? {})
						: {};
					if (!assignmentMatchesToolbar(assignment.status, assignmentShiftId, shiftDetails)) {
						continue;
					}
					const otherAssignedShiftIds = new Set<string>();
					for (const sibling of fullAssignments) {
						if (sibling.id !== assignment.id && sibling.shiftId) {
							otherAssignedShiftIds.add(String(sibling.shiftId));
						}
					}
					flattened.push({
						key: `${volunteer.id}-${assignment.id}`,
						volunteer,
						assignment,
						shiftId: assignmentShiftId,
						shiftDetails,
						hasMultipleShifts,
						otherAssignedShiftIds,
						signup: signupInfo,
						confirmation: buildConfirmationDisplay(
							assignment.confirmedAt,
							shiftDetails?.timezone ?? shiftDetails?.time_zone ?? null
						)
					});
				}
			}
		}

		flattened.sort((a, b) => {
			const shiftDiff = compareShifts(a.shiftDetails, b.shiftDetails, a.shiftId, b.shiftId);
			if (shiftDiff !== 0) return shiftDiff;
			const createdAtA = a.signup?.timestamp ?? 0;
			const createdAtB = b.signup?.timestamp ?? 0;
			if (createdAtA !== createdAtB) return createdAtA - createdAtB;
			return compareText(a.assignment?.id ?? a.key, b.assignment?.id ?? b.key);
		});

		return flattened;
	});

	const visibleCheckInStats = $derived.by(() => {
		let total = 0;
		let checkedIn = 0;
		let noShow = 0;
		for (const item of individualShifts) {
			total += 1;
			const normalized = normalizeAssignmentStatus(item.assignment.status);
			if (normalized === 'checked_in') checkedIn += 1;
			if (normalized === 'no_show') noShow += 1;
		}
		return { total, checkedIn, noShow };
	});

	type ShiftGroupBlock = {
		key: string;
		shiftId: string | null;
		activityLabel: string;
		timeLabel: string;
		capacity: number | null;
		progressPercent: number | null;
		approvedCount: number;
		pendingCount: number;
		waitlistedCount: number;
		checkedInCount: number;
		noShowCount: number;
		rosterCount: number;
		items: FlattenedSignupItem[];
	};

	const groupedShiftBlocks = $derived.by<ShiftGroupBlock[]>(() => {
		const groupsByKey = new SvelteMap<string, ShiftGroupBlock>();

		const ensureLabel = (value: unknown, fallback: string) => {
			if (typeof value === 'string' && value.trim().length > 0) return value.trim();
			return fallback;
		};

		for (const item of individualShifts) {
			const activityLabel = ensureLabel(item.shiftDetails?.opportunityTitle, 'Unassigned shift');
			const timeLabel = ensureLabel(
				item.shiftDetails?.optionLabel ?? item.shiftDetails?.windowLabel,
				'No shift selected'
			);
			const groupKey = item.shiftId ? `shift:${item.shiftId}` : `${activityLabel}__${timeLabel}`;

			let group = groupsByKey.get(groupKey);
			if (!group) {
				const totals = item.shiftId ? shiftTotalsMap.get(item.shiftId) : undefined;
				const capacity = item.shiftDetails?.capacity ?? null;
				const approvedCount = totals?.approved ?? 0;
				group = {
					key: groupKey,
					shiftId: item.shiftId,
					activityLabel,
					timeLabel,
					capacity,
					progressPercent: fillPercent(approvedCount, capacity),
					approvedCount,
					pendingCount: totals?.pending ?? 0,
					waitlistedCount: totals?.waitlisted ?? 0,
					checkedInCount: totals?.checkedIn ?? 0,
					noShowCount: totals?.noShow ?? 0,
					rosterCount: totals?.rosterTotal ?? 0,
					items: []
				};
				groupsByKey.set(groupKey, group);
			}

			group.items.push(item);
		}

		return Array.from(groupsByKey.values());
	});

	function buildGroupHeaderBadges(group: ShiftGroupBlock): ShiftHeaderBadge[] {
		const badges: ShiftHeaderBadge[] = [];

		if (checkInMode) {
			badges.push({
				label: `${group.checkedInCount}/${group.rosterCount} checked in`,
				tone:
					group.checkedInCount === group.rosterCount && group.rosterCount > 0
						? 'success'
						: 'surface'
			});
			if (group.noShowCount > 0) {
				badges.push({
					label: `${group.noShowCount} no show`,
					tone: 'error'
				});
			}
			if (group.capacity && group.capacity > 0) {
				badges.push({
					label: `${group.capacity} cap`,
					tone: 'surface'
				});
			}
			return badges;
		}

		badges.push({
			label: `${group.approvedCount} approved`,
			tone: group.approvedCount > 0 ? 'success' : 'surface'
		});
		if (group.capacity && group.capacity > 0) {
			badges.push({
				label: `${group.capacity} cap`,
				tone: 'surface'
			});
		}
		if (group.pendingCount > 0) {
			badges.push({
				label: `${group.pendingCount} pending`,
				tone: 'warning'
			});
		}
		if (group.waitlistedCount > 0) {
			badges.push({
				label: `+${group.waitlistedCount} waitlisted`,
				tone: 'surface'
			});
		}
		if (group.checkedInCount > 0) {
			badges.push({
				label: `${group.checkedInCount} checked in`,
				tone: 'primary'
			});
		}
		return badges;
	}

	function statusBadgeClass(status: string): string {
		switch (normalizeAssignmentStatus(status)) {
			case 'approved':
			case 'checked_in':
			case 'confirmed':
				return 'border-success-500 bg-surface-950 text-success-300';
			case 'pending':
			case 'registered':
				return 'border-warning-500 bg-surface-950 text-warning-300';
			case 'waitlisted':
				return 'border-surface-400 bg-surface-950 text-surface-200';
			case 'declined':
			case 'cancelled':
			case 'no_show':
				return 'border-error-400 bg-surface-950 text-error-200';
			default:
				return 'border-surface-400 bg-surface-950 text-surface-200';
		}
	}

	function initialTileClass(status: string): string {
		switch (normalizeAssignmentStatus(status)) {
			case 'approved':
			case 'checked_in':
			case 'confirmed':
				return 'bg-success-500 text-surface-950';
			case 'pending':
			case 'registered':
				return 'bg-warning-500 text-surface-950';
			case 'waitlisted':
				return 'bg-surface-300 text-surface-950';
			case 'declined':
			case 'cancelled':
			case 'no_show':
				return 'bg-error-500 text-surface-950';
			default:
				return 'bg-primary-500 text-surface-950';
		}
	}

	function statusLabel(status: string): string {
		switch (normalizeAssignmentStatus(status)) {
			case 'checked_in':
				return 'Checked In';
			case 'no_show':
				return 'No Show';
			default:
				return (status || '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
		}
	}

	function formatShiftOptionText(shift: ShiftOptionRecord, isDuplicate: boolean): string {
		const base = hasMultipleShiftActivities
			? `${shift.opportunityTitle || 'Shift'} · ${shift.optionLabel || shift.windowLabel || 'Shift'}`
			: shift.optionLabel || shift.windowLabel || shift.opportunityTitle || 'Shift';
		return isDuplicate ? `${base} (Already assigned)` : base;
	}
</script>

<!-- ── Main unified Volunteers workspace ──────────────────────────────────── -->
<section
	aria-labelledby={sectionHeadingId}
	class="printable-roster border-tertiary-500 bg-surface-900 text-surface-50 flex w-full min-w-0 flex-col border-t-4 [color-scheme:dark]"
>
	<!-- ── Workspace Header & Roster / Notification Controls ───────────────── -->
	<div
		class="border-surface-800 flex w-full min-w-0 flex-col gap-4 border-b-2 p-4 sm:p-5 lg:flex-row lg:items-center lg:justify-between"
	>
		<div class="min-w-0 flex-1">
			<div class="flex flex-wrap items-center gap-2">
				<h2
					id={sectionHeadingId}
					class="text-surface-50! m-0 text-left! text-xl font-black uppercase"
				>
					{checkInMode ? 'Volunteer Check-In' : 'Volunteers'}
				</h2>
				<span
					class="bg-surface-800 text-surface-50 border-surface-500 inline-flex items-center gap-1.5 border px-2.5 py-1 text-xs font-black tracking-wide uppercase tabular-nums"
				>
					<IconUsers class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
					<span>{totalApprovedVolunteersCount} Approved</span>
				</span>
			</div>
			<p class="text-surface-300 m-0 mt-1 text-xs sm:text-sm">
				{checkInMode
					? 'One-handed check-in mode active — filter by shift and tap to record attendance.'
					: 'Approve signups, reassign shifts, and manage day-of attendance in one workspace.'}
			</p>
		</div>

		<div class="no-print grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap">
			<ManageActionButton
				label={sendStatusNotifications ? 'Emails: On' : 'Emails: Muted'}
				ariaLabel={sendStatusNotifications
					? 'Status notification emails enabled — click to mute'
					: 'Status notification emails muted — click to enable'}
				icon={sendStatusNotifications ? IconBell : IconBellOff}
				tone={sendStatusNotifications ? 'success' : 'surface'}
				variant={sendStatusNotifications ? 'filled' : 'outlined'}
				selected={sendStatusNotifications}
				fullWidth={true}
				class="sm:w-auto"
				onclick={handleToggleNotifications}
			/>
			<ManageActionButton
				label="Check-In"
				ariaLabel="Check-In mode"
				icon={IconCheckCircle}
				tone={checkInMode ? 'primary' : 'secondary'}
				variant="filled"
				selected={checkInMode}
				fullWidth={true}
				class="sm:w-auto"
				onclick={handleToggleCheckInMode}
			/>
			<ManageActionButton
				label="Export"
				ariaLabel="Export approved volunteers CSV"
				icon={IconDownload}
				tone="primary"
				variant="outlined"
				fullWidth={true}
				class="sm:w-auto"
				onclick={exportCsv}
			/>
			<ManageActionButton
				label="Print"
				ariaLabel="Print approved volunteer roster"
				icon={IconPrinter}
				tone="primary"
				variant="outlined"
				fullWidth={true}
				class="sm:w-auto"
				onclick={printRoster}
			/>
		</div>
	</div>

	<!-- ── Inline Status Email Retry Feedback ──────────────────────────────── -->
	{#if statusEmailFailures.length > 0}
		<div class="no-print border-surface-800 bg-surface-950 flex flex-col divide-y border-b-2">
			{#each statusEmailFailures as failure (failure.id)}
				<div
					class="border-l-error-500 flex flex-col gap-3 border-l-4 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
				>
					<div class="flex min-w-0 items-start gap-2.5">
						<IconAlertCircle class="text-error-400 mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
						<div class="min-w-0 text-xs" role="alert">
							<p class="text-surface-50 m-0 font-black">
								Status saved, but email to {failure.volunteerName} ({failure.volunteerEmail}) failed
							</p>
							<p class="text-surface-300 m-0 mt-0.5">
								{failure.error}
								{#if failure.shiftLabel}
									· {failure.shiftLabel}
								{/if}
							</p>
						</div>
					</div>
					<div class="flex shrink-0 flex-wrap items-center gap-2">
						<ManageActionButton
							label={failure.retrying ? 'Retrying…' : 'Retry Email'}
							ariaLabel={`Retry status email to ${failure.volunteerName}`}
							icon={IconRefreshCw}
							tone="primary"
							variant="filled"
							disabled={Boolean(failure.retrying)}
							onclick={() => onRetryStatusEmail(failure.id)}
						/>
						<ManageActionButton
							label="Dismiss"
							ariaLabel={`Dismiss email failure for ${failure.volunteerName}`}
							icon={IconX}
							tone="surface"
							variant="outlined"
							disabled={Boolean(failure.retrying)}
							onclick={() => onDismissStatusEmail(failure.id)}
						/>
					</div>
				</div>
			{/each}
		</div>
	{/if}

	<!-- ── Shared Filter Toolbar ───────────────────────────────────────────── -->
	{#if !checkInMode || allRosterGroups.length > 0}
		<ManageFilterToolbar
			bind:this={filterToolbarRef}
			pills={checkInMode ? [] : statusPills}
			selectedPill={selectedStatus}
			pillGroupLabel="Filter volunteer signups by status"
			onPillChange={checkInMode ? undefined : onStatusChange}
			filters={toolbarFilters}
			searchValue={searchTerm}
			searchLabel={checkInMode ? 'Search Volunteers' : 'Search Signups'}
			searchPlaceholder="Search name, email, phone…"
			{onSearch}
			sticky={checkInMode}
			hasActiveFilters={selectedActivity !== 'all' || selectedShift !== 'all'}
			class="no-print"
		>
			{#snippet compactSummary()}
				{#if checkInMode}
					<span
						class="bg-success-500 text-surface-950 inline-flex min-h-11 shrink-0 items-center px-2 text-xs font-black tracking-wide uppercase tabular-nums"
						title={`${visibleCheckInStats.checkedIn} of ${visibleCheckInStats.total} checked in`}
					>
						<span>{visibleCheckInStats.checkedIn}/{visibleCheckInStats.total}</span>
						<span class="sr-only"> checked in</span>
					</span>
				{/if}
			{/snippet}
			{#snippet drawerActions(closeDrawer)}
				{#if checkInMode}
					<div class="flex flex-col gap-2">
						<div
							class="flex flex-wrap items-center gap-2 text-xs font-black tracking-wide uppercase"
						>
							<span class="bg-success-500 text-surface-950 px-2.5 py-1 tabular-nums">
								{visibleCheckInStats.checkedIn} / {visibleCheckInStats.total} Checked In
							</span>
							{#if visibleCheckInStats.noShow > 0}
								<span class="bg-error-500 text-surface-950 px-2.5 py-1 tabular-nums">
									{visibleCheckInStats.noShow} No Show
								</span>
							{/if}
						</div>
						<ManageActionButton
							label="Show All"
							ariaLabel="Show all roster shifts and clear search"
							tone="surface"
							variant="outlined"
							fullWidth={true}
							onclick={() => {
								onActivityChange('all');
								onShiftChange('all');
								onSearch('');
								closeDrawer();
							}}
						/>
					</div>
				{/if}
			{/snippet}
			{#snippet actions()}
				{#if !checkInMode}
					<ManageActionButton
						label={addVolunteer ? 'Close Add' : 'Add Volunteer'}
						ariaLabel={addVolunteer
							? 'Close Add: hide manual volunteer signup form'
							: 'Add Volunteer: open manual volunteer signup form'}
						icon={IconUserPlus}
						tone={addVolunteer ? 'tertiary' : 'primary'}
						variant="filled"
						ariaExpanded={addVolunteer}
						ariaControls={addVolunteerDrawerId}
						fullWidth={true}
						class="sm:w-auto"
						onclick={() => (addVolunteer = !addVolunteer)}
					/>
				{/if}
			{/snippet}
			{#snippet summary()}
				{#if checkInMode}
					<div class="flex flex-wrap items-center gap-2 text-xs font-black tracking-wide uppercase">
						<span class="bg-success-500 text-surface-950 px-2.5 py-1 tabular-nums">
							{visibleCheckInStats.checkedIn} / {visibleCheckInStats.total} Checked In
						</span>
						{#if visibleCheckInStats.noShow > 0}
							<span class="bg-error-500 text-surface-950 px-2.5 py-1 tabular-nums">
								{visibleCheckInStats.noShow} No Show
							</span>
						{/if}
					</div>
					{#if selectedActivity !== 'all' || selectedShift !== 'all' || searchTerm.trim()}
						<ManageActionButton
							label="Show All"
							ariaLabel="Show all roster shifts and clear search"
							tone="surface"
							variant="outlined"
							onclick={async () => {
								onActivityChange('all');
								onShiftChange('all');
								onSearch('');
								await tick();
								filterToolbarRef?.focusPrimaryControl?.();
							}}
						/>
					{/if}
				{/if}
			{/snippet}
		</ManageFilterToolbar>
	{/if}

	<!-- ── Add volunteer drawer ─────────────────────────────────────────────── -->
	{#if addVolunteer && !checkInMode}
		<div
			id={addVolunteerDrawerId}
			class="no-print border-surface-800 bg-surface-950 border-b-2 px-4 py-4"
			transition:slide
		>
			<h3 class="text-surface-50! m-0 mb-3 text-left! text-sm font-black uppercase">
				Add a volunteer
			</h3>
			<form class="grid min-w-0 gap-3 md:grid-cols-2" onsubmit={submitAddVolunteer}>
				<div class="min-w-0 md:col-span-1">
					<label
						class="text-surface-300 mb-1 block text-xs font-bold tracking-[0.18em] uppercase"
						for="add-email"
					>
						Email *
					</label>
					<input
						id="add-email"
						type="email"
						class="border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 focus-visible:outline-primary-500 min-h-11 w-full min-w-0 rounded-none border-2 px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-offset-2"
						placeholder="volunteer@example.com"
						value={addForm.email}
						oninput={(e) => handleEmailInput(e.currentTarget.value)}
						onblur={() => lookupProfileByEmail(addForm.email)}
						required
					/>
					{#if emailSuggestions.length > 0 && addForm.email.trim() && (!selectedProfile || selectedProfile.email.toLowerCase() !== addForm.email
									.trim()
									.toLowerCase())}
						<div class="bg-surface-900 border-surface-700 mt-1 flex flex-col gap-1 border-2 p-1.5">
							{#each emailSuggestions as profile (profile.email)}
								<button
									type="button"
									class="hover:bg-primary-500 hover:text-surface-950 text-surface-50 flex min-h-11 w-full items-center justify-between gap-2 rounded-none px-3 py-2 text-left text-xs font-bold transition-colors"
									onclick={() => applyProfileToForm(profile)}
								>
									<span class="truncate">{profile.name || 'Unnamed'}</span>
									<span class="truncate opacity-80">{profile.email}</span>
								</button>
							{/each}
						</div>
					{/if}
					{#if profileLookupLoading}
						<p role="status" aria-live="polite" class="text-surface-300 m-0 mt-1 text-xs">
							Looking up profile…
						</p>
					{:else if profileLookupError}
						<p role="alert" class="text-error-200 m-0 mt-1 text-xs">{profileLookupError}</p>
					{/if}
				</div>

				<div class="min-w-0 md:col-span-1">
					<label
						class="text-surface-300 mb-1 block text-xs font-bold tracking-[0.18em] uppercase"
						for="add-name"
					>
						Full name
					</label>
					<input
						id="add-name"
						type="text"
						class="border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 focus-visible:outline-primary-500 min-h-11 w-full min-w-0 rounded-none border-2 px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-offset-2"
						placeholder="Alex Smith"
						value={addForm.name}
						oninput={(e) => updateContactField('name', e.currentTarget.value)}
					/>
				</div>

				<div class="min-w-0 md:col-span-1">
					<label
						class="text-surface-300 mb-1 block text-xs font-bold tracking-[0.18em] uppercase"
						for="add-shift-activity"
					>
						Activity
					</label>
					<select
						id="add-shift-activity"
						class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 min-h-11 w-full max-w-full min-w-0 truncate rounded-none border-2 px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-offset-2"
						value={addForm.shiftActivityId}
						onchange={(e) =>
							(addForm = { ...addForm, shiftActivityId: e.currentTarget.value, shiftId: '' })}
					>
						{#if addActivityOptions.length === 0}
							<option value="">No activities available</option>
						{:else}
							{#if addActivityOptions.length > 1}
								<option value="" disabled>Select activity</option>
							{/if}
							{#each addActivityOptions as option (option.value)}
								<option value={option.value}>{option.label}</option>
							{/each}
						{/if}
					</select>
				</div>

				<div class="min-w-0 md:col-span-1">
					<label
						class="text-surface-300 mb-1 block text-xs font-bold tracking-[0.18em] uppercase"
						for="add-shift-time"
					>
						Shift *
					</label>
					<select
						id="add-shift-time"
						class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 min-h-11 w-full max-w-full min-w-0 truncate rounded-none border-2 px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-offset-2"
						value={addForm.shiftId}
						onchange={(e) => (addForm = { ...addForm, shiftId: e.currentTarget.value })}
						required
					>
						{#if !addForm.shiftActivityId}
							<option value="">Pick activity first</option>
						{:else if !shiftTimeOptions.length}
							<option value="">No shifts available</option>
						{:else if shiftTimeOptions.length > 1}
							<option value="" disabled>Select shift time</option>
						{/if}
						{#each shiftTimeOptions as shift (shift.id)}
							<option value={shift.id}>{shift.optionLabel}</option>
						{/each}
					</select>
				</div>

				<div class="min-w-0 md:col-span-1">
					<label
						class="text-surface-300 mb-1 block text-xs font-bold tracking-[0.18em] uppercase"
						for="add-status"
					>
						Initial status
					</label>
					<select
						id="add-status"
						class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 min-h-11 w-full max-w-full min-w-0 truncate rounded-none border-2 px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-offset-2"
						value={addForm.status}
						onchange={(e) => (addForm = { ...addForm, status: e.currentTarget.value })}
					>
						{#each statusOptions as option (option.value)}
							<option value={option.value}>{option.label}</option>
						{/each}
					</select>
				</div>

				<div class="min-w-0 md:col-span-1">
					<label
						class="text-surface-300 mb-1 block text-xs font-bold tracking-[0.18em] uppercase"
						for="add-phone"
					>
						Phone (optional)
					</label>
					<input
						id="add-phone"
						type="tel"
						class="border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 focus-visible:outline-primary-500 min-h-11 w-full min-w-0 rounded-none border-2 px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-offset-2"
						placeholder="(555) 555-1234"
						value={addForm.phone}
						oninput={(e) => updateContactField('phone', e.currentTarget.value)}
					/>
				</div>

				{#if selectedProfile}
					<div
						class="bg-primary-500 text-surface-950 border-primary-500 flex flex-wrap items-center justify-between gap-2 border-2 px-3 py-2 text-xs font-bold md:col-span-2"
					>
						<div>
							<span>Existing profile:</span>
							<span class="ml-2">{selectedProfile.email}</span>
							{#if hasProfileFieldConflicts}
								<span class="ml-2 font-normal">(kept your manually entered contact details)</span>
							{/if}
						</div>
						{#if hasProfileFieldConflicts}
							<button
								type="button"
								class="border-surface-950 bg-surface-950 text-primary-500 hover:bg-surface-900 focus-visible:outline-surface-950 min-h-9 shrink-0 rounded-none border-2 px-3 py-1 text-xs font-black tracking-wide uppercase transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
								onclick={() =>
									selectedProfile && applyProfileToForm(selectedProfile, { overwriteManual: true })}
							>
								Use profile details
							</button>
						{/if}
					</div>
				{:else if addForm.email.trim() && !profileLookupLoading && !profileLookupError}
					<div
						class="bg-surface-900 border-surface-500 text-surface-200 border-2 px-3 py-2 text-xs md:col-span-2"
					>
						No existing profile found — a new signup contact will be recorded.
					</div>
				{/if}

				{#if addError}
					<div
						role="alert"
						class="bg-error-500 border-error-500 text-surface-950 border-2 px-3 py-2 text-xs font-black md:col-span-2"
					>
						{addError}
					</div>
				{/if}
				{#if addSuccess}
					<div
						role="status"
						class="bg-success-500 border-success-500 text-surface-950 border-2 px-3 py-2 text-xs font-black md:col-span-2"
					>
						{addSuccess}
					</div>
				{/if}

				<div class="flex justify-end md:col-span-2">
					<ManageActionButton
						type="submit"
						label={addLoading ? 'Adding…' : 'Add to shift'}
						tone="primary"
						variant="filled"
						disabled={addLoading}
						fullWidth={true}
						class="sm:w-auto sm:px-5"
					/>
				</div>
			</form>
		</div>
	{/if}

	<!-- ── Volunteer list ──────────────────────────────────────────────────── -->
	<div class="flex w-full min-w-0 flex-col">
		{#if checkInMode && allRosterGroups.length === 0}
			<div class="flex flex-col items-center gap-3 px-4 py-10 text-center" transition:slide>
				<p class="text-surface-300 m-0 text-sm">No approved volunteers yet.</p>
				{#if rosterSourceVolunteers.length > 0}
					<ManageActionButton
						label="Review Signups"
						ariaLabel="Exit Check-In mode and review pending signups"
						tone="primary"
						variant="filled"
						onclick={handleToggleCheckInMode}
					/>
				{/if}
			</div>
		{:else if !groupedShiftBlocks.length}
			<div class="text-surface-300 px-4 py-10 text-center text-sm" transition:slide>
				{checkInMode
					? 'No approved volunteers match the selected shift or search query.'
					: 'No volunteers match the selected filters.'}
			</div>
		{:else}
			{#each groupedShiftBlocks as group, groupIdx (group.key)}
				<ManageShiftHeader
					headingLevel="h3"
					eyebrow={group.activityLabel}
					title={group.timeLabel}
					badges={buildGroupHeaderBadges(group)}
					progressPercent={group.progressPercent}
					showUncappedBar={Boolean(group.shiftId)}
					class="border-t-primary-500 border-t-2"
				>
					{#snippet actions()}
						{#if checkInMode}
							<ManageActionButton
								label="Check In All"
								ariaLabel={`Check in all volunteers for ${group.activityLabel} ${group.timeLabel}`.trim()}
								tone="secondary"
								variant="filled"
								fullWidth={true}
								class="sm:w-auto"
								onclick={() => handleMarkAllPresent(group.items)}
							/>
						{/if}
					{/snippet}
				</ManageShiftHeader>

				<!-- Volunteer rows -->
				{#each group.items as item, itemIdx (item.key)}
					{@const isExpanded = expandedRows.has(item.key)}
					{@const detailsId = `${uid}-volunteer-details-${groupIdx}-${itemIdx}`}
					{@const moveSelectId = `${uid}-move-shift-${groupIdx}-${itemIdx}`}
					{@const volunteerLabel = item.volunteer.name || 'volunteer'}
					{@const normalizedRowStatus = normalizeAssignmentStatus(item.assignment.status)}
					{@const volunteerResponses = resolveVolunteerResponseEntries(
						item.volunteer.responses,
						customQuestions
					)}
					{@const hasContactDetails = Boolean(
						item.volunteer.email ||
						item.volunteer.phone ||
						item.volunteer.emergencyContactName ||
						item.volunteer.emergencyContactPhone
					)}
					{@const shiftContextLabel =
						item.shiftDetails.optionLabel ||
						(item.hasMultipleShifts && group.timeLabel ? group.timeLabel : '')}
					{@const detailsSrSuffix = shiftContextLabel
						? `, ${shiftContextLabel} — ${isExpanded ? 'hide' : 'show'} contact details`
						: ` — ${isExpanded ? 'hide' : 'show'} contact details`}
					{@const canApprove =
						normalizedRowStatus !== 'approved' &&
						normalizedRowStatus !== 'checked_in' &&
						normalizedRowStatus !== 'confirmed'}
					{@const canWaitlist =
						normalizedRowStatus !== 'waitlisted' &&
						normalizedRowStatus !== 'cancelled' &&
						normalizedRowStatus !== 'checked_in' &&
						normalizedRowStatus !== 'no_show'}
					{@const canDecline =
						normalizedRowStatus !== 'declined' && normalizedRowStatus !== 'no_show'}
					{@const canCheckInNormal =
						normalizedRowStatus === 'approved' ||
						normalizedRowStatus === 'confirmed' ||
						normalizedRowStatus === 'no_show'}
					{@const canResetAttendanceNormal =
						normalizedRowStatus === 'checked_in' || normalizedRowStatus === 'no_show'}
					{@const canNoShowNormal = normalizedRowStatus === 'checked_in'}
					{@const canReassignShift =
						!checkInMode &&
						Boolean(item.volunteer.id) &&
						(shifts.length > 1 || (!item.shiftId && shifts.length >= 1))}
					{@const hasNormalActions =
						Boolean(item.assignment.id) &&
						(canApprove ||
							canWaitlist ||
							canDecline ||
							canCheckInNormal ||
							canResetAttendanceNormal ||
							canNoShowNormal)}
					<div
						class="border-surface-800 bg-surface-900 flex w-full min-w-0 flex-col border-b last:border-b-0"
						transition:slide
					>
						<div
							class="flex w-full min-w-0 flex-col gap-3 px-3 py-3 sm:px-4 lg:flex-row lg:items-center lg:justify-between"
						>
							<!-- Accessible row details disclosure button (no nested buttons) -->
							<button
								type="button"
								aria-expanded={isExpanded}
								aria-controls={isExpanded ? detailsId : undefined}
								onclick={() => toggleRow(item.key)}
								class="hover:bg-surface-800 focus-visible:outline-primary-500 flex min-h-[44px] min-w-[44px] flex-1 items-center justify-between gap-3 px-2 py-1.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2"
							>
								<span class="flex min-w-0 flex-1 items-start gap-2.5">
									<span
										aria-hidden="true"
										class={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-none text-xs font-black ${initialTileClass(item.assignment.status)}`}
									>
										{(item.volunteer.name || '?')[0].toUpperCase()}
									</span>
									<span class="min-w-0 flex-1">
										<span class="flex flex-wrap items-center gap-1.5">
											{#if item.volunteer.name}
												<span class="text-surface-50 text-sm font-black break-words">
													{item.volunteer.name}
												</span>
											{:else}
												<span class="sr-only">{volunteerLabel}</span>
											{/if}
											{#if item.hasMultipleShifts}
												<span
													class="border-secondary-300 bg-surface-950 text-surface-50 border px-1.5 py-0.5 text-[10px] font-black tracking-wide uppercase"
												>
													Multi-shift
												</span>
											{/if}
											{#if item.confirmation}
												<span
													class="text-success-300 inline-flex items-center gap-1 text-[10px] font-bold uppercase"
													title={item.confirmation.exact
														? `Confirmed ${item.confirmation.exact}`
														: 'Confirmed'}
												>
													<IconCheckCircle class="h-3 w-3" aria-hidden="true" />
													Confirmed
												</span>
											{/if}
										</span>
										<span class="mt-1 flex flex-wrap items-center gap-2 text-xs">
											<span
												class={`inline-flex border px-2 py-0.5 text-[11px] font-black tracking-wide uppercase ${statusBadgeClass(item.assignment.status)}`}
											>
												{statusLabel(item.assignment.status)}
											</span>
											{#if item.shiftDetails.optionLabel}
												<span class="text-surface-300 lg:hidden">
													{item.shiftDetails.optionLabel}
												</span>
											{/if}
											{#if item.signup?.relative && item.signup.relative !== '—'}
												<span class="text-surface-300">{item.signup.relative}</span>
											{/if}
											{#if volunteerResponses.length > 0}
												<span
													class="border-primary-500 bg-surface-950 text-primary-500 inline-flex border px-1.5 py-0.5 text-[10px] font-black tracking-wide uppercase"
												>
													{volunteerResponses.length}
													{volunteerResponses.length === 1 ? 'answer' : 'answers'}
												</span>
											{/if}
										</span>
										<span class="sr-only">{detailsSrSuffix}</span>
									</span>
								</span>
								<IconChevronDown
									class={`text-surface-300 h-4 w-4 shrink-0 transition-transform ${
										isExpanded ? 'rotate-180' : ''
									}`}
									aria-hidden="true"
								/>
							</button>

							{#if checkInMode && item.assignment.id}
								<ManageActionGrid
									columns={3}
									ariaLabel={`Attendance controls for ${item.volunteer.name}`}
									class="no-print lg:w-auto"
								>
									<ManageActionButton
										label="Check In"
										ariaLabel={`Check In ${item.volunteer.name}`}
										tone="success"
										variant={normalizedRowStatus === 'checked_in' ? 'filled' : 'outlined'}
										selected={normalizedRowStatus === 'checked_in'}
										fullWidth={true}
										class="lg:w-auto"
										onclick={() => handlePresentChange(item.assignment.id, 'checked_in')}
									/>
									<ManageActionButton
										label="No Show"
										ariaLabel={`No Show ${item.volunteer.name}`}
										tone="error"
										variant={normalizedRowStatus === 'no_show' ? 'filled' : 'outlined'}
										selected={normalizedRowStatus === 'no_show'}
										fullWidth={true}
										class="lg:w-auto"
										onclick={() => handlePresentChange(item.assignment.id, 'no_show')}
									/>
									<ManageActionButton
										label="Reset"
										ariaLabel={`Reset attendance for ${item.volunteer.name}`}
										icon={IconBrush}
										tone="warning"
										variant="outlined"
										fullWidth={true}
										class="lg:w-auto"
										onclick={() => handlePresentChange(item.assignment.id, 'approved')}
									/>
								</ManageActionGrid>
							{:else if !checkInMode && (canReassignShift || hasNormalActions)}
								<div
									class="no-print flex w-full min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center lg:w-auto lg:justify-end"
								>
									{#if canReassignShift}
										<div class="flex min-w-0 items-center sm:w-auto">
											<label class="sr-only" for={moveSelectId}>
												Reassign shift for {item.volunteer.name}
											</label>
											<select
												id={moveSelectId}
												aria-label={`Reassign shift for ${item.volunteer.name}`}
												value={item.shiftId ?? ''}
												onchange={(e) =>
													onMoveShift(
														String(item.volunteer.id),
														e.currentTarget.value || null,
														item.assignment.id
													)}
												class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 min-h-11 w-full max-w-full min-w-0 truncate rounded-none border-2 py-2 pr-7 pl-2.5 text-xs font-bold focus-visible:outline-2 focus-visible:outline-offset-2 sm:w-56"
											>
												{#if !item.shiftId}
													<option value="">Unassigned — pick shift</option>
												{/if}
												{#each shifts as shiftOption (shiftOption.id)}
													{@const duplicateShift = item.otherAssignedShiftIds.has(
														String(shiftOption.id)
													)}
													<option value={String(shiftOption.id)} disabled={duplicateShift}>
														{formatShiftOptionText(shiftOption, duplicateShift)}
													</option>
												{/each}
												{#if item.shiftId}
													<option value="">Remove from shift</option>
												{/if}
											</select>
										</div>
									{/if}

									{#if hasNormalActions}
										<ManageActionGrid
											columns={3}
											ariaLabel={`Signup actions for ${item.volunteer.name}`}
											class="sm:w-auto"
										>
											{#if canApprove}
												<ManageActionButton
													label="Approve"
													ariaLabel={`Approve ${item.volunteer.name}`}
													tone="success"
													variant="filled"
													fullWidth={true}
													class="lg:w-auto"
													onclick={() => onApprove(String(item.assignment.id))}
												/>
											{/if}
											{#if canCheckInNormal}
												<ManageActionButton
													label="Check In"
													ariaLabel={`Check In ${item.volunteer.name}`}
													tone="primary"
													variant="outlined"
													fullWidth={true}
													class="lg:w-auto"
													onclick={() => handlePresentChange(item.assignment.id, 'checked_in')}
												/>
											{/if}
											{#if canNoShowNormal}
												<ManageActionButton
													label="No Show"
													ariaLabel={`No Show ${item.volunteer.name}`}
													tone="error"
													variant="outlined"
													fullWidth={true}
													class="lg:w-auto"
													onclick={() => handlePresentChange(item.assignment.id, 'no_show')}
												/>
											{/if}
											{#if canResetAttendanceNormal}
												<ManageActionButton
													label="Reset"
													ariaLabel={`Reset attendance for ${item.volunteer.name}`}
													icon={IconBrush}
													tone="warning"
													variant="outlined"
													fullWidth={true}
													class="lg:w-auto"
													onclick={() => handlePresentChange(item.assignment.id, 'approved')}
												/>
											{/if}
											{#if canWaitlist}
												<ManageActionButton
													label="Waitlist"
													ariaLabel={`Waitlist ${item.volunteer.name}`}
													tone="surface"
													variant="outlined"
													fullWidth={true}
													class="lg:w-auto"
													onclick={() => onWaitlist(String(item.assignment.id))}
												/>
											{/if}
											{#if canDecline}
												<ManageActionButton
													label="Decline"
													ariaLabel={`Decline ${item.volunteer.name}`}
													tone="error"
													variant="outlined"
													fullWidth={true}
													class="lg:w-auto"
													onclick={() => onDecline(String(item.assignment.id))}
												/>
											{/if}
										</ManageActionGrid>
									{/if}
								</div>
							{/if}
						</div>

						<!-- Expanded Contact & Emergency Details -->
						{#if isExpanded}
							<div
								id={detailsId}
								class="no-print border-surface-800 bg-surface-950 border-t px-3 py-3 sm:px-4"
								transition:slide
							>
								{#if hasContactDetails || volunteerResponses.length > 0}
									<div class="flex w-full min-w-0 flex-col gap-3">
										{#if hasContactDetails}
											<ManageContactRow
												name={item.volunteer.name}
												email={item.volunteer.email}
												phone={item.volunteer.phone}
												emergencyContactName={item.volunteer.emergencyContactName}
												emergencyContactPhone={item.volunteer.emergencyContactPhone}
												collapsibleEmergency={false}
											/>
										{/if}
										{#if volunteerResponses.length > 0}
											<div
												class="border-primary-500 bg-surface-900 flex min-w-0 flex-col gap-2 rounded-none border-l-4 p-3"
											>
												<span
													class="text-primary-500 text-xs font-bold tracking-[0.18em] uppercase"
												>
													Signup Responses
												</span>
												<dl class="m-0 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
													{#each volunteerResponses as entry (entry.key)}
														<div class="min-w-0">
															<dt
																class="text-surface-300 text-[11px] font-bold tracking-wide break-words uppercase"
															>
																{entry.label}
															</dt>
															<dd
																class="text-surface-50 m-0 mt-0.5 text-sm font-medium break-words whitespace-pre-line"
															>
																{entry.value}
															</dd>
														</div>
													{/each}
												</dl>
											</div>
										{/if}
									</div>
								{:else}
									<p class="text-surface-300 m-0 text-xs">No contact details provided.</p>
								{/if}
							</div>
						{/if}
					</div>
				{/each}
			{/each}
		{/if}
	</div>
</section>

<!-- ── Printable Roster Sheet ────────────────────────────────────────────── -->
<div class="printable-roster-table">
	<h1>{event?.title ?? 'Event'} Volunteers</h1>
	<table>
		<caption class="sr-only">{event?.title ?? 'Event'} volunteer roster</caption>
		<thead>
			<tr>
				<th scope="col">Shift</th>
				<th scope="col">Name</th>
				<th scope="col">Phone</th>
				<th scope="col">Emergency Contact</th>
				{#if orderedCustomQuestions.questions.length > 0}
					<th scope="col">Responses</th>
				{/if}
				<th scope="col">Check In</th>
			</tr>
		</thead>
		<tbody>
			{#each allRosterGroups as group (group.shift.id)}
				{#each group.volunteers as v (v.assignmentId ?? `${group.shift.id}-${v.email}-${v.name}`)}
					{@const printResponses = resolveVolunteerResponseEntries(v.responses, customQuestions)}
					<tr>
						<td>
							{group.shift?.opportunityTitle ?? ''} | {group.shift?.optionLabel ??
								group.shift?.windowLabel ??
								''}
						</td>
						<td>{v.name}</td>
						<td>{formatPhoneNumber(v.phone) || v.phone || ''}</td>
						<td>
							{v.emergencyContactName}{v.emergencyContactName || v.emergencyContactPhone
								? ' @ '
								: ''}{formatPhoneNumber(v.emergencyContactPhone) || v.emergencyContactPhone || ''}
						</td>
						{#if orderedCustomQuestions.questions.length > 0}
							<td>
								{printResponses.map((entry) => `${entry.label}: ${entry.value}`).join(' • ')}
							</td>
						{/if}
						<td>{normalizeAssignmentStatus(v.status) === 'checked_in' ? '✓' : '__________'}</td>
					</tr>
				{/each}
			{/each}
		</tbody>
	</table>
</div>

<style>
	.printable-roster-table {
		display: none;
	}

	@media print {
		:global(body *) {
			visibility: hidden;
		}
		:global(.app-shell header),
		:global(.app-shell aside),
		.printable-roster,
		.no-print {
			display: none !important;
		}
		.printable-roster-table,
		.printable-roster-table * {
			visibility: visible !important;
		}
		.printable-roster-table {
			display: block !important;
			position: absolute;
			left: 0;
			top: 0;
			width: 100%;
			padding: 1rem;
			background: #ffffff !important;
			color: #000000 !important;
		}
		h1 {
			font-size: 1.5rem;
			margin-bottom: 1rem;
			color: #000000 !important;
		}
		table {
			width: 100%;
			border-collapse: collapse;
			font-size: 0.9rem;
			color: #000000 !important;
		}
		th,
		td {
			padding: 0.5rem;
			text-align: left;
			border-bottom: 1px solid #000 !important;
			color: #000000 !important;
		}
		th {
			background-color: #f2f2f2 !important;
		}
		table tr {
			border-bottom: 1px solid #000 !important;
		}
	}
</style>
