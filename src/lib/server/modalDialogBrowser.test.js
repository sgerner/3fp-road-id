import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

/** @type {{ origin: string, close: () => Promise<void> } | null} */
let modalHarness = null;
/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;

async function startModalViteHarness() {
	const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), '3fp-modal-dialog-vite-'));
	const virtualModules = {
		'virtual:ShareHarness.svelte': `
			<script>
				import ShareButton from '#lib/components/ui/ShareButton.svelte';
				let mounted = $state(true);
				if (typeof window !== 'undefined') {
					window.__UNMOUNT_SHARE = () => {
						mounted = false;
					};
				}
			</script>

			<div class="min-h-[2400px] bg-surface-950 p-6 text-surface-50">
				<header class="mx-auto max-w-xl space-y-4">
					<p class="text-xs tracking-widest uppercase opacity-60">3 Feet Please</p>
					<h1 class="text-2xl font-bold">Ghost Bikes</h1>
					<p class="text-sm opacity-80">
						Scrollable article fixture to verify dialog scroll lock and backdrop dismissal.
					</p>
					{#if mounted}
						<ShareButton
							title="Ghost Bikes"
							text="Memorial bicycles honoring riders lost on our streets."
							url="https://3fp.org/learn/ghost-bikes?ref=test#top"
							kind="article"
						/>
					{/if}
				</header>
			</div>
		`,
		'virtual:CalendarDayOverflowHarness.svelte': `
			<script>
				import CalendarDayOverflow from '#lib/components/calendar/CalendarDayOverflow.svelte';
				let mounted = $state(true);
				const items = [
					{
						href: '/ride/morning-tempo',
						time: '6:30 AM',
						timezoneBadge: 'MST',
						title: 'Morning Tempo Roll'
					},
					{
						href: '/ride/canal-social',
						time: '8:00 AM',
						timezoneBadge: 'MST',
						title: 'Canal Social Pace'
					},
					{
						href: '/ride/south-mountain',
						time: '9:15 AM',
						timezoneBadge: '',
						title: 'South Mountain Climb'
					},
					{
						href: '/ride/coffee-loop',
						time: '10:30 AM',
						timezoneBadge: 'MST',
						title: 'Midtown Coffee Loop'
					},
					{
						href: '/ride/evening-recovery',
						time: '5:45 PM',
						timezoneBadge: 'MST',
						title: 'Evening Recovery Spin'
					}
				];
				if (typeof window !== 'undefined') {
					window.__UNMOUNT_CALENDAR_OVERFLOW = () => {
						mounted = false;
					};
				}
			</script>

			<div class="min-h-[2400px] bg-surface-950 p-6 text-surface-50">
				<main class="mx-auto max-w-xl space-y-4 pt-32">
					<p class="text-xs tracking-widest uppercase opacity-60">3 Feet Please</p>
					<h1 class="text-2xl font-bold">December 2026 Ride Calendar</h1>
					<p class="text-sm opacity-80">
						Scrollable calendar fixture to verify overflow dialog scroll lock, backdrop dismissal,
						focus restoration, and coarse-pointer trigger sizing.
					</p>
					<div class="border-surface-800 bg-surface-900 flex flex-col gap-1 border p-3">
						<span class="text-xs font-bold">Saturday, Dec 12</span>
						{#if mounted}
							<CalendarDayOverflow
								dateLabel="Saturday, Dec 12"
								itemLabel="rides"
								hiddenCount={2}
								{items}
							/>
						{/if}
					</div>
				</main>
			</div>
		`,
		'virtual:ArtworkHarness.svelte': `
			<script>
				import { onDestroy } from 'svelte';
				import ArtworkStudioModal from '#lib/components/ai/ArtworkStudioModal.svelte';
				import { acquireDocumentScrollLock } from '#lib/components/ui/modalDialog.js';

				let mounted = $state(true);
				let studioOpen = $state(false);
				let stackedMode = $state(false);
				let candidates = $state([]);
				let parentDialogEl = $state(null);
				let releaseParentLock = null;

				function openParentModal() {
					if (!releaseParentLock) {
						releaseParentLock = acquireDocumentScrollLock();
					}
					parentDialogEl?.showModal();
				}

				function closeParentModal() {
					if (parentDialogEl?.open) {
						parentDialogEl.close();
					}
					releaseParentLock?.();
					releaseParentLock = null;
				}

				onDestroy(() => {
					releaseParentLock?.();
					releaseParentLock = null;
				});

				if (typeof window !== 'undefined') {
					window.__UNMOUNT_ARTWORK = () => {
						mounted = false;
					};
				}
			</script>

			<div class="min-h-[2400px] bg-surface-950 p-6 text-surface-50">
				<main class="mx-auto max-w-xl space-y-4">
					<h1 class="text-2xl font-bold">Cover Artwork Harness</h1>
					<div class="flex flex-wrap gap-3">
						<button
							id="open-standalone-studio"
							type="button"
							class="btn preset-filled-primary-500"
							onclick={() => {
								stackedMode = false;
								studioOpen = true;
							}}
						>
							Open standalone studio
						</button>
						<button
							id="open-parent-modal"
							type="button"
							class="btn preset-tonal-surface"
							onclick={openParentModal}
						>
							Open parent modal
						</button>
					</div>

					<dialog
						bind:this={parentDialogEl}
						id="parent-modal-dialog"
						onclose={() => {
							releaseParentLock?.();
							releaseParentLock = null;
						}}
						style="margin: auto; padding: 1.25rem; background: var(--color-surface-900); color: var(--color-surface-50); border: 1px solid var(--color-surface-700);"
					>
						<div class="space-y-3">
							<h2 class="m-0 text-base font-bold">Parent modal</h2>
							<div class="flex gap-2">
								<button
									id="open-stacked-studio"
									type="button"
									class="btn preset-filled-primary-500"
									onclick={() => {
										stackedMode = true;
										studioOpen = true;
									}}
								>
									Open stacked studio
								</button>
								<button
									id="close-parent-modal"
									type="button"
									class="btn preset-tonal-surface"
									onclick={closeParentModal}
								>
									Close parent
								</button>
							</div>
						</div>
					</dialog>

					{#if mounted}
						<ArtworkStudioModal
							bind:open={studioOpen}
							bind:candidates
							target="group"
							storageBucket="group-covers"
							stacked={stackedMode}
							buildContext={() => ({ name: 'Tempe Sunset Riders', location: 'Tempe, AZ' })}
						/>
					{/if}
				</main>
			</div>
		`,
		'virtual:ConfirmHarness.svelte': `
			<script>
				import { onDestroy } from 'svelte';
				import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';
				import { acquireDocumentScrollLock } from '#lib/components/ui/modalDialog.js';

				let mounted = $state(true);
				let confirmOpen = $state(false);
				let confirmCount = $state(0);
				let cancelCount = $state(0);
				let pendingMode = $state(false);
				/** @type {(() => void) | null} */
				let resolvePending = null;
				/** @type {HTMLDialogElement | null} */
				let parentDialogEl = $state(null);
				/** @type {(() => void) | null} */
				let releaseParentLock = null;

				function openParentModal() {
					if (!releaseParentLock) {
						releaseParentLock = acquireDocumentScrollLock();
					}
					parentDialogEl?.showModal();
				}

				function closeParentModal() {
					if (parentDialogEl?.open) {
						parentDialogEl.close();
					}
					releaseParentLock?.();
					releaseParentLock = null;
				}

				async function handleConfirm() {
					confirmCount += 1;
					if (pendingMode) {
						await new Promise((resolve) => {
							resolvePending = () => resolve(undefined);
						});
					}
				}

				onDestroy(() => {
					releaseParentLock?.();
					releaseParentLock = null;
				});

				if (typeof window !== 'undefined') {
					window.__CONFIRM_STATE = () => ({
						confirmOpen,
						confirmCount,
						cancelCount
					});
					window.__RESOLVE_CONFIRM = () => {
						const fn = resolvePending;
						resolvePending = null;
						fn?.();
					};
					window.__UNMOUNT_CONFIRM = () => {
						mounted = false;
					};
				}
			</script>

			<div class="min-h-[2400px] bg-surface-950 p-6 text-surface-50">
				<main class="mx-auto max-w-xl space-y-4">
					<h1 class="text-2xl font-bold">Confirm Dialog Harness</h1>
					<div class="flex flex-wrap gap-3">
						<button
							id="open-confirm-sync"
							type="button"
							class="btn preset-filled-error-500"
							onclick={() => {
								pendingMode = false;
								confirmOpen = true;
							}}
						>
							Open confirm
						</button>
						<button
							id="open-confirm-async"
							type="button"
							class="btn preset-filled-primary-500"
							onclick={() => {
								pendingMode = true;
								confirmOpen = true;
							}}
						>
							Open async confirm
						</button>
						<button
							id="open-confirm-parent"
							type="button"
							class="btn preset-tonal-surface"
							onclick={openParentModal}
						>
							Open parent dialog
						</button>
					</div>

					<dialog
						bind:this={parentDialogEl}
						id="confirm-parent-dialog"
						onclose={() => {
							releaseParentLock?.();
							releaseParentLock = null;
						}}
						style="margin: auto; padding: 1.25rem; background: var(--color-surface-900); color: var(--color-surface-50); border: 1px solid var(--color-surface-700);"
					>
						<div class="space-y-3">
							<h2 class="m-0 text-base font-bold">Parent composer dialog</h2>
							<div class="flex gap-2">
								<button
									id="open-stacked-confirm"
									type="button"
									class="btn preset-filled-primary-500"
									onclick={() => {
										pendingMode = false;
										confirmOpen = true;
									}}
								>
									Publish now
								</button>
								<button
									id="close-confirm-parent"
									type="button"
									class="btn preset-tonal-surface"
									onclick={closeParentModal}
								>
									Close parent
								</button>
							</div>
						</div>
					</dialog>

					{#if mounted}
						<ConfirmDialog
							bind:open={confirmOpen}
							title="Delete post permanently?"
							description="This permanently removes the post and cannot be undone."
							details={[
								{ label: 'Networks', value: 'Facebook, Instagram' },
								{ label: 'Caption', value: 'Saturday morning community ride' }
							]}
							warning="Deleted posts cannot be recovered."
							confirmLabel="Delete Post"
							busyLabel="Deleting…"
							tone="danger"
							onConfirm={handleConfirm}
							onCancel={() => {
								cancelCount += 1;
							}}
						/>
					{/if}
				</main>
			</div>
		`,
		'virtual:VolunteerShiftsHarness.svelte': `
			<script>
				import VolunteerShiftsPage from '/src/routes/volunteer/shifts/+page.svelte';

				let mounted = $state(true);
				let cancelled = $state(false);
				let canUncancelAfter = $state(true);
				let pendingGate = null;

				const pageData = $derived({
					user: { id: 'user-1', email: 'alex@example.com' },
					feedback: null,
					highlightedShiftId: null,
					notice: null,
					confirmWindowHours: 48,
					upcomingEvents: [
						{
							event: {
								id: 'ev-1',
								slug: 'tempe-rodeo',
								title: 'Tempe Bike Rodeo',
								timezone: 'America/Phoenix',
								event_start: '2099-06-01T15:00:00.000Z',
								event_end: '2099-06-01T19:00:00.000Z',
								location_name: 'Tempe Beach Park'
							},
							opportunities: [],
							assignments: [
								{
									id: 'asg-42',
									opportunity: { id: 'opp-1', title: 'Course Marshal' },
									shift: {
										id: 'sh-1',
										starts_at: '2099-06-01T15:00:00.000Z',
										ends_at: '2099-06-01T17:00:00.000Z',
										timezone: 'America/Phoenix'
									},
									assignment: {
										id: 'asg-42',
										status: cancelled ? 'cancelled' : 'approved',
										confirmed_at: null,
										cancelled_at: cancelled ? '2099-05-01T12:00:00.000Z' : null
									},
									canConfirm: !cancelled,
									canCancel: !cancelled,
									canUncancel: cancelled && canUncancelAfter,
									canReschedule: false,
									confirmBlockedReason: null
								}
							]
						}
					],
					pastEvents: []
				});

				if (typeof window !== 'undefined') {
					window.__SHIFTS_SET_CAN_UNCANCEL = (value) => {
						canUncancelAfter = Boolean(value);
					};
					window.__SHIFTS_RESET = () => {
						cancelled = false;
					};
					window.__SHIFTS_ENHANCE_GATE = () =>
						new Promise((resolve) => {
							pendingGate = () => resolve(undefined);
						});
					window.__SHIFTS_RESOLVE_CANCEL = () => {
						cancelled = true;
						const fn = pendingGate;
						pendingGate = null;
						fn?.();
					};
					window.__UNMOUNT_SHIFTS = () => {
						mounted = false;
					};
				}
			</script>

			<div class="min-h-[2400px] bg-surface-950 p-4 text-surface-50">
				{#if mounted}
					<VolunteerShiftsPage data={pageData} form={null} />
				{/if}
			</div>
		`,
		'virtual:VolunteerHostedHarness.svelte': `
			<script>
				import VolunteerHostedPage from '/src/routes/volunteer/hosted/+page.svelte';

				let mounted = $state(true);
				const pageData = {
					hostedEvents: [
						{
							id: 'up-1',
							slug: 'upcoming-rodeo',
							title: 'Upcoming Rodeo',
							status: 'published',
							event_start: '2099-06-01T15:00:00.000Z',
							event_end: '2099-06-01T19:00:00.000Z',
							hostGroup: { id: 'g1', slug: 'tb', name: 'Bike Tempe' }
						},
						{
							id: 'dr-1',
							slug: 'draft-clinic-one',
							title: 'Draft Clinic One',
							status: 'draft',
							event_start: '2099-06-05T15:00:00.000Z',
							event_end: '2099-06-05T18:00:00.000Z',
							hostGroup: null
						},
						{
							id: 'dr-2',
							slug: 'draft-clinic-two',
							title: 'Draft Clinic Two',
							status: 'draft',
							event_start: '2099-06-08T15:00:00.000Z',
							event_end: '2099-06-08T18:00:00.000Z',
							hostGroup: null
						}
					]
				};

				if (typeof window !== 'undefined') {
					window.__UNMOUNT_HOSTED = () => {
						mounted = false;
					};
				}
			</script>

			<div class="min-h-[2400px] bg-surface-950 p-4 text-surface-50">
				{#if mounted}
					<VolunteerHostedPage data={pageData} />
				{/if}
			</div>
		`,
		'virtual:VolunteerEditHarness.svelte': `
			<script>
				import VolunteerEditPage from '/src/routes/volunteer/[slug]/edit/+page.svelte';

				let mounted = $state(true);
				const pageData = {
					currentUser: { id: 'host-1', email: 'host@example.com' },
					eventTypes: [{ slug: 'outreach', event_type: 'Outreach', description: 'Community outreach' }],
					hostGroups: [],
					activeSponsorshipRequest: null,
					event: {
						id: 'ev-pub-1',
						slug: 'live-rodeo',
						title: 'Live Bike Rodeo',
						summary: 'Published volunteer event',
						status: 'published',
						event_type_slug: 'outreach',
						event_start: '2099-06-01T15:00:00.000Z',
						event_end: '2099-06-01T19:00:00.000Z',
						timezone: 'America/Phoenix',
						location_name: 'Tempe Beach Park'
					},
					opportunities: [
						{
							id: 'opp-live-1',
							title: 'Course Marshal',
							opportunity_type: 'general',
							shifts: [
								{
									id: 'shift-live-1',
									starts_at: '2099-06-01T15:00:00.000Z',
									ends_at: '2099-06-01T17:00:00.000Z',
									timezone: 'America/Phoenix'
								}
							]
						}
					],
					customQuestions: [],
					eventEmails: []
				};

				if (typeof window !== 'undefined') {
					window.__UNMOUNT_EDIT = () => {
						mounted = false;
					};
				}
			</script>

			<div class="min-h-[2400px] bg-surface-950 p-4 text-surface-50">
				{#if mounted}
					<VolunteerEditPage data={pageData} />
				{/if}
			</div>
		`,
		'virtual:StubVolunteerEventForm.svelte': `
			<script>
				let {
					opportunities = [],
					saving = false,
					onRemoveOpportunity = () => {},
					onSaveChanges = () => {}
				} = $props();
				let showSaveBtn = $state(true);
				if (typeof window !== 'undefined') {
					window.__EDIT_HIDE_SAVE_BTN = (hide) => {
						showSaveBtn = !hide;
					};
				}
			</script>

			<div class="space-y-4">
				{#each opportunities as opp (opp.id)}
					<button
						id="remove-live-role-btn"
						type="button"
						class="btn preset-tonal-surface"
						onclick={() => onRemoveOpportunity(opp.id)}
					>
						Remove role {opp.title}
					</button>
				{/each}
				{#if showSaveBtn}
					<button
						id="save-live-changes-btn"
						type="button"
						class="btn preset-filled-primary-500"
						disabled={saving}
						onclick={() => onSaveChanges()}
					>
						Save changes
					</button>
				{/if}
			</div>
		`,
		'virtual:app-forms': `
			export function enhance(formEl, submitFn) {
				async function onSubmit(event) {
					event.preventDefault();
					const formData = new FormData(formEl);
					const resultHandler = submitFn?.({
						formElement: formEl,
						action: formEl.action,
						formData,
						cancel() {}
					});
					if (typeof window !== 'undefined' && typeof window.__SHIFTS_ENHANCE_GATE === 'function') {
						await window.__SHIFTS_ENHANCE_GATE();
					}
					let result = { type: 'success', status: 200, data: {} };
					if (typeof window !== 'undefined' && typeof window.__CUSTOM_ENHANCE_HANDLER === 'function') {
						const customResult = await window.__CUSTOM_ENHANCE_HANDLER({
							action: formEl.getAttribute('action') || formEl.action,
							formData
						});
						if (customResult) {
							result = customResult;
						}
					}
					if (typeof resultHandler === 'function') {
						await resultHandler({
							result,
							async update() {}
						});
					}
				}
				formEl.addEventListener('submit', onSubmit);
				return {
					destroy() {
						formEl.removeEventListener('submit', onSubmit);
					}
				};
			}
		`,
		'virtual:app-navigation': `
			import { onDestroy } from 'svelte';

			const beforeNavigateHandlers = new Set();
			let currentIndex = 0;
			let currentUrl = typeof window !== 'undefined' ? window.location.href : 'http://127.0.0.1/';
			let seedingHistory = false;
			let ignoringPopstateCount = 0;

			function dispatchBeforeNavigate({ type, delta = null, toHref }) {
				let cancelled = false;
				const navigation = {
					type,
					delta,
					shallow: false,
					willUnload: false,
					from: { url: new URL(currentUrl) },
					to: toHref ? { url: new URL(toHref, window.location.origin) } : null,
					cancel() {
						cancelled = true;
					}
				};
				for (const fn of beforeNavigateHandlers) {
					fn(navigation);
				}
				return cancelled;
			}

			if (typeof window !== 'undefined') {
				window.__NAV_GOTO_CALLS = [];
				window.__NAV_POPSTATE_EVENTS = [];
				window.__SEED_NAV_HISTORY = async (entries, activeIndex) => {
					seedingHistory = true;
					try {
						window.history.replaceState({ __navIdx: 0 }, '', entries[0]);
						for (let i = 1; i < entries.length; i += 1) {
							window.history.pushState({ __navIdx: i }, '', entries[i]);
						}
						const deltaToActive = activeIndex - (entries.length - 1);
						if (deltaToActive !== 0) {
							await new Promise((resolve) => {
								window.addEventListener('popstate', () => resolve(undefined), { once: true });
								window.history.go(deltaToActive);
							});
						}
						currentIndex = activeIndex;
						currentUrl = window.location.href;
						window.__NAV_GOTO_CALLS = [];
						window.__NAV_POPSTATE_EVENTS = [];
					} finally {
						seedingHistory = false;
					}
				};
				window.__TRIGGER_LINK_NAVIGATE = (target) => {
					const toUrl = new URL(target, window.location.origin);
					const cancelled = dispatchBeforeNavigate({ type: 'link', delta: null, toHref: toUrl.href });
					if (!cancelled) {
						currentIndex += 1;
						window.history.pushState({ __navIdx: currentIndex }, '', toUrl.pathname + toUrl.search + toUrl.hash);
						currentUrl = window.location.href;
					}
					return cancelled;
				};
				window.addEventListener('popstate', () => {
					if (seedingHistory) return;
					if (ignoringPopstateCount > 0) {
						ignoringPopstateCount -= 1;
						return;
					}
					const nextIndex = typeof window.history.state?.__navIdx === 'number'
						? window.history.state.__navIdx
						: 0;
					const delta = nextIndex - currentIndex;
					const cancelled = dispatchBeforeNavigate({
						type: 'popstate',
						delta,
						toHref: window.location.href
					});
					window.__NAV_POPSTATE_EVENTS.push({
						delta,
						cancelled,
						pathname: window.location.pathname,
						historyIndex: nextIndex,
						historyLength: window.history.length
					});
					if (cancelled) {
						if (delta !== 0) {
							ignoringPopstateCount += 1;
							window.history.go(-delta);
						}
						return;
					}
					currentIndex = nextIndex;
					currentUrl = window.location.href;
				});
			}

			export function afterNavigate() {}
			export function beforeNavigate(fn) {
				if (typeof fn !== 'function') return;
				beforeNavigateHandlers.add(fn);
				try {
					onDestroy(() => {
						beforeNavigateHandlers.delete(fn);
					});
				} catch {
					// Outside component init
				}
			}
			export async function goto(target) {
				const targetStr = String(target);
				if (typeof window !== 'undefined') {
					window.__NAV_GOTO_CALLS.push(targetStr);
					const toUrl = new URL(targetStr, window.location.origin);
					const cancelled = dispatchBeforeNavigate({ type: 'goto', delta: null, toHref: toUrl.href });
					if (!cancelled) {
						currentIndex += 1;
						window.history.pushState({ __navIdx: currentIndex }, '', toUrl.pathname + toUrl.search + toUrl.hash);
						currentUrl = window.location.href;
					}
				}
			}
			export async function invalidate() {}
			export async function invalidateAll() {}
			export async function refreshAll() {}
			export function replaceState() {}
			export function pushState() {}
		`,
		'virtual:app-state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'https://3fp.org/volunteer/shifts');
				},
				get params() {
					return {};
				},
				get route() {
					return { id: '/' };
				},
				get error() {
					return null;
				}
			};
		`,
		'virtual:app-env': `
			export const browser = typeof window !== 'undefined';
			export const dev = false;
			export const building = false;
		`,
		'virtual:env-public': `
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
			export const env = {
				PUBLIC_TURNSTILE_SITE_KEY,
				PUBLIC_SUPABASE_URL,
				PUBLIC_SUPABASE_ANON_KEY,
				PUBLIC_STRIPE_PUBLISHABLE_KEY,
				PUBLIC_URL_BASE
			};
		`,
		'virtual:volunteer-services': `
			export async function deleteVolunteerEvent(id) {
				if (typeof window !== 'undefined' && typeof window.__HOSTED_DELETE_FN === 'function') {
					return await window.__HOSTED_DELETE_FN(id);
				}
				return { deleted: [{ id }] };
			}
			export async function saveVolunteerEventGraph(payload) {
				if (typeof window !== 'undefined' && typeof window.__EDIT_SAVE_FN === 'function') {
					return await window.__EDIT_SAVE_FN(payload);
				}
				return {
					eventRecord: { id: payload.eventId, status: payload.targetStatus },
					eventDetails: payload.eventDetails,
					opportunities: payload.opportunities,
					customQuestions: payload.customQuestions,
					eventEmails: payload.eventEmails,
					persistedSnapshot: { opportunities: [], shifts: [] }
				};
			}
		`,
		'virtual:LearnMediaUploaderHarness.svelte': `
			<script>
				import LearnMediaUploader from '#lib/components/learn/LearnMediaUploader.svelte';

				let mounted = $state(true);
				let uploaded = $state([
					{
						id: 'asset-img-1',
						fileName: 'protected-lane-dusk.jpg',
						mimeType: 'image/jpeg',
						url: 'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22%20width%3D%22320%22%20height%3D%22180%22%3E%3Crect%20width%3D%22320%22%20height%3D%22180%22%20fill%3D%22%231e293b%22/%3E%3Ctext%20x%3D%2250%25%22%20y%3D%2250%25%22%20fill%3D%22%23f8fafc%22%20dominant-baseline%3D%22middle%22%20text-anchor%3D%22middle%22%3EBike%20lane%3C/text%3E%3C/svg%3E',
						altText: 'Cyclists riding along a protected bike lane at dusk',
						sizeBytes: 42100,
						createdAt: '2026-10-01T12:00:00.000Z',
						usageKind: 'attachment'
					},
					{
						id: 'asset-doc-1',
						fileName: 'safety-brief.pdf',
						mimeType: 'application/pdf',
						url: 'about:blank',
						sizeBytes: 128000,
						createdAt: '2026-10-02T12:00:00.000Z',
						usageKind: 'attachment'
					}
				]);
				let insertedSnippets = $state([]);

				if (typeof window !== 'undefined') {
					window.__UNMOUNT_LEARN_MEDIA = () => {
						mounted = false;
					};
					window.__LEARN_MEDIA_INSERTED = () => insertedSnippets;
				}
			</script>

			<div class="min-h-[2400px] bg-surface-950 p-6 text-surface-50">
				<main class="mx-auto max-w-4xl space-y-4">
					<h1 class="text-2xl font-bold">Learn Media Uploader Harness</h1>
					{#if mounted}
						<LearnMediaUploader
							articleId="article-1"
							{uploaded}
							onInsertMedia={(media) => {
								insertedSnippets = [...insertedSnippets, media.markdown];
								return true;
							}}
						/>
					{/if}
				</main>
			</div>
		`,
		'virtual:SmsPreferencesSheetHarness.svelte': `
			<script>
				import { onDestroy } from 'svelte';
				import SmsPreferencesSheet from '#lib/components/sms/SmsPreferencesSheet.svelte';
				import { acquireDocumentScrollLock } from '#lib/components/ui/modalDialog.js';

				let mounted = $state(true);
				/** @type {(() => void) | null} */
				let releaseOuterLock = null;

				onDestroy(() => {
					releaseOuterLock?.();
					releaseOuterLock = null;
				});

				if (typeof window !== 'undefined') {
					window.__SMS_ACQUIRE_OUTER_LOCK = () => {
						if (!releaseOuterLock) {
							releaseOuterLock = acquireDocumentScrollLock();
						}
					};
					window.__SMS_RELEASE_OUTER_LOCK = () => {
						releaseOuterLock?.();
						releaseOuterLock = null;
					};
					window.__UNMOUNT_SMS_SHEET = () => {
						mounted = false;
					};
				}
			</script>

			<div class="min-h-[2400px] bg-surface-950 text-surface-50">
				{#if mounted}
					<SmsPreferencesSheet />
				{/if}
			</div>
		`,
		'virtual:MicrositeLightboxHarness.svelte': `
			<script>
				import { onDestroy } from 'svelte';
				import MicrositeGalleryLightbox from '#lib/components/microsites/MicrositeGalleryLightbox.svelte';
				import { acquireDocumentScrollLock } from '#lib/components/ui/modalDialog.js';

				const svgOne =
					'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22%20width%3D%22400%22%20height%3D%22300%22%3E%3Crect%20width%3D%22400%22%20height%3D%22300%22%20fill%3D%22%231e293b%22/%3E%3C/svg%3E';
				const svgTwo =
					'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22%20width%3D%22400%22%20height%3D%22300%22%3E%3Crect%20width%3D%22400%22%20height%3D%22300%22%20fill%3D%22%23334155%22/%3E%3C/svg%3E';
				const images = [
					{ href: svgOne, title: 'Canal sunrise rollout' },
					{ href: svgTwo, title: 'Coffee stop crew' }
				];

				let lightboxOpen = $state(false);
				let startIndex = $state(0);
				let passReturnFocusProp = $state(false);
				/** @type {HTMLElement | null} */
				let triggerEl = $state(null);
				/** @type {(() => void) | null} */
				let releaseOuterLock = null;

				onDestroy(() => {
					releaseOuterLock?.();
					releaseOuterLock = null;
				});

				if (typeof window !== 'undefined') {
					window.__LIGHTBOX_ACQUIRE_OUTER_LOCK = () => {
						if (!releaseOuterLock) {
							releaseOuterLock = acquireDocumentScrollLock();
						}
					};
					window.__LIGHTBOX_RELEASE_OUTER_LOCK = () => {
						releaseOuterLock?.();
						releaseOuterLock = null;
					};
					window.__UNMOUNT_LIGHTBOX = () => {
						lightboxOpen = false;
					};
				}
			</script>

			<div class="min-h-[2400px] bg-surface-950 p-6 text-surface-50">
				<main class="mx-auto max-w-xl space-y-4">
					<h1 class="text-2xl font-bold">Microsite Lightbox Harness</h1>
					<div class="flex gap-3">
						<button
							id="photo-trigger-active"
							type="button"
							class="btn preset-filled-primary-500"
							onclick={() => {
								passReturnFocusProp = false;
								triggerEl = null;
								startIndex = 0;
								lightboxOpen = true;
							}}
						>
							View photo 1
						</button>
						<button
							id="photo-trigger-prop"
							type="button"
							class="btn preset-tonal-surface"
							onclick={(event) => {
								passReturnFocusProp = true;
								triggerEl = event.currentTarget;
								startIndex = 1;
								lightboxOpen = true;
							}}
						>
							View photo 2
						</button>
					</div>
				</main>

				{#if lightboxOpen}
					<MicrositeGalleryLightbox
						{images}
						{startIndex}
						returnFocusEl={passReturnFocusProp ? triggerEl : null}
						onClose={() => {
							lightboxOpen = false;
							triggerEl = null;
						}}
					/>
				{/if}
			</div>
		`,
		'virtual:DesignGalleryHarness.svelte': `
			<script>
				import { onDestroy } from 'svelte';
				import DesignGallery from '#lib/components/safety-report/DesignGallery.svelte';
				import { acquireDocumentScrollLock } from '#lib/components/ui/modalDialog.js';

				const svgPoster =
					'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22%20width%3D%22600%22%20height%3D%22450%22%3E%3Crect%20width%3D%22600%22%20height%3D%22450%22%20fill%3D%22%231e293b%22/%3E%3C/svg%3E';
				const report = {
					campaignGallery: [
						{
							id: 'poster-1-p1',
							assetId: 'poster-space',
							title: 'Give People Space Poster',
							campaign: '01-give-people-space',
							kind: 'poster',
							page: 1,
							src: svgPoster,
							alt: 'Give people space passing poster',
							dimensions: [8.5, 11],
							pdfUrl: '/downloads/space.pdf',
							pdfBytes: 240000
						},
						{
							id: 'card-1-p1',
							assetId: 'card-lights',
							title: 'Light The Ride Card',
							campaign: '05-light-the-ride',
							kind: 'card',
							page: 1,
							src: svgPoster,
							alt: 'Light the ride practice card',
							dimensions: [4, 6],
							pdfUrl: '/downloads/lights.pdf',
							pdfBytes: 180000
						}
					]
				};

				let mounted = $state(true);
				let type = $state('All');
				let topic = $state('All');
				/** @type {(() => void) | null} */
				let releaseOuterLock = null;

				onDestroy(() => {
					releaseOuterLock?.();
					releaseOuterLock = null;
				});

				if (typeof window !== 'undefined') {
					window.__GALLERY_ACQUIRE_OUTER_LOCK = () => {
						if (!releaseOuterLock) {
							releaseOuterLock = acquireDocumentScrollLock();
						}
					};
					window.__GALLERY_RELEASE_OUTER_LOCK = () => {
						releaseOuterLock?.();
						releaseOuterLock = null;
					};
					window.__GALLERY_SET_FILTER = (nextType, nextTopic) => {
						type = nextType;
						topic = nextTopic;
					};
					window.__UNMOUNT_DESIGN_GALLERY = () => {
						mounted = false;
					};
				}
			</script>

			<div class="min-h-[2400px] bg-surface-950 p-6 text-surface-50">
				{#if mounted}
					<DesignGallery {report} bind:type bind:topic />
				{/if}
			</div>
		`,
		'virtual:GroupAssetShowcaseHarness.svelte': `
			<script>
				import GroupAssetShowcase from '#lib/components/groups/GroupAssetShowcase.svelte';

				let mounted = $state(true);
				const photoSvg =
					'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22%20width%3D%22320%22%20height%3D%22240%22%3E%3Crect%20width%3D%22320%22%20height%3D%22240%22%20fill%3D%22%231e293b%22/%3E%3C/svg%3E';
				const buckets = [
					{
						id: 'bucket-photos',
						slug: 'photos',
						label: 'Photos',
						asset_count: 2,
						image_assets: [
							{ id: 'p1', title: 'Dawn Rollout', href: photoSvg, isImage: true },
							{ id: 'p2', title: 'Bridge Sprint', href: photoSvg, isImage: true }
						]
					}
				];
				if (typeof window !== 'undefined') {
					window.__UNMOUNT_ASSET_SHOWCASE = () => {
						mounted = false;
					};
				}
			</script>

			<div class="app-shell min-h-[2400px] bg-surface-950 p-6 text-surface-50">
				<main class="mx-auto max-w-4xl">
					{#if mounted}
						<GroupAssetShowcase slug="tempe-riders" {buckets} />
					{/if}
				</main>
			</div>
		`,
		'virtual:GroupAssetsPageHarness.svelte': `
			<script>
				import GroupAssetsPage from '/src/routes/groups/[slug]/assets/+page.svelte';

				let mounted = $state(true);
				const photoSvg =
					'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22%20width%3D%22320%22%20height%3D%22240%22%3E%3Crect%20width%3D%22320%22%20height%3D%22240%22%20fill%3D%22%231e293b%22/%3E%3C/svg%3E';
				const pageData = {
					group: { id: 'g1', slug: 'tempe-riders', name: 'Tempe Riders', logo_url: '' },
					active_bucket: 'photos',
					q: '',
					buckets: [
						{
							id: 'bucket-photos',
							slug: 'photos',
							label: 'Photos',
							asset_count: 2,
							assets: [
								{ id: 'a1', title: 'Canal Path Sunrise', href: photoSvg, isImage: true },
								{ id: 'a2', title: 'Coffee Stop', href: photoSvg, isImage: true }
							]
						}
					]
				};
				if (typeof window !== 'undefined') {
					window.__UNMOUNT_ASSETS_PAGE = () => {
						mounted = false;
					};
				}
			</script>

			<div class="app-shell min-h-[2400px] bg-surface-950 text-surface-50">
				{#if mounted}
					<GroupAssetsPage data={pageData} />
				{/if}
			</div>
		`,
		'virtual:GroupAssetManagerHarness.svelte': `
			<script>
				import GroupAssetManager from '#lib/components/groups/GroupAssetManager.svelte';

				let mounted = $state(true);
				const photoSvg =
					'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22%20width%3D%22320%22%20height%3D%22240%22%3E%3Crect%20width%3D%22320%22%20height%3D%22240%22%20fill%3D%22%231e293b%22/%3E%3C/svg%3E';
				let photoAssets = $state([
					{ id: 'm1', title: 'Group Ride Start', href: photoSvg, isImage: true, bucket: 'photos' },
					{ id: 'm2', title: 'Finish Line', href: photoSvg, isImage: true, bucket: 'photos' }
				]);
				const buckets = $derived([
					{
						id: 'bucket-photos',
						slug: 'photos',
						label: 'Photos',
						asset_count: photoAssets.length,
						assets: photoAssets
					}
				]);
				if (typeof window !== 'undefined') {
					window.__UNMOUNT_ASSET_MANAGER = () => {
						mounted = false;
					};
					window.__REMOVE_ASSET_ITEM = (id) => {
						photoAssets = photoAssets.filter((item) => item.id !== id);
					};
				}
			</script>

			<div class="app-shell min-h-[2400px] bg-surface-950 p-6 text-surface-50">
				<main class="mx-auto max-w-4xl">
					{#if mounted}
						<GroupAssetManager slug="tempe-riders" {buckets} initialTab="photos" />
					{/if}
				</main>
			</div>
		`,
		'virtual:GroupEmailCanvasHarness.svelte': `
			<script>
				import GroupEmailCanvas from '#lib/components/groups/GroupEmailCanvas.svelte';

				let mounted = $state(true);
				let canvasRef = $state(null);
				let triggerBtnEl = $state(null);
				let showTrigger = $state(true);
				const initialBlocks = [
					{ id: 'blk-1', type: 'text', content: 'Hello riders!' }
				];

				if (typeof window !== 'undefined') {
					window.__UNMOUNT_EMAIL_CANVAS = () => {
						mounted = false;
					};
					window.__HIDE_EMAIL_TRIGGER = () => {
						showTrigger = false;
					};
				}
			</script>

			<div class="app-shell min-h-[2400px] bg-surface-950 p-4 text-surface-50">
				<main class="mx-auto max-w-2xl space-y-4">
					{#if showTrigger}
						<button
							id="open-mobile-palette-btn"
							bind:this={triggerBtnEl}
							type="button"
							class="btn preset-filled-primary-500"
							onclick={() => canvasRef?.openMobilePalette(triggerBtnEl)}
						>
							Add content block
						</button>
					{/if}
					{#if mounted}
						<GroupEmailCanvas
							bind:this={canvasRef}
							blocks={initialBlocks}
							groupName="Tempe Riders"
							externalMobilePaletteTrigger={triggerBtnEl}
						/>
					{/if}
				</main>
			</div>
		`,
		'virtual:GroupSocialManagerHarness.svelte': `
			<script>
				import GroupSocialManager from '#lib/components/groups/GroupSocialManager.svelte';

				let mounted = $state(true);
				const group = { id: 'g1', slug: 'tempe-riders', name: 'Tempe Riders' };
				if (typeof window !== 'undefined') {
					window.__UNMOUNT_SOCIAL_MANAGER = () => {
						mounted = false;
					};
				}
			</script>

			<div class="app-shell min-h-[2400px] bg-surface-950 p-4 text-surface-50">
				<main class="mx-auto max-w-5xl">
					{#if mounted}
						<GroupSocialManager slug="tempe-riders" canManageSocial={true} {group} />
					{/if}
				</main>
			</div>
		`,
		'virtual:GroupAccountingHarness.svelte': `
			<script>
				import GroupAccountingPage from '/src/routes/groups/[slug]/manage/accounting/+page.svelte';

				let mounted = $state(true);
				const pageData = {
					group: { id: 'g1', slug: 'tempe-riders', name: 'Tempe Riders' },
					settings: { currency: 'usd', public_visibility: {}, mercury_connected: true, mercury_sync_enabled: true },
					accounts: [],
					entries: [],
					feed_items: [],
					provider_accounts: [],
					provider_connections: [
						{
							id: 'conn-1',
							provider: 'mercury',
							status: 'active',
							sync_status: 'succeeded',
							last_synced_at: '2026-10-01T12:00:00.000Z'
						}
					],
					sync_runs: [
						{
							id: 'run-1',
							provider: 'mercury',
							trigger: 'manual',
							status: 'succeeded',
							started_at: '2026-10-01T12:00:00.000Z',
							completed_at: '2026-10-01T12:01:00.000Z',
							inserted_count: 3,
							updated_count: 1,
							correction_count: 0,
							skipped_count: 0,
							metadata: { auto_posted_internal_transfers: 0 }
						}
					],
					receipts: [],
					audit_events: [],
					budgets: [],
					reconciliations: [],
					stripe_connection: { connected: false }
				};
				if (typeof window !== 'undefined') {
					window.__UNMOUNT_ACCOUNTING = () => {
						mounted = false;
					};
				}
			</script>

			<div class="app-shell min-h-[2400px] bg-surface-950 p-4 text-surface-50">
				<main class="mx-auto max-w-5xl">
					{#if mounted}
						<GroupAccountingPage data={pageData} form={null} />
					{/if}
				</main>
			</div>
		`,
		'virtual:GroupNewsHarness.svelte': `
			<script>
				import GroupNewsPage from '/src/routes/groups/[slug]/manage/news/+page.svelte';

				let mounted = $state(true);
				const pageData = {
					group: { id: 'g1', slug: 'tempe-riders', name: 'Tempe Riders' },
					selectedSlug: '',
					selectedPost: null,
					initialValues: {},
					deliveryByPostId: {},
					posts: [
						{
							id: 'post-1',
							slug: 'fall-kickoff',
							title: 'Fall Ride Kickoff',
							is_published: true,
							published_at: '2026-10-01T12:00:00.000Z'
						}
					]
				};
				if (typeof window !== 'undefined') {
					window.__UNMOUNT_NEWS = () => {
						mounted = false;
					};
				}
			</script>

			<div class="app-shell min-h-[2400px] bg-surface-950 p-4 text-surface-50">
				<main class="mx-auto max-w-5xl">
					{#if mounted}
						<GroupNewsPage data={pageData} form={null} />
					{/if}
				</main>
			</div>
		`,
		'virtual:AdminWorkspaceHarness.svelte': `
			<script>
				import AdminWorkspacePage from '/src/routes/admin/workspace/+page.svelte';

				let mounted = $state(true);
				const pageData = {
					configured: true,
					search: '',
					orgUnits: [{ orgUnitPath: '/', name: 'Root' }],
					users: [
						{
							id: 'user-1',
							primaryEmail: 'alice@3fp.org',
							name: { givenName: 'Alice', familyName: 'Rider' },
							orgUnitPath: '/',
							suspended: false,
							aliases: ['events@3fp.org', 'rides@3fp.org']
						},
						{
							id: 'user-2',
							primaryEmail: 'bob@3fp.org',
							name: { givenName: 'Bob', familyName: 'Spoke' },
							orgUnitPath: '/',
							suspended: false,
							aliases: []
						}
					]
				};

				if (typeof window !== 'undefined') {
					window.__UNMOUNT_ADMIN_WORKSPACE = () => {
						mounted = false;
					};
				}
			</script>

			<div class="min-h-[2400px] bg-surface-950 text-surface-50">
				{#if mounted}
					<AdminWorkspacePage data={pageData} form={null} />
				{/if}
			</div>
		`,
		'virtual:AdminOutreachHarness.svelte': `
			<script>
				import AdminOutreachPage from '/src/routes/admin/groups/outreach/+page.svelte';

				let mounted = $state(true);
				const inlineSvg =
					'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22%20width%3D%22320%22%20height%3D%22320%22%3E%3Crect%20width%3D%22320%22%20height%3D%22320%22%20fill%3D%22%231e293b%22/%3E%3Ccircle%20cx%3D%22160%22%20cy%3D%22160%22%20r%3D%2296%22%20fill%3D%22%23f59e0b%22/%3E%3C/svg%3E';
				const pageData = {
					filters: { q: '', state: '', sort: 'priority' },
					states: ['AZ'],
					groups: [
						{
							id: 'group-1',
							slug: 'tempe-sunset-riders',
							name: 'Tempe Sunset Riders',
							city: 'Tempe',
							state_region: 'AZ',
							logo_url: inlineSvg,
							cover_photo_url: inlineSvg,
							public_contact_email: 'rides@tempesunset.org',
							social_links: { instagram: 'https://instagram.com/tempesunset' },
							claim_url: 'https://3fp.org/claim/tempe-sunset-riders',
							completeness: 85,
							priority_score: 92,
							contacts_count: 2,
							is_low_priority: false
						},
						{
							id: 'group-2',
							slug: 'phoenix-canal-cruisers',
							name: 'Phoenix Canal Cruisers',
							city: 'Phoenix',
							state_region: 'AZ',
							logo_url: '',
							cover_photo_url: '',
							public_contact_email: 'hello@canalcruisers.org',
							social_links: {},
							claim_url: 'https://3fp.org/claim/phoenix-canal-cruisers',
							completeness: 60,
							priority_score: 74,
							contacts_count: 1,
							is_low_priority: false
						}
					]
				};

				if (typeof window !== 'undefined') {
					window.__UNMOUNT_ADMIN_OUTREACH = () => {
						mounted = false;
					};
				}
			</script>

			<div class="min-h-[2400px] bg-surface-950 text-surface-50">
				{#if mounted}
					<AdminOutreachPage data={pageData} form={null} />
				{/if}
			</div>
		`,
		'virtual:GlobalAssistantHarness.svelte': `
			<script>
				import { onDestroy } from 'svelte';
				import { setAssistantContext } from '#lib/ai/assistantContext.svelte.js';
				import GlobalAssistant from '#lib/components/ai/GlobalAssistant.svelte';
				import { acquireDocumentScrollLock } from '#lib/components/ui/modalDialog.js';

				const assistantCtx = setAssistantContext();
				let showExternalTrigger = $state(true);
				let externalTriggerEl = $state(null);
				let releaseUnrelatedLock = null;

				onDestroy(() => {
					releaseUnrelatedLock?.();
					releaseUnrelatedLock = null;
				});

				if (typeof window !== 'undefined') {
					window.__HIDE_ASSISTANT_EXTERNAL_TRIGGER = (hidden) => {
						showExternalTrigger = !hidden;
					};
					window.__ACQUIRE_UNRELATED_LOCK = () => {
						if (!releaseUnrelatedLock) {
							releaseUnrelatedLock = acquireDocumentScrollLock();
						}
					};
					window.__RELEASE_UNRELATED_LOCK = () => {
						releaseUnrelatedLock?.();
						releaseUnrelatedLock = null;
					};
				}
			</script>

			<div class="min-h-[2400px] bg-surface-950 p-6 text-surface-50">
				<header class="flex items-center justify-between gap-4 pb-6">
					<h1 class="text-xl font-bold">Global Assistant Harness</h1>
					<GlobalAssistant userId="user-1" pathname="/__test/global-assistant" />
				</header>
				<main id="main-content" tabindex="-1" class="mx-auto max-w-xl space-y-6">
					{#if showExternalTrigger}
						<button
							id="external-assistant-trigger"
							type="button"
							class="btn preset-filled-primary-500"
							bind:this={externalTriggerEl}
							onclick={() => assistantCtx.open({ triggerEl: externalTriggerEl })}
						>
							Ask about this page
						</button>
					{/if}
					<div class="h-[1100px]"></div>
					<section id="target-section" tabindex="-1" class="border border-surface-700 p-4">
						<h2>Target Section</h2>
					</section>
				</main>
			</div>
		`,
		'virtual:RootLayoutHarness.svelte': `
			<script>
				import { createRawSnippet, onDestroy } from 'svelte';
				import RootLayout from '/src/routes/+layout.svelte';
				import { acquireDocumentScrollLock } from '#lib/components/ui/modalDialog.js';

				let releaseStackedLock = null;
				const layoutData = {
					user: {
						id: 'user-1',
						email: 'alex@example.com',
						user_metadata: { full_name: 'Alex Rider' }
					},
					userProfile: {
						full_name: 'Alex Rider',
						avatar_url: null,
						admin: false
					},
					claimedCodes: [],
					ownedGroups: [],
					isAdmin: false,
					canManageSms: false
				};

				const children = createRawSnippet(() => ({
					render: () =>
						'<section class="min-h-[2000px] space-y-4 p-4"><h1>Layout Shell Harness</h1></section>'
				}));

				onDestroy(() => {
					releaseStackedLock?.();
					releaseStackedLock = null;
				});

				if (typeof window !== 'undefined') {
					window.__ACQUIRE_LAYOUT_STACKED_LOCK = () => {
						if (!releaseStackedLock) {
							releaseStackedLock = acquireDocumentScrollLock();
						}
					};
					window.__RELEASE_LAYOUT_STACKED_LOCK = () => {
						releaseStackedLock?.();
						releaseStackedLock = null;
					};
				}
			</script>

			<RootLayout data={layoutData} {children} />
		`,
		'virtual:DirectoryMapHarness.svelte': `
			<script>
				import { onDestroy } from 'svelte';
				import DirectoryMapExplorer from '#lib/components/map/DirectoryMapExplorer.svelte';
				import { acquireDocumentScrollLock } from '#lib/components/ui/modalDialog.js';

				let expanded = $state(false);
				let showTrigger = $state(true);
				let releaseStackedLock = null;
				const items = [
					{
						id: 'ride-1',
						lat: 33.4323,
						lng: -111.9428,
						title: 'Tempe Coffee Spin',
						subtitle: 'Tempe Beach Park',
						href: '/ride/tempe-coffee-spin'
					}
				];

				onDestroy(() => {
					releaseStackedLock?.();
					releaseStackedLock = null;
				});

				if (typeof window !== 'undefined') {
					window.__HIDE_MAP_TRIGGER = (hidden) => {
						showTrigger = !hidden;
					};
					window.__ACQUIRE_MAP_STACKED_LOCK = () => {
						if (!releaseStackedLock) {
							releaseStackedLock = acquireDocumentScrollLock();
						}
					};
					window.__RELEASE_MAP_STACKED_LOCK = () => {
						releaseStackedLock?.();
						releaseStackedLock = null;
					};
				}
			</script>

			<div class="min-h-[2400px] bg-surface-950 p-6 text-surface-50">
				<main id="main-content" tabindex="-1" class="mx-auto max-w-2xl space-y-4">
					<h1 class="text-xl font-bold">Directory Map Harness</h1>
					{#if showTrigger}
						<button
							id="expand-map-trigger"
							type="button"
							class="btn preset-filled-primary-500"
							onclick={() => (expanded = true)}
						>
							Expand map
						</button>
					{/if}
					<DirectoryMapExplorer
						bind:expanded
						expandable={true}
						regionLabel="Ride directory map"
						{items}
						itemNounSingular="ride"
						itemNounPlural="rides"
					/>
				</main>
			</div>
		`,
		'virtual:RideWidgetFrameHarness.svelte': `
			<script>
				import { onDestroy } from 'svelte';
				import RideWidgetFramePage from '/src/routes/ride/widget/frame/+page.svelte';
				import { acquireDocumentScrollLock } from '#lib/components/ui/modalDialog.js';

				let mounted = $state(true);
				let releaseStackedLock = null;
				const now = new Date();
				const year = now.getFullYear();
				const month = String(now.getMonth() + 1).padStart(2, '0');
				const group = {
					id: '11111111-2222-4333-8444-555555555555',
					slug: 'tempe-bicycle-action-group',
					name: 'Tempe Bicycle Action Group',
					city: 'Tempe',
					state_region: 'AZ',
					zip_code: '85281'
				};
				const pageData = {
					config: {
						defaultTab: 'calendar',
						showUserFilters: false,
						theme: 'dark',
						difficultyColors: true
					},
					rides: [
						{
							id: 'ride-1',
							slug: 'tempe-coffee-spin',
							title: 'Tempe Coffee Spin',
							nextOccurrenceStart: year + '-' + month + '-15T15:30:00Z',
							nextOccurrenceEnd: year + '-' + month + '-15T17:00:00Z',
							timezone: 'America/Phoenix',
							difficultyLevels: [{ name: 'Casual' }],
							group
						},
						{
							id: 'ride-2',
							slug: 'canal-cruiser',
							title: 'Canal Cruiser',
							nextOccurrenceStart: year + '-' + month + '-15T18:30:00Z',
							nextOccurrenceEnd: year + '-' + month + '-15T20:00:00Z',
							timezone: 'America/Phoenix',
							difficultyLevels: [{ name: 'Beginner' }],
							group
						},
						{
							id: 'ride-3',
							slug: 'papago-sunset-loop',
							title: 'Papago Sunset Loop',
							nextOccurrenceStart: year + '-' + month + '-15T23:30:00Z',
							nextOccurrenceEnd: year + '-' + month + '-16T01:00:00Z',
							timezone: 'America/Phoenix',
							difficultyLevels: [{ name: 'Intermediate' }],
							group
						}
					],
					notice: null,
					geocodeUnmatched: false
				};

				onDestroy(() => {
					releaseStackedLock?.();
					releaseStackedLock = null;
				});

				if (typeof window !== 'undefined') {
					window.__UNMOUNT_RIDE_WIDGET = () => {
						mounted = false;
					};
					window.__ACQUIRE_WIDGET_STACKED_LOCK = () => {
						if (!releaseStackedLock) {
							releaseStackedLock = acquireDocumentScrollLock();
						}
					};
					window.__RELEASE_WIDGET_STACKED_LOCK = () => {
						releaseStackedLock?.();
						releaseStackedLock = null;
					};
				}
			</script>

			<div class="min-h-[2400px] bg-surface-950 text-surface-50">
				{#if mounted}
					<RideWidgetFramePage data={pageData} />
				{/if}
			</div>
		`,
		'virtual:modal-harness-entry': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import ShareHarness from 'virtual:ShareHarness.svelte';
			import CalendarDayOverflowHarness from 'virtual:CalendarDayOverflowHarness.svelte';
			import ArtworkHarness from 'virtual:ArtworkHarness.svelte';
			import ConfirmHarness from 'virtual:ConfirmHarness.svelte';
			import VolunteerShiftsHarness from 'virtual:VolunteerShiftsHarness.svelte';
			import VolunteerHostedHarness from 'virtual:VolunteerHostedHarness.svelte';
			import VolunteerEditHarness from 'virtual:VolunteerEditHarness.svelte';
			import LearnMediaUploaderHarness from 'virtual:LearnMediaUploaderHarness.svelte';
			import SmsPreferencesSheetHarness from 'virtual:SmsPreferencesSheetHarness.svelte';
			import MicrositeLightboxHarness from 'virtual:MicrositeLightboxHarness.svelte';
			import DesignGalleryHarness from 'virtual:DesignGalleryHarness.svelte';
			import GroupAssetShowcaseHarness from 'virtual:GroupAssetShowcaseHarness.svelte';
			import GroupAssetsPageHarness from 'virtual:GroupAssetsPageHarness.svelte';
			import GroupAssetManagerHarness from 'virtual:GroupAssetManagerHarness.svelte';
			import GroupEmailCanvasHarness from 'virtual:GroupEmailCanvasHarness.svelte';
			import GroupSocialManagerHarness from 'virtual:GroupSocialManagerHarness.svelte';
			import GroupAccountingHarness from 'virtual:GroupAccountingHarness.svelte';
			import GroupNewsHarness from 'virtual:GroupNewsHarness.svelte';
			import AdminWorkspaceHarness from 'virtual:AdminWorkspaceHarness.svelte';
			import AdminOutreachHarness from 'virtual:AdminOutreachHarness.svelte';
			import GlobalAssistantHarness from 'virtual:GlobalAssistantHarness.svelte';
			import RootLayoutHarness from 'virtual:RootLayoutHarness.svelte';
			import DirectoryMapHarness from 'virtual:DirectoryMapHarness.svelte';
			import RideWidgetFrameHarness from 'virtual:RideWidgetFrameHarness.svelte';

			document.documentElement.dataset.theme = '3fp';
			document.documentElement.classList.add('dark');

			const target = document.getElementById('app');
			if (window.location.pathname === '/__test/artwork') {
				mount(ArtworkHarness, { target });
			} else if (window.location.pathname === '/__test/confirm') {
				mount(ConfirmHarness, { target });
			} else if (window.location.pathname === '/__test/volunteer-shifts') {
				mount(VolunteerShiftsHarness, { target });
			} else if (window.location.pathname === '/__test/volunteer-hosted') {
				mount(VolunteerHostedHarness, { target });
			} else if (window.location.pathname === '/__test/volunteer-edit') {
				mount(VolunteerEditHarness, { target });
			} else if (window.location.pathname === '/__test/calendar-overflow') {
				mount(CalendarDayOverflowHarness, { target });
			} else if (window.location.pathname === '/__test/learn-media-uploader') {
				mount(LearnMediaUploaderHarness, { target });
			} else if (window.location.pathname === '/__test/sms-preferences-sheet') {
				mount(SmsPreferencesSheetHarness, { target });
			} else if (window.location.pathname === '/__test/microsite-lightbox') {
				mount(MicrositeLightboxHarness, { target });
			} else if (window.location.pathname === '/__test/design-gallery') {
				mount(DesignGalleryHarness, { target });
			} else if (window.location.pathname === '/__test/group-asset-showcase') {
				mount(GroupAssetShowcaseHarness, { target });
			} else if (window.location.pathname === '/__test/group-assets-page') {
				mount(GroupAssetsPageHarness, { target });
			} else if (window.location.pathname === '/__test/group-asset-manager') {
				mount(GroupAssetManagerHarness, { target });
			} else if (window.location.pathname === '/__test/group-email-canvas') {
				mount(GroupEmailCanvasHarness, { target });
			} else if (window.location.pathname === '/__test/group-social-manager') {
				mount(GroupSocialManagerHarness, { target });
			} else if (window.location.pathname === '/__test/group-accounting') {
				mount(GroupAccountingHarness, { target });
			} else if (window.location.pathname === '/__test/group-news') {
				mount(GroupNewsHarness, { target });
			} else if (window.location.pathname === '/__test/admin-workspace') {
				mount(AdminWorkspaceHarness, { target });
			} else if (window.location.pathname === '/__test/admin-outreach') {
				mount(AdminOutreachHarness, { target });
			} else if (window.location.pathname === '/__test/global-assistant') {
				mount(GlobalAssistantHarness, { target });
			} else if (window.location.pathname === '/__test/root-layout') {
				mount(RootLayoutHarness, { target });
			} else if (window.location.pathname === '/__test/directory-map') {
				mount(DirectoryMapHarness, { target });
			} else if (window.location.pathname === '/__test/ride-widget-frame') {
				mount(RideWidgetFrameHarness, { target });
			} else {
				mount(ShareHarness, { target });
			}
			window.__TEST_READY = true;
		`
	};

	/** @type {(req: http.IncomingMessage, res: http.ServerResponse) => void} */
	let requestListener = (_req, res) => {
		res.statusCode = 503;
		res.end('Harness starting');
	};
	const server = http.createServer((req, res) => requestListener(req, res));

	let cleanedUp = false;
	const cleanupResources = async () => {
		if (cleanedUp) return;
		cleanedUp = true;
		server.closeAllConnections?.();
		if (server.listening) {
			await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
		}
		fs.rmSync(viteCacheDir, { recursive: true, force: true });
	};

	try {
		await new Promise((resolveListen, rejectListen) => {
			server.once('error', rejectListen);
			server.listen(0, '127.0.0.1', () => {
				server.removeListener('error', rejectListen);
				resolveListen(undefined);
			});
		});
		const address = server.address();
		if (!address || typeof address === 'string') {
			throw new Error('Expected TCP server address');
		}

		const buildResult = await buildVite({
			root: repoRoot,
			cacheDir: viteCacheDir,
			publicDir: false,
			configFile: false,
			logLevel: 'error',
			resolve: {
				alias: {
					'#lib': path.resolve(repoRoot, 'src/lib')
				}
			},
			plugins: [
				{
					name: 'modal-dialog-virtual-harness',
					enforce: 'pre',
					resolveId(id) {
						if (id === '$app/forms') return '\0virtual:app-forms';
						if (id === '$app/navigation') return '\0virtual:app-navigation';
						if (id === '$app/state') return '\0virtual:app-state';
						if (id === '$app/env' || id === '$app/environment') return '\0virtual:app-env';
						if (
							id === '$app/env/public' ||
							id === '$env/static/public' ||
							id === '$env/dynamic/public'
						) {
							return '\0virtual:env-public';
						}
						if (
							id === '#lib/services/volunteers' ||
							id.endsWith('/src/lib/services/volunteers') ||
							id.endsWith('/src/lib/services/volunteers.js')
						) {
							return '\0virtual:volunteer-services';
						}
						if (
							id === '#lib/components/volunteer/VolunteerEventForm.svelte' ||
							id.endsWith('/src/lib/components/volunteer/VolunteerEventForm.svelte')
						) {
							return '\0virtual:StubVolunteerEventForm.svelte';
						}
						if (id in virtualModules) return `\0${id}`;
						return null;
					},
					load(id) {
						if (id.startsWith('\0')) {
							const key = id.slice(1);
							if (key in virtualModules) return virtualModules[key];
						}
						return null;
					}
				},
				svelte({ preprocess: vitePreprocess() }),
				tailwindcss()
			],
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:modal-harness-entry',
					output: {
						codeSplitting: false,
						entryFileNames: 'harness.js',
						assetFileNames: 'harness.[ext]'
					}
				}
			}
		});

		const outputs = Array.isArray(buildResult)
			? buildResult[0].output
			: 'output' in buildResult
				? buildResult.output
				: [];

		let harnessJs = '';
		let harnessCss = '';
		for (const item of outputs) {
			if (item.type === 'chunk' && item.fileName === 'harness.js') {
				harnessJs = item.code;
			} else if (item.type === 'asset' && item.fileName === 'harness.css') {
				harnessCss =
					typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8');
			}
		}
		if (!harnessJs || !harnessCss) {
			throw new Error('Expected in-memory harness.js and harness.css outputs');
		}

		const rawHtml = `<!doctype html>
<html lang="en" data-theme="3fp" class="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
	<link rel="icon" href="data:," />
	<style>${harnessCss.replace(/<\/style/gi, '<\\/style')}</style>
</head>
<body>
	<div id="app"></div>
	<script type="module" src="/__harness/harness.js"></script>
</body>
</html>`;

		requestListener = (req, res) => {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (
				url.pathname === '/__test/share' ||
				url.pathname === '/__test/artwork' ||
				url.pathname === '/__test/confirm' ||
				url.pathname === '/__test/volunteer-shifts' ||
				url.pathname === '/__test/volunteer-hosted' ||
				url.pathname === '/__test/volunteer-edit' ||
				url.pathname === '/__test/calendar-overflow' ||
				url.pathname === '/__test/learn-media-uploader' ||
				url.pathname === '/__test/sms-preferences-sheet' ||
				url.pathname === '/__test/microsite-lightbox' ||
				url.pathname === '/__test/design-gallery' ||
				url.pathname === '/__test/group-asset-showcase' ||
				url.pathname === '/__test/group-assets-page' ||
				url.pathname === '/__test/group-asset-manager' ||
				url.pathname === '/__test/group-email-canvas' ||
				url.pathname === '/__test/group-social-manager' ||
				url.pathname === '/__test/group-accounting' ||
				url.pathname === '/__test/group-news' ||
				url.pathname === '/__test/admin-workspace' ||
				url.pathname === '/__test/admin-outreach' ||
				url.pathname === '/__test/global-assistant' ||
				url.pathname === '/__test/root-layout' ||
				url.pathname === '/__test/directory-map' ||
				url.pathname === '/__test/ride-widget-frame'
			) {
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(rawHtml);
				return;
			}
			if (url.pathname === '/__harness/harness.js') {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/javascript; charset=utf-8');
				res.end(harnessJs);
				return;
			}
			res.statusCode = 404;
			res.end('Not found');
		};

		return {
			origin: `http://127.0.0.1:${address.port}`,
			close: cleanupResources
		};
	} catch (initError) {
		await cleanupResources();
		throw initError;
	}
}

async function ensureModalHarness() {
	if (modalHarness) return modalHarness;
	modalHarness = await startModalViteHarness();
	return modalHarness;
}

/**
 * @param {any} t
 */
async function getSharedChromiumOrSkip(t) {
	if (sharedBrowser && sharedBrowser.isConnected()) return sharedBrowser;
	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage',
		'--disable-webgl',
		'--disable-webgl2'
	];
	try {
		sharedBrowser = await chromium.launch({ headless: true, args: launchArgs });
		return sharedBrowser;
	} catch {
		const pwCacheDir = path.join(process.env.HOME || '/root', '.cache', 'ms-playwright');
		const cachedFullBrowsers = fs.existsSync(pwCacheDir)
			? fs
					.readdirSync(pwCacheDir)
					.filter((entry) => entry.startsWith('chromium-'))
					.map((entry) => path.join(pwCacheDir, entry, 'chrome-linux64', 'chrome'))
			: [];
		const cachedShells = fs.existsSync(pwCacheDir)
			? fs
					.readdirSync(pwCacheDir)
					.filter((entry) => entry.startsWith('chromium_headless_shell-'))
					.map((entry) =>
						path.join(pwCacheDir, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell')
					)
			: [];
		const candidates = [
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser',
			...cachedFullBrowsers,
			...cachedShells
		];
		const executablePath = candidates.find((candidate) => fs.existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright rendering test');
			return null;
		}
		sharedBrowser = await chromium.launch({
			headless: true,
			executablePath,
			args: launchArgs
		});
		return sharedBrowser;
	}
}

after(async () => {
	if (sharedBrowser) {
		await sharedBrowser.close().catch(() => {});
		sharedBrowser = null;
	}
	if (modalHarness) {
		await modalHarness.close();
		modalHarness = null;
	}
});

test('ShareButton locks document scroll, contains overscroll, dismisses on backdrop click, and restores prior overflow', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	for (const viewport of [
		{ width: 375, height: 667, label: 'mobile-375x667' },
		{ width: 1280, height: 800, label: 'desktop-1280x800' }
	]) {
		const context = await browser.newContext({ viewport });
		const page = await context.newPage();
		try {
			await page.goto(`${harness.origin}/__test/share`, { waitUntil: 'networkidle' });
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

			// Seed a pre-existing inline overflow value and verify it is restored on close
			await page.evaluate(() => {
				document.documentElement.style.overflow = 'clip';
			});

			await page.getByRole('button', { name: 'Share this article' }).click();
			await page.waitForSelector('dialog.share-dialog[open]');

			const openMetrics = await page.evaluate(() => {
				const dialog = /** @type {HTMLDialogElement | null} */ (
					document.querySelector('dialog.share-dialog')
				);
				const style = dialog ? getComputedStyle(dialog) : null;
				const rect = dialog ? dialog.getBoundingClientRect() : null;
				return {
					rootOverflow: document.documentElement.style.overflow,
					overscrollBehavior: style?.overscrollBehavior || '',
					overflowY: style?.overflowY || '',
					scrollYBefore: window.scrollY,
					rect: rect
						? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
						: null
				};
			});

			assert.equal(
				openMetrics.rootOverflow,
				'hidden',
				`${viewport.label}: expected documentElement overflow to be hidden while open`
			);
			assert.equal(
				openMetrics.overscrollBehavior,
				'contain',
				`${viewport.label}: expected .share-dialog overscroll-behavior: contain`
			);
			assert.equal(
				openMetrics.overflowY,
				'auto',
				`${viewport.label}: expected .share-dialog overflow-y: auto`
			);

			if (process.env.CAPTURE_PR_SCREENSHOTS === '1' && viewport.width === 375) {
				await page.screenshot({ path: '/tmp/share-dialog-mobile-375x667.png' });
			}

			// Wheel scroll inside and outside the open dialog leaves window.scrollY unchanged
			await page.mouse.move(viewport.width / 2, viewport.height / 2);
			await page.mouse.wheel(0, 500);
			await page.mouse.move(4, 4);
			await page.mouse.wheel(0, 500);
			await page.waitForTimeout(80);
			const scrollYAfterWheel = await page.evaluate(() => window.scrollY);
			assert.equal(
				scrollYAfterWheel - openMetrics.scrollYBefore,
				0,
				`${viewport.label}: wheel scroll behind open ShareButton must move window.scrollY by 0px`
			);

			// Clicking inside the share card keeps the dialog open
			assert.ok(openMetrics.rect);
			await page.mouse.click(
				(openMetrics.rect.left + openMetrics.rect.right) / 2,
				openMetrics.rect.top + 20
			);
			assert.equal(
				await page.evaluate(() =>
					Boolean(document.querySelector('dialog.share-dialog')?.hasAttribute('open'))
				),
				true,
				`${viewport.label}: clicking inside ShareButton dialog must not dismiss it`
			);

			// Clicking the dimmed backdrop closes ShareButton and restores prior inline overflow
			await page.mouse.click(2, 2);
			await page.waitForSelector('dialog.share-dialog[open]', { state: 'hidden' });
			assert.equal(
				await page.evaluate(() => document.documentElement.style.overflow),
				'clip',
				`${viewport.label}: backdrop dismissal must restore prior overflow`
			);

			// Escape key closes and restores overflow
			await page.getByRole('button', { name: 'Share this article' }).click();
			await page.waitForSelector('dialog.share-dialog[open]');
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
			await page.keyboard.press('Escape');
			await page.waitForSelector('dialog.share-dialog[open]', { state: 'hidden' });
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

			// Unmounting while open restores overflow
			await page.getByRole('button', { name: 'Share this article' }).click();
			await page.waitForSelector('dialog.share-dialog[open]');
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
			await page.evaluate(() => /** @type {any} */ (window).__UNMOUNT_SHARE());
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		} finally {
			await context.close();
		}
	}
});

test('ArtworkStudioModal locks scroll, anchors flush to bottom below 640px with safe-area footer padding, and preserves stacked locks', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	const context = await browser.newContext({ viewport: { width: 375, height: 667 } });
	const page = await context.newPage();
	try {
		await page.goto(`${harness.origin}/__test/artwork`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});

		// 1. Standalone ArtworkStudioModal on mobile (<640px)
		await page.click('#open-standalone-studio');
		await page.waitForSelector('dialog.artwork-studio-dialog[open]');

		const studioMetrics = await page.evaluate(() => {
			const dialog = /** @type {HTMLDialogElement | null} */ (
				document.querySelector('dialog.artwork-studio-dialog')
			);
			const body = /** @type {HTMLElement | null} */ (
				document.querySelector('.artwork-studio-body')
			);
			const footer = /** @type {HTMLElement | null} */ (
				document.querySelector('.artwork-studio-footer')
			);
			const dialogStyle = dialog ? getComputedStyle(dialog) : null;
			const bodyStyle = body ? getComputedStyle(body) : null;
			const footerStyle = footer ? getComputedStyle(footer) : null;
			const dialogRect = dialog ? dialog.getBoundingClientRect() : null;
			const stylesheetText = Array.from(document.querySelectorAll('style'))
				.map((el) => el.textContent || '')
				.join('\n');
			return {
				rootOverflow: document.documentElement.style.overflow,
				dialogOverscroll: dialogStyle?.overscrollBehavior || '',
				bodyOverscroll: bodyStyle?.overscrollBehavior || '',
				dialogBottomStyle: dialogStyle?.bottom || '',
				dialogRectBottom: dialogRect?.bottom ?? -1,
				innerHeight: window.innerHeight,
				footerPaddingBottomPx: footerStyle ? Number.parseFloat(footerStyle.paddingBottom) : 0,
				hasSafeAreaFooterRule:
					/\.artwork-studio-footer[\s\S]*?padding-bottom:\s*calc\(0\.625rem\s*\+\s*env\(safe-area-inset-bottom\)\)/.test(
						stylesheetText
					),
				scrollYBefore: window.scrollY
			};
		});

		assert.equal(studioMetrics.rootOverflow, 'hidden');
		assert.equal(studioMetrics.dialogOverscroll, 'contain');
		assert.equal(studioMetrics.bodyOverscroll, 'contain');
		assert.equal(studioMetrics.dialogBottomStyle, '0px');
		assert.ok(
			Math.abs(studioMetrics.dialogRectBottom - studioMetrics.innerHeight) <= 1,
			`Expected .artwork-studio-dialog bottom (${studioMetrics.dialogRectBottom}) to anchor flush to viewport height (${studioMetrics.innerHeight})`
		);
		assert.equal(studioMetrics.hasSafeAreaFooterRule, true);
		assert.ok(studioMetrics.footerPaddingBottomPx >= 9.5);

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.screenshot({ path: '/tmp/artwork-studio-mobile-375x667.png' });
		}

		// Wheel scrolling behind open ArtworkStudioModal leaves window.scrollY unchanged
		await page.mouse.move(187, 300);
		await page.mouse.wheel(0, 500);
		await page.mouse.move(10, 10);
		await page.mouse.wheel(0, 500);
		await page.waitForTimeout(80);
		assert.equal(
			(await page.evaluate(() => window.scrollY)) - studioMetrics.scrollYBefore,
			0,
			'Wheel scroll behind open ArtworkStudioModal must move window.scrollY by 0px'
		);

		// Backdrop click dismisses idle ArtworkStudioModal and restores prior overflow
		await page.mouse.click(10, 10);
		await page.waitForSelector('dialog.artwork-studio-dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

		// 2. Stacked modal lifecycle preserves scroll lock until both dialogs close
		await page.click('#open-parent-modal');
		await page.waitForSelector('#parent-modal-dialog[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');

		await page.click('#open-stacked-studio');
		await page.waitForSelector('dialog.artwork-studio-dialog--stacked[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');

		// Closing stacked ArtworkStudioModal keeps document scroll locked for the parent modal
		await page.click('.artwork-studio-footer button:has-text("Cancel")');
		await page.waitForSelector('dialog.artwork-studio-dialog--stacked[open]', { state: 'hidden' });
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'hidden',
			'Closing stacked ArtworkStudioModal must keep scroll locked while parent modal remains open'
		);

		// Closing the parent modal restores the prior inline overflow ('clip')
		await page.click('#close-parent-modal');
		await page.waitForSelector('#parent-modal-dialog[open]', { state: 'hidden' });
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'clip',
			'Closing the last open modal must restore prior documentElement overflow'
		);

		// 3. Unmounting ArtworkStudioModal while open restores overflow
		await page.click('#open-standalone-studio');
		await page.waitForSelector('dialog.artwork-studio-dialog[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		await page.evaluate(() => /** @type {any} */ (window).__UNMOUNT_ARTWORK());
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
	} finally {
		await context.close();
	}
});

test('ConfirmDialog focuses Cancel, handles Cancel/Escape/backdrop/async confirm, and preserves stacked scroll locks', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		await page.goto(`${harness.origin}/__test/confirm`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});

		// 1. Open dialog -> scroll locked, initial focus on Cancel button
		await page.click('#open-confirm-sync');
		await page.waitForSelector('dialog.confirm-dialog[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		const focusedText = await page.evaluate(() => document.activeElement?.textContent?.trim());
		assert.equal(focusedText, 'Cancel', 'expected initial focus on the safe Cancel button');

		// Cancel button closes dialog, restores overflow and trigger focus, and does not run onConfirm
		await page.locator('dialog.confirm-dialog button', { hasText: 'Cancel' }).click();
		await page.waitForSelector('dialog.confirm-dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'open-confirm-sync');
		let state = await page.evaluate(() => /** @type {any} */ (window).__CONFIRM_STATE());
		assert.equal(state.confirmCount, 0);
		assert.equal(state.cancelCount, 1);

		// 2. Escape key dismisses cleanly
		await page.click('#open-confirm-sync');
		await page.waitForSelector('dialog.confirm-dialog[open]');
		await page.keyboard.press('Escape');
		await page.waitForSelector('dialog.confirm-dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		state = await page.evaluate(() => /** @type {any} */ (window).__CONFIRM_STATE());
		assert.equal(state.confirmCount, 0);
		assert.equal(state.cancelCount, 2);

		// 3. Backdrop click dismisses cleanly
		await page.click('#open-confirm-sync');
		await page.waitForSelector('dialog.confirm-dialog[open]');
		await page.mouse.click(10, 10);
		await page.waitForSelector('dialog.confirm-dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		state = await page.evaluate(() => /** @type {any} */ (window).__CONFIRM_STATE());
		assert.equal(state.confirmCount, 0);
		assert.equal(state.cancelCount, 3);

		// 4. Async confirm disables button with busy state and blocks premature Escape/backdrop dismissal
		await page.click('#open-confirm-async');
		await page.waitForSelector('dialog.confirm-dialog[open]');
		const confirmBtn = page.locator('dialog.confirm-dialog button', { hasText: 'Delete Post' });
		await confirmBtn.click();

		const busyBtn = page.locator('dialog.confirm-dialog button[aria-busy="true"]');
		await busyBtn.waitFor();
		assert.equal(await busyBtn.isDisabled(), true);
		assert.match((await busyBtn.textContent()) || '', /Deleting…/);

		// Escape and backdrop click are ignored while request is in flight
		await page.keyboard.press('Escape');
		await page.mouse.click(10, 10);
		assert.equal(await page.locator('dialog.confirm-dialog[open]').count(), 1);

		// Resolve async action -> dialog closes and scroll lock releases
		await page.evaluate(() => /** @type {any} */ (window).__RESOLVE_CONFIRM());
		await page.waitForSelector('dialog.confirm-dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		state = await page.evaluate(() => /** @type {any} */ (window).__CONFIRM_STATE());
		assert.equal(state.confirmCount, 1);

		// 5. Stacked above parent modal -> Escape/Cancel closes only ConfirmDialog, preserves parent lock & focus
		await page.click('#open-confirm-parent');
		await page.waitForSelector('#confirm-parent-dialog[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');

		await page.click('#open-stacked-confirm');
		await page.waitForSelector('dialog.confirm-dialog[open]');
		await page.keyboard.press('Escape');
		await page.waitForSelector('dialog.confirm-dialog[open]', { state: 'hidden' });
		assert.equal(await page.locator('#confirm-parent-dialog[open]').count(), 1);
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'open-stacked-confirm');

		await page.click('#close-confirm-parent');
		await page.waitForSelector('#confirm-parent-dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

		// 6. Unmounting while open releases scroll lock
		await page.click('#open-confirm-sync');
		await page.waitForSelector('dialog.confirm-dialog[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		await page.evaluate(() => /** @type {any} */ (window).__UNMOUNT_CONFIRM());
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
	} finally {
		await context.close();
	}
});

test('/volunteer/shifts cancel dialog locks scroll, dismisses on backdrop, blocks busy Escape, focuses Keep shift, and restores focus after row Cancel removal', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		await page.goto(`${harness.origin}/__test/volunteer-shifts`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});

		const rowCancelBtn = page.locator('#shift-asg-42 button', { hasText: /^Cancel$/ });
		await rowCancelBtn.click();
		await page.waitForSelector('dialog[open]');

		const openInfo = await page.evaluate(() => {
			const dialog = document.querySelector('dialog[open]');
			const descId = dialog?.getAttribute('aria-describedby') || '';
			const descEl = descId ? document.getElementById(descId) : null;
			return {
				overflow: document.documentElement.style.overflow,
				descId,
				descText: descEl?.textContent?.trim() || '',
				activeText: document.activeElement?.textContent?.trim() || ''
			};
		});
		assert.equal(openInfo.overflow, 'hidden');
		assert.equal(openInfo.descId, 'cancel-shift-dialog-desc');
		assert.match(openInfo.descText, /Course Marshal/);
		assert.equal(openInfo.activeText, 'Keep shift');

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.screenshot({ path: '/tmp/volunteer-shifts-cancel-dialog.png' });
		}

		// Backdrop click dismisses and restores overflow + trigger focus
		await page.mouse.click(4, 4);
		await page.waitForSelector('dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Cancel');

		// Escape while idle dismisses cleanly
		await rowCancelBtn.click();
		await page.waitForSelector('dialog[open]');
		await page.keyboard.press('Escape');
		await page.waitForSelector('dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

		// Submitting cancel blocks Escape and backdrop dismissal while in flight
		await rowCancelBtn.click();
		await page.waitForSelector('dialog[open]');
		await page.locator('dialog[open] button[type="submit"]').click();
		await page.waitForSelector('dialog[open] button[type="submit"]:disabled');

		await page.keyboard.press('Escape');
		await page.mouse.click(4, 4);
		assert.equal(await page.locator('dialog[open]').count(), 1);

		// Completing cancellation removes Cancel button and restores focus to Re-activate button
		await page.evaluate(() => /** @type {any} */ (window).__SHIFTS_RESOLVE_CANCEL());
		await page.waitForSelector('dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent?.trim()),
			'Re-activate'
		);

		// When Re-activate is unavailable after cancellation, focus falls back to #shift-asg-42
		await page.evaluate(() => {
			/** @type {any} */ (window).__SHIFTS_SET_CAN_UNCANCEL(false);
			/** @type {any} */ (window).__SHIFTS_RESET();
		});
		await rowCancelBtn.click();
		await page.waitForSelector('dialog[open]');
		await page.locator('dialog[open] button[type="submit"]').click();
		await page.evaluate(() => /** @type {any} */ (window).__SHIFTS_RESOLVE_CANCEL());
		await page.waitForSelector('dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'shift-asg-42');

		// Unmounting while open releases scroll lock
		await page.evaluate(() => /** @type {any} */ (window).__SHIFTS_RESET());
		await rowCancelBtn.click();
		await page.waitForSelector('dialog[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		await page.evaluate(() => /** @type {any} */ (window).__UNMOUNT_SHIFTS());
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
	} finally {
		await context.close();
	}
});

test('/volunteer/hosted delete draft dialog locks scroll, blocks busy Escape, keeps inline error on failure, and restores focus after row removal', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		await page.goto(`${harness.origin}/__test/volunteer-hosted`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});

		// Switch to Drafts tab
		await page.click('#hosted-tab-drafts');
		const firstDeleteBtn = page.getByRole('button', { name: 'Delete draft Draft Clinic One' });
		await firstDeleteBtn.click();
		await page.waitForSelector('dialog[open]');

		const openInfo = await page.evaluate(() => {
			const dialog = document.querySelector('dialog[open]');
			return {
				overflow: document.documentElement.style.overflow,
				descId: dialog?.getAttribute('aria-describedby') || '',
				activeText: document.activeElement?.textContent?.trim() || ''
			};
		});
		assert.equal(openInfo.overflow, 'hidden');
		assert.equal(openInfo.descId, 'delete-draft-dialog-desc');
		assert.equal(openInfo.activeText, 'Cancel');

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.screenshot({ path: '/tmp/volunteer-hosted-delete-dialog.png' });
		}

		// Backdrop click dismisses and restores trigger focus
		await page.mouse.click(4, 4);
		await page.waitForSelector('dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		assert.equal(
			await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
			'Delete draft Draft Clinic One'
		);

		// Pending deletion blocks Escape/backdrop and preserves inline role="alert" on failure
		await page.evaluate(() => {
			/** @type {any} */ (window).__HOSTED_DELETE_FN = () =>
				new Promise((_resolve, reject) => {
					/** @type {any} */ (window).__REJECT_HOSTED_DELETE = () =>
						reject(new Error('Permission denied'));
				});
		});
		await firstDeleteBtn.click();
		await page.waitForSelector('dialog[open]');
		await page.locator('dialog[open] button', { hasText: 'Delete draft' }).click();
		await page.waitForSelector('dialog[open] button:has-text("Deleting…"):disabled');

		await page.keyboard.press('Escape');
		await page.mouse.click(4, 4);
		assert.equal(await page.locator('dialog[open]').count(), 1);

		await page.evaluate(() => /** @type {any} */ (window).__REJECT_HOSTED_DELETE());
		await page.waitForSelector('dialog[open] [role="alert"]');
		assert.match(
			(await page.locator('dialog[open] [role="alert"]').textContent()) || '',
			/Permission denied/
		);
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');

		// Succeeding on first draft moves focus to remaining draft Delete button
		await page.evaluate(() => {
			/** @type {any} */ (window).__HOSTED_DELETE_FN = async (id) => ({ deleted: [{ id }] });
		});
		await page.locator('dialog[open] button', { hasText: 'Delete draft' }).click();
		await page.waitForSelector('dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		assert.equal(
			await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
			'Delete draft Draft Clinic Two'
		);

		// Succeeding on last remaining draft falls back to the active Drafts tab button
		await page.getByRole('button', { name: 'Delete draft Draft Clinic Two' }).click();
		await page.waitForSelector('dialog[open]');
		await page.locator('dialog[open] button', { hasText: 'Delete draft' }).click();
		await page.waitForSelector('dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'hosted-tab-drafts');

		// Unmount cleanup
		await page.evaluate(() => /** @type {any} */ (window).__UNMOUNT_HOSTED());
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
	} finally {
		await context.close();
	}
});

test('/volunteer/[slug]/edit published deletion dialog locks scroll, blocks busy Escape, focuses Cancel, and falls back to heading when trigger disconnects', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		await page.goto(`${harness.origin}/__test/volunteer-edit`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});

		// Remove live role then trigger Save changes -> opens deletion warning dialog
		await page.click('#remove-live-role-btn');
		await page.click('#save-live-changes-btn');
		await page.waitForSelector('dialog[open]');

		const openInfo = await page.evaluate(() => {
			const dialog = document.querySelector('dialog[open]');
			return {
				overflow: document.documentElement.style.overflow,
				descId: dialog?.getAttribute('aria-describedby') || '',
				activeText: document.activeElement?.textContent?.trim() || ''
			};
		});
		assert.equal(openInfo.overflow, 'hidden');
		assert.equal(openInfo.descId, 'confirm-published-deletions-desc');
		assert.equal(openInfo.activeText, 'Cancel');

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.screenshot({ path: '/tmp/volunteer-edit-deletions-dialog.png' });
		}

		// Backdrop click dismisses and restores focus to Save changes button
		await page.mouse.click(4, 4);
		await page.waitForSelector('dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'save-live-changes-btn');

		// Busy save blocks Escape and backdrop dismissal, then falls back to <h1> if Save button disconnects
		await page.evaluate(() => {
			/** @type {any} */ (window).__EDIT_SAVE_FN = (payload) =>
				new Promise((resolve) => {
					/** @type {any} */ (window).__RESOLVE_EDIT_SAVE = () =>
						resolve({
							eventRecord: { id: payload.eventId, status: payload.targetStatus },
							eventDetails: payload.eventDetails,
							opportunities: payload.opportunities,
							customQuestions: payload.customQuestions,
							eventEmails: payload.eventEmails,
							persistedSnapshot: { opportunities: [], shifts: [] }
						});
				});
		});

		await page.click('#save-live-changes-btn');
		await page.waitForSelector('dialog[open]');
		await page.locator('dialog[open] button', { hasText: 'Delete & save changes' }).click();
		await page.waitForSelector('dialog[open] button:has-text("Saving…"):disabled');

		await page.keyboard.press('Escape');
		await page.mouse.click(4, 4);
		assert.equal(await page.locator('dialog[open]').count(), 1);

		// Detach trigger button before save resolves to verify heading fallback
		await page.evaluate(() => {
			/** @type {any} */ (window).__EDIT_HIDE_SAVE_BTN(true);
			/** @type {any} */ (window).__RESOLVE_EDIT_SAVE();
		});
		await page.waitForSelector('dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		assert.equal(
			await page.evaluate(() => document.activeElement?.tagName),
			'H1',
			'expected focus fallback to form heading when triggering Save control disconnects'
		);

		// Unmount while open releases scroll lock
		await page.evaluate(() => /** @type {any} */ (window).__UNMOUNT_EDIT());
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
	} finally {
		await context.close();
	}
});

test('/volunteer/[slug]/edit dirty navigation guard exercises Stay and Leave for link and Back history traversal without pushing another entry', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		await page.goto(`${harness.origin}/__test/volunteer-edit`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		// Seed real browser history: [0: /volunteer, 1: /__test/volunteer-edit (active), 2: /volunteer/hosted]
		await page.evaluate(async () => {
			document.documentElement.style.overflow = 'clip';
			await /** @type {any} */ (window).__SEED_NAV_HISTORY(
				['/volunteer', '/__test/volunteer-edit', '/volunteer/hosted'],
				1
			);
		});

		const initialHistory = await page.evaluate(() => ({
			pathname: window.location.pathname,
			historyIndex: window.history.state?.__navIdx,
			historyLength: window.history.length
		}));
		assert.equal(initialHistory.pathname, '/__test/volunteer-edit');
		assert.equal(initialHistory.historyIndex, 1);

		// Make the rendered volunteer form dirty by removing a role
		await page.click('#remove-live-role-btn');

		// 1. Back navigation -> Stay on page keeps current URL and history position
		await page.evaluate(() => window.history.back());
		await page.waitForSelector('dialog.confirm-dialog[open]');
		await page.waitForFunction(
			() =>
				window.location.pathname === '/__test/volunteer-edit' &&
				window.history.state?.__navIdx === 1
		);

		const backDialogInfo = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			return {
				title: dialog?.querySelector('h2')?.textContent?.trim() || '',
				overflow: document.documentElement.style.overflow,
				historyLength: window.history.length,
				historyIndex: window.history.state?.__navIdx
			};
		});
		assert.equal(backDialogInfo.title, 'Leave without saving?');
		assert.equal(backDialogInfo.overflow, 'hidden');
		assert.equal(backDialogInfo.historyLength, initialHistory.historyLength);
		assert.equal(backDialogInfo.historyIndex, 1);

		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Stay on page' }).click();
		await page.waitForSelector('dialog.confirm-dialog[open]', { state: 'hidden' });

		const afterBackStay = await page.evaluate(() => ({
			pathname: window.location.pathname,
			historyIndex: window.history.state?.__navIdx,
			historyLength: window.history.length,
			overflow: document.documentElement.style.overflow,
			gotoCalls: [.../** @type {any} */ (window).__NAV_GOTO_CALLS]
		}));
		assert.deepEqual(afterBackStay, {
			pathname: '/__test/volunteer-edit',
			historyIndex: 1,
			historyLength: initialHistory.historyLength,
			overflow: 'clip',
			gotoCalls: []
		});

		// 2. Back navigation -> Leave page traverses to index 0 without pushing another entry or calling goto
		await page.evaluate(() => window.history.back());
		await page.waitForSelector('dialog.confirm-dialog[open]');
		await page.waitForFunction(
			() =>
				window.location.pathname === '/__test/volunteer-edit' &&
				window.history.state?.__navIdx === 1
		);

		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Leave page' }).click();
		await page.waitForSelector('dialog.confirm-dialog[open]', { state: 'hidden' });
		await page.waitForFunction(
			() => window.location.pathname === '/volunteer' && window.history.state?.__navIdx === 0
		);

		const afterBackLeave = await page.evaluate(() => ({
			pathname: window.location.pathname,
			historyIndex: window.history.state?.__navIdx,
			historyLength: window.history.length,
			overflow: document.documentElement.style.overflow,
			gotoCalls: [.../** @type {any} */ (window).__NAV_GOTO_CALLS]
		}));
		assert.deepEqual(afterBackLeave, {
			pathname: '/volunteer',
			historyIndex: 0,
			historyLength: initialHistory.historyLength,
			overflow: 'clip',
			gotoCalls: []
		});

		// 3. Re-seed on /__test/volunteer-edit and exercise Stay & Leave for client link navigation
		await page.evaluate(async () => {
			await /** @type {any} */ (window).__SEED_NAV_HISTORY(
				['/volunteer', '/__test/volunteer-edit'],
				1
			);
		});

		const linkCancelled = await page.evaluate(() =>
			/** @type {any} */ (window).__TRIGGER_LINK_NAVIGATE('/volunteer/hosted?from=edit#list')
		);
		assert.equal(linkCancelled, true);
		await page.waitForSelector('dialog.confirm-dialog[open]');
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Stay on page' }).click();
		await page.waitForSelector('dialog.confirm-dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => window.location.pathname), '/__test/volunteer-edit');
		assert.deepEqual(
			await page.evaluate(() => [.../** @type {any} */ (window).__NAV_GOTO_CALLS]),
			[]
		);

		// Confirming Leave on link navigation resumes via goto
		const secondLinkCancelled = await page.evaluate(() =>
			/** @type {any} */ (window).__TRIGGER_LINK_NAVIGATE('/volunteer/hosted?from=edit#list')
		);
		assert.equal(secondLinkCancelled, true);
		await page.waitForSelector('dialog.confirm-dialog[open]');
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Leave page' }).click();
		await page.waitForSelector('dialog.confirm-dialog[open]', { state: 'hidden' });

		const afterLinkLeave = await page.evaluate(() => ({
			pathname: window.location.pathname,
			search: window.location.search,
			hash: window.location.hash,
			gotoCalls: [.../** @type {any} */ (window).__NAV_GOTO_CALLS]
		}));
		assert.deepEqual(afterLinkLeave, {
			pathname: '/volunteer/hosted',
			search: '?from=edit',
			hash: '#list',
			gotoCalls: ['/volunteer/hosted?from=edit#list']
		});
	} finally {
		await context.close();
	}
});

test('CalendarDayOverflow locks document scroll, dismisses on backdrop/Close/Escape, restores focus, cleans up on unmount, and meets 44px coarse-pointer touch targets', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	for (const scenario of [
		{
			label: 'coarse-tablet-768x1024',
			contextOptions: {
				viewport: { width: 768, height: 1024 },
				hasTouch: true,
				isMobile: true
			},
			expectCoarse: true
		},
		{
			label: 'desktop-1280x800',
			contextOptions: {
				viewport: { width: 1280, height: 800 },
				hasTouch: false
			},
			expectCoarse: false
		}
	]) {
		const context = await browser.newContext(scenario.contextOptions);
		const page = await context.newPage();
		try {
			await page.goto(`${harness.origin}/__test/calendar-overflow`, { waitUntil: 'networkidle' });
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

			const trigger = page.getByRole('button', {
				name: '+2 more. Show all rides for Saturday, Dec 12'
			});

			const pointerMetrics = await page.evaluate(() => {
				const btn = document.querySelector('button[aria-haspopup="dialog"]');
				const rect = btn ? btn.getBoundingClientRect() : null;
				return {
					coarsePointer: window.matchMedia('(pointer: coarse)').matches,
					width: rect?.width ?? 0,
					height: rect?.height ?? 0
				};
			});

			assert.equal(
				pointerMetrics.coarsePointer,
				scenario.expectCoarse,
				`${scenario.label}: expected matchMedia('(pointer: coarse)') to be ${scenario.expectCoarse}`
			);
			if (scenario.expectCoarse) {
				assert.ok(
					pointerMetrics.height >= 44,
					`${scenario.label}: expected coarse-pointer trigger height >= 44px, got ${pointerMetrics.height}`
				);
				assert.ok(
					pointerMetrics.width >= 44,
					`${scenario.label}: expected coarse-pointer trigger width >= 44px, got ${pointerMetrics.width}`
				);
			} else {
				assert.ok(
					pointerMetrics.height >= 24 && pointerMetrics.height < 44,
					`${scenario.label}: expected fine-pointer trigger height to remain compact (24-43px), got ${pointerMetrics.height}`
				);
			}

			// Seed a pre-existing inline overflow value and scroll position
			await page.evaluate(() => {
				document.documentElement.style.overflow = 'clip';
				window.scrollTo(0, 120);
			});

			await trigger.click();
			await page.waitForSelector('dialog[open]');

			const openMetrics = await page.evaluate(() => {
				const dialog = /** @type {HTMLDialogElement | null} */ (document.querySelector('dialog'));
				const style = dialog ? getComputedStyle(dialog) : null;
				const rect = dialog ? dialog.getBoundingClientRect() : null;
				return {
					rootOverflow: document.documentElement.style.overflow,
					overscrollBehavior: style?.overscrollBehavior || '',
					overflowY: style?.overflowY || '',
					scrollYBefore: window.scrollY,
					rect: rect
						? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
						: null
				};
			});

			assert.equal(
				openMetrics.rootOverflow,
				'hidden',
				`${scenario.label}: expected documentElement overflow to be hidden while open`
			);
			assert.equal(
				openMetrics.overscrollBehavior,
				'contain',
				`${scenario.label}: expected CalendarDayOverflow dialog overscroll-behavior: contain`
			);
			assert.equal(
				openMetrics.overflowY,
				'auto',
				`${scenario.label}: expected CalendarDayOverflow dialog overflow-y: auto`
			);

			if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
				await page.screenshot({ path: `/tmp/calendar-day-overflow-${scenario.label}.png` });
			}

			// Wheel scroll inside and outside the open dialog leaves window.scrollY unchanged
			const { width, height } = scenario.contextOptions.viewport;
			await page.mouse.move(width / 2, height / 2);
			await page.mouse.wheel(0, 500);
			await page.mouse.move(10, 10);
			await page.mouse.wheel(0, 500);
			await page.waitForTimeout(80);
			const scrollYAfterWheel = await page.evaluate(() => window.scrollY);
			assert.equal(
				scrollYAfterWheel - openMetrics.scrollYBefore,
				0,
				`${scenario.label}: wheel scroll behind open CalendarDayOverflow must move window.scrollY by 0px`
			);

			// Clicking inside the dialog keeps it open
			assert.ok(openMetrics.rect);
			await page.mouse.click(
				(openMetrics.rect.left + openMetrics.rect.right) / 2,
				openMetrics.rect.top + 20
			);
			assert.equal(
				await page.evaluate(() => Boolean(document.querySelector('dialog')?.hasAttribute('open'))),
				true,
				`${scenario.label}: clicking inside CalendarDayOverflow dialog must not dismiss it`
			);

			// 1. Backdrop click closes dialog, restores overflow, and restores trigger focus without scrolling
			await page.mouse.click(10, 10);
			await page.waitForSelector('dialog[open]', { state: 'hidden' });
			assert.equal(
				await page.evaluate(() => document.documentElement.style.overflow),
				'clip',
				`${scenario.label}: backdrop dismissal must restore prior overflow`
			);
			await page.waitForFunction(
				() => document.activeElement?.getAttribute('aria-haspopup') === 'dialog'
			);
			assert.equal(
				await page.evaluate(() => document.activeElement?.getAttribute('aria-haspopup')),
				'dialog',
				`${scenario.label}: backdrop dismissal must restore focus to trigger button`
			);

			// 2. Close button dismisses dialog, restores overflow, and restores trigger focus
			await trigger.click();
			await page.waitForSelector('dialog[open]');
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
			await page.locator('dialog button', { hasText: 'Close' }).click();
			await page.waitForSelector('dialog[open]', { state: 'hidden' });
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
			await page.waitForFunction(
				() => document.activeElement?.getAttribute('aria-haspopup') === 'dialog'
			);
			assert.equal(
				await page.evaluate(() => document.activeElement?.getAttribute('aria-haspopup')),
				'dialog',
				`${scenario.label}: Close button dismissal must restore focus to trigger button`
			);

			// 3. Escape key dismisses dialog, restores overflow, and restores trigger focus
			await trigger.click();
			await page.waitForSelector('dialog[open]');
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
			await page.keyboard.press('Escape');
			await page.waitForSelector('dialog[open]', { state: 'hidden' });
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
			await page.waitForFunction(
				() => document.activeElement?.getAttribute('aria-haspopup') === 'dialog'
			);
			assert.equal(
				await page.evaluate(() => document.activeElement?.getAttribute('aria-haspopup')),
				'dialog',
				`${scenario.label}: Escape dismissal must restore focus to trigger button`
			);

			// 4. Unmounting while open releases scroll lock cleanly
			await trigger.click();
			await page.waitForSelector('dialog[open]');
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
			await page.evaluate(() => /** @type {any} */ (window).__UNMOUNT_CALENDAR_OVERFLOW());
			assert.equal(
				await page.evaluate(() => document.documentElement.style.overflow),
				'clip',
				`${scenario.label}: unmounting while open must restore prior overflow`
			);
		} finally {
			await context.close();
		}
	}
});

test('LearnMediaUploader exposes search label and filter group, updates persistent live regions, locks scroll, dismisses on backdrop, and falls back focus on close', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		await page.route('**/api/learn/assets', (route) =>
			route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ ok: true })
			})
		);
		await page.route('**/api/learn/ai', (route) =>
			route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ altText: 'Evening cyclists riding in a protected bike lane' })
			})
		);

		await page.addInitScript(() => {
			Object.defineProperty(navigator, 'clipboard', {
				configurable: true,
				value: {
					writeText: async (text) => {
						/** @type {any} */ (window).__LAST_COPIED_TEXT = text;
					}
				}
			});
		});

		await page.goto(`${harness.origin}/__test/learn-media-uploader`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		// 1. Accessible search input label, decorative search icon, and filter group semantics
		const searchInput = page.getByRole('searchbox', { name: 'Search media library' });
		assert.equal(await searchInput.isVisible(), true);
		const searchIconAriaHidden = await page.evaluate(() => {
			const input = document.querySelector('input[type="search"]');
			const icon = input?.closest('label')?.querySelector('svg');
			return icon?.getAttribute('aria-hidden') || null;
		});
		assert.equal(
			searchIconAriaHidden,
			'true',
			'expected decorative IconSearch inside search label to have aria-hidden="true"'
		);

		const filterGroup = page.getByRole('group', { name: 'Filter media files' });
		assert.equal(await filterGroup.isVisible(), true);
		assert.equal(
			await filterGroup.getByRole('button', { name: 'All files' }).getAttribute('aria-pressed'),
			'true'
		);

		// 2. Persistent live region updates in place on Insert and Copy without mounting a new role="status" node
		const initialLiveRegionCount = await page.evaluate(() => {
			const nodes = document.querySelectorAll('section [role="status"][aria-live="polite"]');
			/** @type {any} */ (window).__SECTION_LIVE_REGION = nodes[0] || null;
			return nodes.length;
		});
		assert.equal(initialLiveRegionCount, 1, 'expected a single persistent live region in section');

		await page
			.getByRole('button', { name: /^Insert\s*,\s*protected-lane-dusk\.jpg into article$/i })
			.click();
		const afterInsertLive = await page.evaluate(() => {
			const nodes = document.querySelectorAll('section [role="status"][aria-live="polite"]');
			const checkIcon = nodes[0]?.querySelector('svg');
			return {
				count: nodes.length,
				sameNode: nodes[0] === /** @type {any} */ (window).__SECTION_LIVE_REGION,
				text: nodes[0]?.textContent?.trim() || '',
				checkAriaHidden: checkIcon?.getAttribute('aria-hidden') || null
			};
		});
		assert.equal(afterInsertLive.count, 1, 'expected no extra role="status" node after insert');
		assert.equal(
			afterInsertLive.sameNode,
			true,
			'expected insert to update the existing live region'
		);
		assert.match(afterInsertLive.text, /protected-lane-dusk\.jpg inserted into the article\./);
		assert.equal(
			afterInsertLive.checkAriaHidden,
			'true',
			'expected decorative IconCheck inside copied/inserted notice to have aria-hidden="true"'
		);

		// 3. Open preview dialog -> scroll lock acquired, persistent dialog live region updates on Draft with AI and Copy
		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});

		const imagePreviewTrigger = page.getByRole('button', {
			name: /^Preview\s*,\s*protected-lane-dusk\.jpg$/i
		});
		await imagePreviewTrigger.click();
		await page.waitForSelector('dialog[open]');

		const openDialogInfo = await page.evaluate(() => {
			const dialog = /** @type {HTMLDialogElement | null} */ (
				document.querySelector('dialog[open]')
			);
			const liveNodes = dialog?.querySelectorAll('[role="status"][aria-live="polite"]') ?? [];
			/** @type {any} */ (window).__DIALOG_LIVE_REGION = liveNodes[0] || null;
			const rect = dialog ? dialog.getBoundingClientRect() : null;
			return {
				overflow: document.documentElement.style.overflow,
				liveNodeCount: liveNodes.length,
				rect: rect
					? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
					: null
			};
		});
		assert.equal(openDialogInfo.overflow, 'hidden');
		assert.equal(
			openDialogInfo.liveNodeCount,
			1,
			'expected a persistent role="status" live region inside the preview dialog'
		);

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.screenshot({ path: '/tmp/learn-media-uploader-preview-dialog.png' });
		}

		// Copy markdown inside preview updates the persistent section live region without mounting a new node
		await page
			.locator('dialog[open]')
			.getByRole('button', { name: /^Copy markdown/i })
			.click();
		await page.waitForFunction(() => {
			const node = /** @type {any} */ (window).__SECTION_LIVE_REGION;
			return Boolean(node && /protected-lane-dusk\.jpg copied\./.test(node.textContent || ''));
		});
		const afterCopyLive = await page.evaluate(() => {
			const nodes = document.querySelectorAll('section [role="status"][aria-live="polite"]');
			return {
				count: nodes.length,
				sameNode: nodes[0] === /** @type {any} */ (window).__SECTION_LIVE_REGION,
				text: nodes[0]?.textContent?.trim() || ''
			};
		});
		assert.equal(afterCopyLive.count, 1);
		assert.equal(afterCopyLive.sameNode, true, 'expected copy to update the existing live region');
		assert.match(afterCopyLive.text, /protected-lane-dusk\.jpg copied\./);

		// Draft with AI updates the persistent dialog live region in place
		await page
			.locator('dialog[open]')
			.getByRole('button', { name: /^Draft with AI/i })
			.click();
		await page.waitForFunction(() => {
			const node = /** @type {any} */ (window).__DIALOG_LIVE_REGION;
			return Boolean(node && /AI drafted alt text/.test(node.textContent || ''));
		});
		const afterDraftDialogLive = await page.evaluate(() => {
			const nodes = document.querySelectorAll('dialog[open] [role="status"][aria-live="polite"]');
			return {
				count: nodes.length,
				sameNode: nodes[0] === /** @type {any} */ (window).__DIALOG_LIVE_REGION
			};
		});
		assert.equal(afterDraftDialogLive.count, 1);
		assert.equal(
			afterDraftDialogLive.sameNode,
			true,
			'expected preview dialog status notice to update its existing live region node'
		);

		// Clicking inside the preview dialog keeps it open
		assert.ok(openDialogInfo.rect);
		await page.mouse.click(
			(openDialogInfo.rect.left + openDialogInfo.rect.right) / 2,
			openDialogInfo.rect.top + 20
		);
		assert.equal(await page.locator('dialog[open]').count(), 1);

		// 4. Backdrop click dismisses preview dialog, restores prior overflow, and restores trigger focus
		await page.mouse.click(4, 4);
		await page.waitForSelector('dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		await page.waitForFunction(() =>
			/Preview.*protected-lane-dusk\.jpg/.test(document.activeElement?.textContent?.trim() || '')
		);
		assert.match(
			(await page.evaluate(() => document.activeElement?.textContent?.trim() || '')) || '',
			/Preview.*protected-lane-dusk\.jpg/
		);

		// 5. Escape dismissal still restores overflow and trigger focus
		await imagePreviewTrigger.click();
		await page.waitForSelector('dialog[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		await page.keyboard.press('Escape');
		await page.waitForSelector('dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		await page.waitForFunction(() =>
			/Preview.*protected-lane-dusk\.jpg/.test(document.activeElement?.textContent?.trim() || '')
		);
		assert.match(
			(await page.evaluate(() => document.activeElement?.textContent?.trim() || '')) || '',
			/Preview.*protected-lane-dusk\.jpg/
		);

		// 6. Focus restoration falls back to search input when trigger disconnects while dialog is open
		await imagePreviewTrigger.click();
		await page.waitForSelector('dialog[open]');
		await page.evaluate(() => {
			const buttons = Array.from(document.querySelectorAll('section button'));
			const trigger = buttons.find((btn) =>
				/Preview.*protected-lane-dusk\.jpg/.test(btn.textContent || '')
			);
			trigger?.remove();
		});
		await page.getByRole('button', { name: 'Close media preview' }).click();
		await page.waitForSelector('dialog[open]', { state: 'hidden' });
		await page.waitForFunction(() => document.activeElement?.getAttribute('type') === 'search');
		assert.equal(
			await page.evaluate(() => document.activeElement?.getAttribute('type')),
			'search',
			'expected focus fallback to media search input when preview trigger disconnects'
		);

		// 7. Focus restoration falls back to upload input when both trigger and search input are unavailable
		const pdfPreviewTrigger = page.getByRole('button', {
			name: /^Preview\s*,\s*safety-brief\.pdf$/i
		});
		await pdfPreviewTrigger.click();
		await page.waitForSelector('dialog[open]');
		await page.evaluate(() => {
			const buttons = Array.from(document.querySelectorAll('section button'));
			const trigger = buttons.find((btn) =>
				/Preview.*safety-brief\.pdf/.test(btn.textContent || '')
			);
			trigger?.remove();
			const search = document.querySelector('input[type="search"]');
			search?.setAttribute('disabled', '');
		});
		await page.getByRole('button', { name: 'Close media preview' }).click();
		await page.waitForSelector('dialog[open]', { state: 'hidden' });
		await page.waitForFunction(() => document.activeElement?.getAttribute('type') === 'file');
		assert.equal(
			await page.evaluate(() => document.activeElement?.getAttribute('type')),
			'file',
			'expected focus fallback to file upload input when trigger and search input are unavailable'
		);

		// 8. Unmounting while preview dialog is open releases document scroll lock
		await page
			.getByRole('button', { name: /^Insert\s*,\s*safety-brief\.pdf into article$/i })
			.waitFor();
		await page.evaluate(() => {
			// Re-enable search and open dialog via remaining card or fresh reload
			document.querySelector('input[type="search"]')?.removeAttribute('disabled');
		});
		await page.goto(`${harness.origin}/__test/learn-media-uploader`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});
		await page.getByRole('button', { name: /^Preview\s*,\s*protected-lane-dusk\.jpg$/i }).click();
		await page.waitForSelector('dialog[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		await page.evaluate(() => /** @type {any} */ (window).__UNMOUNT_LEARN_MEDIA());
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'clip',
			'expected unmounting LearnMediaUploader while preview dialog is open to release scroll lock'
		);
	} finally {
		await context.close();
	}
});

test('SmsPreferencesSheet uses reference-counted scroll lock, backdrop bounds check, and restores focus across Re-enable -> Manage swap and blocked fallback', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();
	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });

	try {
		const page = await context.newPage();
		let nextPutStatus = 'active';
		await page.route('**/api/sms/preferences', async (route) => {
			if (route.request().method() === 'GET') {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({
						preferences: {
							phone: '+14805550199',
							status: 'unsubscribed',
							ride_reminders: false,
							admin_messages: false
						}
					})
				});
				return;
			}
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					preferences: {
						phone: '+14805550199',
						status: nextPutStatus,
						ride_reminders: nextPutStatus === 'active',
						admin_messages: false
					}
				})
			});
		});

		await page.goto(`${harness.origin}/__test/sms-preferences-sheet`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		const reenableBtn = page.getByRole('button', { name: 'Re-enable SMS' });
		await reenableBtn.waitFor();

		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});

		// 1. Stacked scroll lock stays hidden until outer lock releases, and interior click stays open
		await page.evaluate(() => /** @type {any} */ (window).__SMS_ACQUIRE_OUTER_LOCK());
		await reenableBtn.click();
		await page.waitForSelector('dialog.sms-preferences-sheet[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');

		const dialogRect = await page.evaluate(() => {
			const rect = document
				.querySelector('dialog.sms-preferences-sheet[open]')
				?.getBoundingClientRect();
			return rect
				? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
				: null;
		});
		assert.ok(dialogRect);
		await page.mouse.click((dialogRect.left + dialogRect.right) / 2, dialogRect.top + 16);
		assert.equal(await page.locator('dialog.sms-preferences-sheet[open]').count(), 1);

		// Backdrop click dismisses sheet, keeps outer scroll lock active, and restores focus to Re-enable SMS
		await page.mouse.click(4, 4);
		await page.waitForSelector('dialog.sms-preferences-sheet[open]', { state: 'hidden' });
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'hidden',
			'expected outer scroll lock to remain active after SmsPreferencesSheet closes'
		);
		await page.waitForFunction(
			() => document.activeElement?.textContent?.trim() === 'Re-enable SMS'
		);

		await page.evaluate(() => /** @type {any} */ (window).__SMS_RELEASE_OUTER_LOCK());
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

		// 2. Escape restores focus to Re-enable SMS
		await reenableBtn.click();
		await page.waitForSelector('dialog.sms-preferences-sheet[open]');
		await page.keyboard.press('Escape');
		await page.waitForSelector('dialog.sms-preferences-sheet[open]', { state: 'hidden' });
		await page.waitForFunction(
			() => document.activeElement?.textContent?.trim() === 'Re-enable SMS'
		);
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

		// 3. Saving preferences swaps Re-enable SMS -> Manage SMS and focuses Manage SMS instead of document.body
		await reenableBtn.click();
		await page.waitForSelector('dialog.sms-preferences-sheet[open]');
		await page.locator('dialog input[role="switch"]').first().click();
		await page.locator('dialog input.sms-consent-box').check();
		await page.getByRole('button', { name: 'Save SMS preferences' }).click();
		await page.waitForSelector('dialog.sms-preferences-sheet[open]', { state: 'hidden' });
		await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Manage SMS');
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent?.trim()),
			'Manage SMS',
			'expected focus to land on Manage SMS after Re-enable SMS unmounts'
		);
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

		// 4. Transitioning to blocked status falls back to the banner mailto link
		nextPutStatus = 'blocked';
		await page.getByRole('button', { name: 'Manage SMS' }).click();
		await page.waitForSelector('dialog.sms-preferences-sheet[open]');
		await page.locator('dialog input[role="switch"]').first().click();
		await page.getByRole('button', { name: 'Turn off ride SMS' }).click();
		await page.waitForSelector('dialog.sms-preferences-sheet[open]', { state: 'hidden' });
		await page.waitForFunction(
			() => document.activeElement?.getAttribute('href') === 'mailto:hi@3fp.org'
		);
		assert.equal(
			await page.evaluate(() => document.activeElement?.getAttribute('href')),
			'mailto:hi@3fp.org'
		);

		// 5. Unmounting while open releases scroll lock
		await page.goto(`${harness.origin}/__test/sms-preferences-sheet`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		await page.getByRole('button', { name: 'Re-enable SMS' }).waitFor();
		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});
		await page.getByRole('button', { name: 'Re-enable SMS' }).click();
		await page.waitForSelector('dialog.sms-preferences-sheet[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		await page.evaluate(() => /** @type {any} */ (window).__UNMOUNT_SMS_SHEET());
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
	} finally {
		await context.close();
	}
});

test('MicrositeGalleryLightbox uses reference-counted scroll lock, panel-sized backdrop clicks, and restores trigger focus', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();
	const context = await browser.newContext({
		viewport: { width: 1280, height: 800 },
		reducedMotion: 'reduce'
	});

	try {
		const page = await context.newPage();
		await page.goto(`${harness.origin}/__test/microsite-lightbox`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});

		// 1. Stacked scroll lock + panel-sized dialog rect + interior click stays open + backdrop click closes & restores focus
		await page.evaluate(() => /** @type {any} */ (window).__LIGHTBOX_ACQUIRE_OUTER_LOCK());
		await page.locator('#photo-trigger-active').click();
		await page.waitForSelector('dialog.lightbox-dialog[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');

		const bounds = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.lightbox-dialog[open]');
			const panel = dialog?.querySelector('.lightbox-panel');
			const dRect = dialog?.getBoundingClientRect();
			const pRect = panel?.getBoundingClientRect();
			return {
				dialog: dRect
					? { left: dRect.left, top: dRect.top, width: dRect.width, height: dRect.height }
					: null,
				panel: pRect
					? { left: pRect.left, top: pRect.top, width: pRect.width, height: pRect.height }
					: null
			};
		});
		assert.ok(bounds.dialog && bounds.panel);
		assert.ok(
			bounds.dialog.left > 0 && bounds.dialog.top > 0,
			`Expected dialog.lightbox-dialog to be sized to visible panel box with backdrop margin, got ${JSON.stringify(bounds.dialog)}`
		);
		assert.ok(Math.abs(bounds.dialog.width - bounds.panel.width) <= 2);
		assert.ok(Math.abs(bounds.dialog.height - bounds.panel.height) <= 2);

		// Clicking inside the panel keeps lightbox open
		await page.mouse.click(bounds.panel.left + 40, bounds.panel.top + 100);
		assert.equal(await page.locator('dialog.lightbox-dialog[open]').count(), 1);

		// Clicking outside the panel on the native backdrop closes lightbox and returns focus to photo trigger 1
		await page.mouse.click(2, 2);
		await page.waitForFunction(() => !document.querySelector('dialog.lightbox-dialog[open]'));
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'hidden',
			'expected outer scroll lock to remain active after lightbox closes'
		);
		await page.waitForFunction(() => document.activeElement?.id === 'photo-trigger-active');

		await page.evaluate(() => /** @type {any} */ (window).__LIGHTBOX_RELEASE_OUTER_LOCK());
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

		// 2. Close button and Escape restore focus when returnFocusEl prop is provided
		await page.locator('#photo-trigger-prop').click();
		await page.waitForSelector('dialog.lightbox-dialog[open]');
		await page.locator('button.lightbox-close').click();
		await page.waitForFunction(() => !document.querySelector('dialog.lightbox-dialog[open]'));
		await page.waitForFunction(() => document.activeElement?.id === 'photo-trigger-prop');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

		await page.locator('#photo-trigger-prop').click();
		await page.waitForSelector('dialog.lightbox-dialog[open]');
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.lightbox-dialog[open]'));
		await page.waitForFunction(() => document.activeElement?.id === 'photo-trigger-prop');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

		// 3. Unmounting while open releases scroll lock
		await page.locator('#photo-trigger-active').click();
		await page.waitForSelector('dialog.lightbox-dialog[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		await page.evaluate(() => /** @type {any} */ (window).__UNMOUNT_LIGHTBOX());
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
	} finally {
		await context.close();
	}
});

test('DesignGallery locks scroll with reference counting, sets overscroll-behavior contain, handles backdrop clicks, and restores trigger or fallback focus', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();
	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });

	try {
		const page = await context.newPage();
		await page.goto(`${harness.origin}/__test/design-gallery`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});

		const firstPreviewBtn = page.locator('article#asset-poster-space button.image-button');
		await firstPreviewBtn.waitFor();

		// 1. Stacked scroll lock + overscroll-behavior: contain + interior vs backdrop clicks
		await page.evaluate(() => /** @type {any} */ (window).__GALLERY_ACQUIRE_OUTER_LOCK());
		await firstPreviewBtn.click();
		await page.waitForSelector('dialog[open]');

		const openInfo = await page.evaluate(() => {
			const dialog = document.querySelector('dialog[open]');
			const rect = dialog?.getBoundingClientRect();
			return {
				overflow: document.documentElement.style.overflow,
				overscroll: dialog ? getComputedStyle(dialog).overscrollBehavior : '',
				rect: rect
					? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
					: null
			};
		});
		assert.equal(openInfo.overflow, 'hidden');
		assert.equal(openInfo.overscroll, 'contain');
		assert.ok(openInfo.rect);

		// Interior click keeps preview dialog open
		await page.mouse.click((openInfo.rect.left + openInfo.rect.right) / 2, openInfo.rect.top + 20);
		assert.equal(await page.locator('dialog[open]').count(), 1);

		// Backdrop click dismisses dialog, preserves outer lock, and restores trigger focus
		await page.mouse.click(4, 4);
		await page.waitForSelector('dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		await page.waitForFunction(
			() => document.activeElement?.closest('article')?.id === 'asset-poster-space'
		);

		await page.evaluate(() => /** @type {any} */ (window).__GALLERY_RELEASE_OUTER_LOCK());
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

		// 2. Escape dismisses and restores trigger focus
		await firstPreviewBtn.click();
		await page.waitForSelector('dialog[open]');
		await page.keyboard.press('Escape');
		await page.waitForSelector('dialog[open]', { state: 'hidden' });
		await page.waitForFunction(
			() => document.activeElement?.closest('article')?.id === 'asset-poster-space'
		);
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

		// 3. When active filter hides the trigger card while dialog is open, focus falls back to a visible gallery preview button
		await firstPreviewBtn.click();
		await page.waitForSelector('dialog[open]');
		await page.evaluate(() => /** @type {any} */ (window).__GALLERY_SET_FILTER('card', 'All'));
		await page.getByRole('button', { name: 'Close preview' }).click();
		await page.waitForSelector('dialog[open]', { state: 'hidden' });
		await page.waitForFunction(
			() => document.activeElement?.closest('article')?.id === 'asset-card-lights'
		);

		// 4. When filters hide all cards while dialog is open, focus falls back to the Format <select>
		await page.locator('article#asset-card-lights button.image-button').click();
		await page.waitForSelector('dialog[open]');
		await page.evaluate(() =>
			/** @type {any} */ (window).__GALLERY_SET_FILTER('card', '01-give-people-space')
		);
		await page.keyboard.press('Escape');
		await page.waitForSelector('dialog[open]', { state: 'hidden' });
		await page.waitForFunction(() => document.activeElement?.tagName === 'SELECT');

		// 5. Unmounting while open releases scroll lock
		await page.evaluate(() => /** @type {any} */ (window).__GALLERY_SET_FILTER('All', 'All'));
		await firstPreviewBtn.click();
		await page.waitForSelector('dialog[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		await page.evaluate(() => /** @type {any} */ (window).__UNMOUNT_DESIGN_GALLERY());
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
	} finally {
		await context.close();
	}
});

test('Group photo lightboxes lock scroll, dismiss only on backdrop, restore focus with fallback, and render 44px close buttons on touch devices', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	const lightboxCases = [
		{
			label: 'GroupAssetShowcase',
			path: '/__test/group-asset-showcase',
			triggerName: /Dawn Rollout/i,
			closeName: 'Close lightbox',
			unmountFn: '__UNMOUNT_ASSET_SHOWCASE',
			fallbackSelector: 'input[type="search"]'
		},
		{
			label: 'GroupAssetsPage',
			path: '/__test/group-assets-page',
			triggerName: /Preview Canal Path Sunrise/i,
			closeName: 'Close lightbox',
			unmountFn: '__UNMOUNT_ASSETS_PAGE',
			fallbackSelector: 'input[type="search"], button, a[href]'
		},
		{
			label: 'GroupAssetManager',
			path: '/__test/group-asset-manager',
			triggerName: /Group Ride Start/i,
			closeName: 'Close image preview',
			unmountFn: '__UNMOUNT_ASSET_MANAGER',
			fallbackSelector: 'button.tab-button'
		}
	];

	for (const item of lightboxCases) {
		const context = await browser.newContext({
			viewport: { width: 390, height: 844 },
			hasTouch: true,
			isMobile: true
		});
		const page = await context.newPage();
		try {
			await page.goto(`${harness.origin}${item.path}`, { waitUntil: 'networkidle' });
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
			await page.locator(item.fallbackSelector).first().waitFor({ state: 'visible' });
			await page.evaluate(() => {
				document.documentElement.style.overflow = 'clip';
			});

			const trigger = page.getByRole('button', { name: item.triggerName }).first();
			await trigger.click();
			await page.waitForSelector('dialog[open]');

			const metrics = await page.evaluate((closeLabel) => {
				const dialog = /** @type {HTMLDialogElement | null} */ (
					document.querySelector('dialog[open]')
				);
				const closeBtn = dialog?.querySelector(`button[aria-label="${closeLabel}"]`);
				const btnRect = closeBtn ? closeBtn.getBoundingClientRect() : null;
				const dialogRect = dialog ? dialog.getBoundingClientRect() : null;
				return {
					overflow: document.documentElement.style.overflow,
					closeWidth: btnRect?.width ?? 0,
					closeHeight: btnRect?.height ?? 0,
					rect: dialogRect
						? {
								left: dialogRect.left,
								top: dialogRect.top,
								right: dialogRect.right,
								bottom: dialogRect.bottom
							}
						: null
				};
			}, item.closeName);

			assert.equal(metrics.overflow, 'hidden', `${item.label}: expected scroll lock while open`);
			assert.ok(
				metrics.closeWidth >= 43.5 && metrics.closeHeight >= 43.5,
				`${item.label}: expected >=44px close button under coarse pointer, got ${metrics.closeWidth}x${metrics.closeHeight}`
			);

			if (process.env.CAPTURE_PR_SCREENSHOTS === '1' && item.label === 'GroupAssetShowcase') {
				await page.screenshot({ path: '/tmp/group-asset-showcase-lightbox-touch.png' });
			}

			// Clicking inside dialog must not close it
			assert.ok(metrics.rect);
			await page.mouse.click((metrics.rect.left + metrics.rect.right) / 2, metrics.rect.top + 16);
			assert.equal(
				await page.locator('dialog[open]').count(),
				1,
				`${item.label}: clicking inside lightbox must not close it`
			);

			// Clicking outside dialog on backdrop closes it and restores overflow + focus
			await page.mouse.click(2, 2);
			await page.waitForSelector('dialog[open]', { state: 'hidden' });
			await page.waitForFunction(() => {
				const active = document.activeElement;
				return (
					document.documentElement.style.overflow === 'clip' &&
					Boolean(active && active !== document.body && !active.closest('dialog'))
				);
			});
			assert.equal(
				await page.evaluate(() => document.documentElement.style.overflow),
				'clip',
				`${item.label}: backdrop click must restore prior overflow`
			);

			// Re-open, disconnect trigger, close -> focus falls back to a connected control
			await trigger.click();
			await page.waitForSelector('dialog[open]');
			if (item.label === 'GroupAssetManager') {
				await page.evaluate(() => /** @type {any} */ (window).__REMOVE_ASSET_ITEM('m1'));
			} else {
				await trigger.evaluate((el) => el.remove());
			}
			await page.getByRole('button', { name: item.closeName }).click();
			await page.waitForSelector('dialog[open]', { state: 'hidden' });
			await page.waitForFunction(() => {
				const active = document.activeElement;
				return (
					document.documentElement.style.overflow === 'clip' &&
					Boolean(active && active !== document.body && !active.closest('dialog'))
				);
			});
			const fallbackMatched = await page.evaluate(
				(sel) => Boolean(document.activeElement?.matches(sel)),
				item.fallbackSelector
			);
			assert.equal(
				fallbackMatched,
				true,
				`${item.label}: expected focus fallback matching ${item.fallbackSelector}`
			);

			// Reload, re-open, unmount while open -> releases scroll lock
			await page.goto(`${harness.origin}${item.path}`, { waitUntil: 'networkidle' });
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
			await page.evaluate(() => {
				document.documentElement.style.overflow = 'clip';
			});
			await page.getByRole('button', { name: item.triggerName }).first().click();
			await page.waitForSelector('dialog[open]');
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
			await page.evaluate((fnName) => /** @type {any} */ (window)[fnName](), item.unmountFn);
			assert.equal(
				await page.evaluate(() => document.documentElement.style.overflow),
				'clip',
				`${item.label}: unmounting while open must release scroll lock`
			);
		} finally {
			await context.close();
		}
	}
});

test('GroupEmailCanvas mobilePaletteDialog locks documentElement scroll, ignores p-4 inner-padding clicks, dismisses on backdrop, and restores focus with fallback', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	const context = await browser.newContext({ viewport: { width: 375, height: 667 } });
	const page = await context.newPage();
	try {
		await page.goto(`${harness.origin}/__test/group-email-canvas`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});

		await page.click('#open-mobile-palette-btn');
		await page.waitForSelector('dialog#email-content-library[open]');

		const openMetrics = await page.evaluate(() => {
			const dialog = /** @type {HTMLDialogElement | null} */ (
				document.querySelector('dialog#email-content-library')
			);
			const rect = dialog ? dialog.getBoundingClientRect() : null;
			return {
				rootOverflow: document.documentElement.style.overflow,
				bodyOverflow: document.body.style.overflow,
				rect: rect
					? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
					: null
			};
		});

		assert.equal(openMetrics.rootOverflow, 'hidden');
		assert.equal(openMetrics.bodyOverflow, '');
		assert.ok(openMetrics.rect);

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.screenshot({ path: '/tmp/group-email-canvas-mobile-palette.png' });
		}

		// Click inside the 16px (p-4) inner padding directly on the <dialog> element -> must NOT dismiss
		await page.mouse.click(openMetrics.rect.left + 6, openMetrics.rect.top + 6);
		assert.equal(
			await page.locator('dialog#email-content-library[open]').count(),
			1,
			'Clicking inside mobilePaletteDialog p-4 inner padding must not dismiss the dialog'
		);

		// Click outside dialog rect on backdrop -> MUST dismiss, restore overflow, and restore focus to trigger
		await page.mouse.click(openMetrics.rect.left + 20, Math.max(4, openMetrics.rect.top - 24));
		await page.waitForSelector('dialog#email-content-library[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		await page.waitForFunction(() => document.activeElement?.id === 'open-mobile-palette-btn');

		// Re-open, remove trigger, close -> falls back focus instead of document.body
		await page.click('#open-mobile-palette-btn');
		await page.waitForSelector('dialog#email-content-library[open]');
		await page.evaluate(() => /** @type {any} */ (window).__HIDE_EMAIL_TRIGGER());
		await page.getByRole('button', { name: 'Close content library' }).click();
		await page.waitForSelector('dialog#email-content-library[open]', { state: 'hidden' });
		await page.waitForFunction(() => {
			const active = document.activeElement;
			return Boolean(active && active !== document.body && !active.closest('dialog'));
		});

		// Reload, open, unmount -> releases scroll lock
		await page.goto(`${harness.origin}/__test/group-email-canvas`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});
		await page.click('#open-mobile-palette-btn');
		await page.waitForSelector('dialog#email-content-library[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		await page.evaluate(() => /** @type {any} */ (window).__UNMOUNT_EMAIL_CANVAS());
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
	} finally {
		await context.close();
	}
});

test('GroupSocialManager composerDialog locks scroll, preserves stacked ConfirmDialog scroll lock, and restores focus after unmount', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		await page.route('**/api/groups/**', (route) => {
			const url = route.request().url();
			if (url.includes('/social/posts') || url.includes('/social/library')) {
				return route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ data: [] })
				});
			}
			if (url.includes('/social/comments')) {
				return route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ data: { comments: [], total: 0 } })
				});
			}
			return route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					data: {
						accounts: [
							{
								id: 'acc-1',
								platform: 'facebook',
								status: 'active',
								account_name: 'Tempe Riders'
							}
						],
						posts: [],
						comments: [],
						total: 0,
						pendingConnections: []
					}
				})
			});
		});

		await page.goto(`${harness.origin}/__test/group-social-manager`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});

		const newPostBtn = page.getByRole('button', { name: /New post|Schedule/i }).first();
		await newPostBtn.click();
		await page.waitForSelector('dialog.composer-dialog[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');

		// Make composer dirty and trigger stacked ConfirmDialog
		const captionInput = page.locator('dialog.composer-dialog textarea').first();
		await captionInput.fill('Drafting a weekend group ride announcement');
		await page.keyboard.press('Escape');
		await page.waitForSelector('dialog.confirm-dialog[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');

		// Clicking "Keep editing" closes ConfirmDialog while keeping composerDialog scroll lock active
		await page.getByRole('button', { name: 'Keep editing' }).click();
		await page.waitForSelector('dialog.confirm-dialog[open]', { state: 'hidden' });
		assert.equal(await page.locator('dialog.composer-dialog[open]').count(), 1);
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'hidden',
			'Stacked ConfirmDialog cancel must preserve composerDialog scroll lock'
		);

		// Clicking "Discard changes" closes both dialogs, releases scroll lock, and restores focus post-unmount
		await page.keyboard.press('Escape');
		await page.waitForSelector('dialog.confirm-dialog[open]');
		await page.getByRole('button', { name: 'Discard changes' }).click();
		await page.waitForSelector('dialog.composer-dialog', { state: 'detached' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		await page.waitForFunction(() =>
			Boolean(document.activeElement && document.activeElement !== document.body)
		);

		// Re-open, unmount while open -> releases scroll lock
		await newPostBtn.click();
		await page.waitForSelector('dialog.composer-dialog[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		await page.evaluate(() => /** @type {any} */ (window).__UNMOUNT_SOCIAL_MANAGER());
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
	} finally {
		await context.close();
	}
});

test('Accounting syncDetailsDialog centers with m-auto, locks scroll, resets on close, and news deleteDialogEl falls back focus', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	// 1. Accounting syncDetailsDialog
	const accountingCtx = await browser.newContext({
		viewport: { width: 1280, height: 800 },
		reducedMotion: 'reduce'
	});
	const accountingPage = await accountingCtx.newPage();
	try {
		await accountingPage.goto(`${harness.origin}/__test/group-accounting`, {
			waitUntil: 'networkidle'
		});
		await accountingPage.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		await accountingPage.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});

		await accountingPage
			.getByRole('button', { name: /Bank Feeds/i })
			.first()
			.click();
		await accountingPage.locator('button[aria-expanded]').first().click();
		const detailsBtn = accountingPage.getByRole('button', { name: /View details/i }).first();
		await detailsBtn.waitFor({ state: 'visible' });
		await detailsBtn.click();
		await accountingPage.waitForSelector('dialog[open]');

		const metrics = await accountingPage.evaluate(() => {
			const dialog = /** @type {HTMLDialogElement | null} */ (
				document.querySelector('dialog[open]')
			);
			const rect = dialog ? dialog.getBoundingClientRect() : null;
			return {
				overflow: document.documentElement.style.overflow,
				rect: rect
					? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
					: null,
				viewportWidth: window.innerWidth,
				viewportHeight: window.innerHeight
			};
		});

		assert.equal(metrics.overflow, 'hidden');
		assert.ok(metrics.rect);
		const centerX = (metrics.rect.left + metrics.rect.right) / 2;
		const centerY = (metrics.rect.top + metrics.rect.bottom) / 2;
		assert.ok(
			Math.abs(centerX - metrics.viewportWidth / 2) <= 2,
			`Expected syncDetailsDialog horizontally centered (centerX=${centerX}, vw=${metrics.viewportWidth})`
		);
		assert.ok(
			Math.abs(centerY - metrics.viewportHeight / 2) <= 2,
			`Expected syncDetailsDialog vertically centered (centerY=${centerY}, vh=${metrics.viewportHeight})`
		);

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await accountingPage.screenshot({ path: '/tmp/accounting-sync-details-dialog-centered.png' });
		}

		// Backdrop click closes dialog, clears selectedSyncRun, restores overflow and focus
		await accountingPage.mouse.click(4, 4);
		await accountingPage.waitForFunction(() => {
			return (
				!document.querySelector('dialog[open]') &&
				!document.querySelector('#provider-sync-dialog-title') &&
				document.documentElement.style.overflow === 'clip'
			);
		});
		await accountingPage.waitForFunction(
			(trigger) => document.activeElement === trigger,
			await detailsBtn.elementHandle()
		);

		// Unmounting while open releases scroll lock
		await detailsBtn.click();
		await accountingPage.waitForSelector('dialog[open]');
		assert.equal(
			await accountingPage.evaluate(() => document.documentElement.style.overflow),
			'hidden'
		);
		await accountingPage.evaluate(() => /** @type {any} */ (window).__UNMOUNT_ACCOUNTING());
		assert.equal(
			await accountingPage.evaluate(() => document.documentElement.style.overflow),
			'clip'
		);
	} finally {
		await accountingCtx.close();
	}

	// 2. News deleteDialogEl
	const newsCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const newsPage = await newsCtx.newPage();
	try {
		await newsPage.goto(`${harness.origin}/__test/group-news`, { waitUntil: 'networkidle' });
		await newsPage.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		await newsPage.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});

		const deleteBtn = newsPage.getByRole('button', { name: /Delete/i }).first();
		await deleteBtn.click();
		await newsPage.waitForSelector('dialog[open]');
		assert.equal(await newsPage.evaluate(() => document.documentElement.style.overflow), 'hidden');

		// Backdrop click closes and restores overflow + trigger focus
		await newsPage.mouse.click(4, 4);
		await newsPage.waitForSelector('dialog[open]', { state: 'hidden' });
		assert.equal(await newsPage.evaluate(() => document.documentElement.style.overflow), 'clip');

		// Re-open, remove trigger button (simulating deletion), close -> focus falls back
		await deleteBtn.click();
		await newsPage.waitForSelector('dialog[open]');
		await deleteBtn.evaluate((el) => el.remove());
		await newsPage.locator('dialog[open]').getByRole('button', { name: 'Cancel' }).click();
		await newsPage.waitForSelector('dialog[open]', { state: 'hidden' });
		await newsPage.waitForFunction(() => {
			const active = document.activeElement;
			return Boolean(active && active !== document.body && !active.closest('dialog'));
		});

		// Reload, open, unmount -> releases scroll lock
		await newsPage.goto(`${harness.origin}/__test/group-news`, { waitUntil: 'networkidle' });
		await newsPage.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		await newsPage.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});
		await newsPage
			.getByRole('button', { name: /Delete/i })
			.first()
			.click();
		await newsPage.waitForSelector('dialog[open]');
		assert.equal(await newsPage.evaluate(() => document.documentElement.style.overflow), 'hidden');
		await newsPage.evaluate(() => /** @type {any} */ (window).__UNMOUNT_NEWS());
		assert.equal(await newsPage.evaluate(() => document.documentElement.style.overflow), 'clip');
	} finally {
		await newsCtx.close();
	}
});

test('admin workspace confirmation dialog locks scroll, dismisses on backdrop, blocks Escape while submitting, restores focus with fallbacks, and enforces 44px coarse-pointer targets', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	const context = await browser.newContext({
		viewport: { width: 1024, height: 800 },
		hasTouch: true,
		isMobile: true
	});
	const page = await context.newPage();
	try {
		await page.goto(`${harness.origin}/__test/admin-workspace`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
			/** @type {any} */ (window).__HOLD_SUBMIT = false;
			/** @type {any} */ (window).__RELEASE_SUBMIT = null;
			/** @type {any} */ (window).__CUSTOM_ENHANCE_HANDLER = async ({ action, formData }) => {
				if (/** @type {any} */ (window).__HOLD_SUBMIT) {
					await new Promise((resolve) => {
						/** @type {any} */ (window).__RELEASE_SUBMIT = resolve;
					});
				}
				if (String(action).includes('?/deleteAlias')) {
					return {
						type: 'success',
						status: 200,
						data: {
							aliasChange: {
								userId: String(formData.get('userKey') || ''),
								alias: String(formData.get('alias') || ''),
								added: false
							}
						}
					};
				}
				if (String(action).includes('?/deleteUser')) {
					return {
						type: 'success',
						status: 200,
						data: {
							deletedUserId: String(formData.get('userKey') || '')
						}
					};
				}
				return { type: 'success', status: 200, data: {} };
			};
		});

		// Select Alice and open Security tab
		await page.getByRole('button', { name: /Alice Rider/i }).click();
		await page.getByRole('button', { name: /Security/i }).click();

		// 1. Open Suspend confirmation dialog -> scroll locked and coarse-pointer buttons >= 44px
		const suspendBtn = page.getByRole('button', { name: /^Suspend$/i });
		await suspendBtn.click();
		await page.waitForSelector('dialog[open]');

		const openMetrics = await page.evaluate(() => {
			const dialog = /** @type {HTMLDialogElement | null} */ (
				document.querySelector('dialog[open]')
			);
			const closeBtn = dialog?.querySelector('button[aria-label="Close confirmation dialog"]');
			const footerButtons = Array.from(dialog?.querySelectorAll('button') ?? []).filter(
				(btn) => btn !== closeBtn
			);
			const closeRect = closeBtn?.getBoundingClientRect() ?? null;
			const rect = dialog?.getBoundingClientRect() ?? null;
			return {
				coarsePointer: window.matchMedia('(pointer: coarse)').matches,
				overflow: document.documentElement.style.overflow,
				closeWidth: closeRect?.width ?? 0,
				closeHeight: closeRect?.height ?? 0,
				footerHeights: footerButtons.map((btn) => btn.getBoundingClientRect().height),
				rect: rect
					? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
					: null
			};
		});

		assert.equal(
			openMetrics.overflow,
			'hidden',
			'expected scroll lock while workspace dialog open'
		);
		assert.equal(openMetrics.coarsePointer, true, 'expected coarse pointer media query');
		assert.ok(
			openMetrics.closeWidth >= 44 && openMetrics.closeHeight >= 44,
			`expected coarse-pointer close button >= 44x44px, got ${openMetrics.closeWidth}x${openMetrics.closeHeight}`
		);
		assert.ok(
			openMetrics.footerHeights.length === 2 && openMetrics.footerHeights.every((h) => h >= 44),
			`expected coarse-pointer footer buttons >= 44px tall, got ${JSON.stringify(openMetrics.footerHeights)}`
		);

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.screenshot({ path: '/tmp/admin-workspace-confirm-dialog.png' });
		}

		// Clicking inside the dialog does not dismiss it
		assert.ok(openMetrics.rect);
		await page.mouse.click(
			(openMetrics.rect.left + openMetrics.rect.right) / 2,
			openMetrics.rect.top + 20
		);
		assert.equal(await page.locator('dialog[open]').count(), 1);

		// 2. Backdrop click dismisses dialog, restores overflow, and restores focus to Suspend trigger
		await page.mouse.click(4, 4);
		await page.waitForSelector('dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		await page.waitForFunction(() => /Suspend/i.test(document.activeElement?.textContent || ''));

		// 3. Remove Alias: Escape is blocked while submitting; after removal, focus falls back to new alias input
		await page.getByRole('button', { name: /Aliases/i }).click();
		await page
			.getByRole('button', { name: /^Remove$/i })
			.first()
			.click();
		await page.waitForSelector('dialog[open]');

		await page.evaluate(() => {
			/** @type {any} */ (window).__HOLD_SUBMIT = true;
		});
		const aliasPhrase = await page.locator('dialog[open] code').textContent();
		await page.locator('dialog[open] input[name="confirmText"]').fill((aliasPhrase || '').trim());
		await page.getByRole('button', { name: 'Remove Alias' }).click();
		await page.waitForFunction(() =>
			Boolean(
				document
					.querySelector('dialog[open] button[aria-label="Close confirmation dialog"]')
					?.hasAttribute('disabled')
			)
		);

		// Escape and backdrop click are blocked while confirmSubmitting is true
		await page.keyboard.press('Escape');
		await page.mouse.click(4, 4);
		assert.equal(
			await page.locator('dialog[open]').count(),
			1,
			'expected Escape and backdrop click to be blocked while confirmSubmitting is true'
		);

		// Complete alias removal -> focus lands on new alias input instead of document.body
		await page.evaluate(() => {
			/** @type {any} */ (window).__HOLD_SUBMIT = false;
			/** @type {any} */ (window).__RELEASE_SUBMIT?.();
		});
		await page.waitForSelector('dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		await page.waitForFunction(
			() => document.activeElement?.getAttribute('aria-label') === 'New alias address'
		);
		assert.equal(
			await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
			'New alias address',
			'expected focus fallback to new alias input after removing alias'
		);

		// 4. Delete User: after deletion unmounts detail panel, focus falls back to search input
		await page.getByRole('button', { name: /Security/i }).click();
		await page.getByRole('button', { name: /^Delete User$/i }).click();
		await page.waitForSelector('dialog[open]');
		const deletePhrase = await page.locator('dialog[open] code').textContent();
		await page.locator('dialog[open] input[name="confirmText"]').fill((deletePhrase || '').trim());
		await page.locator('dialog[open] button[type="submit"]').click();
		await page.waitForSelector('dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		await page.waitForFunction(
			() => document.activeElement?.getAttribute('aria-label') === 'Search users'
		);
		assert.equal(
			await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
			'Search users',
			'expected focus fallback to search input after deleting selected user'
		);

		// 5. Unmounting while open releases scroll lock
		await page.getByRole('button', { name: /Bob Spoke/i }).click();
		await page.getByRole('button', { name: /Security/i }).click();
		await page.getByRole('button', { name: /^Suspend$/i }).click();
		await page.waitForSelector('dialog[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		await page.evaluate(() => /** @type {any} */ (window).__UNMOUNT_ADMIN_WORKSPACE());
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'clip',
			'expected unmounting workspace page while dialog is open to release scroll lock'
		);
	} finally {
		await context.close();
	}
});

test('admin outreach image editor dialog locks scroll across stacked mobile dialogs, dismisses on backdrop, blocks Escape while saving, and restores trigger focus', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	// Mobile viewport (< 64rem) so mobileDetailDialogEl and imageDialogEl stack
	const context = await browser.newContext({
		viewport: { width: 430, height: 844 },
		hasTouch: true,
		isMobile: true
	});
	const page = await context.newPage();
	try {
		await page.goto(`${harness.origin}/__test/admin-outreach`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
			/** @type {any} */ (window).__HOLD_ASSETS = false;
			/** @type {any} */ (window).__RELEASE_ASSETS = null;
			/** @type {any} */ (window).__CUSTOM_ENHANCE_HANDLER = async ({ action, formData }) => {
				if (String(action).includes('?/generate')) {
					return {
						type: 'success',
						status: 200,
						data: {
							selectedGroupId: String(formData.get('group_id') || ''),
							generatedMessage: 'Hello Tempe Sunset Riders!'
						}
					};
				}
				if (String(action).includes('?/updateAssets')) {
					if (/** @type {any} */ (window).__HOLD_ASSETS) {
						await new Promise((resolve) => {
							/** @type {any} */ (window).__RELEASE_ASSETS = resolve;
						});
					}
					return { type: 'success', status: 200, data: {} };
				}
				return { type: 'success', status: 200, data: {} };
			};
		});

		// 1. Open mobile detail sheet -> scroll lock #1 acquired
		await page.getByRole('button', { name: /Tempe Sunset Riders/i }).click();
		await page.waitForSelector('dialog[aria-label="Outreach details"][open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');

		// 2. Open stacked image editor dialog -> scroll lock #2 acquired
		const editLogoBtn = page.getByRole('button', { name: 'Edit logo' });
		await editLogoBtn.click();
		await page.waitForSelector('dialog[aria-labelledby="image-editor-heading"][open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.screenshot({ path: '/tmp/admin-outreach-image-dialog-mobile.png' });
		}

		// Wait for inline SVG to mark cropReady = true
		const saveBtn = page
			.locator('dialog[aria-labelledby="image-editor-heading"]')
			.getByRole('button', { name: /^Save$/i });
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog[aria-labelledby="image-editor-heading"]');
			const btn = Array.from(dialog?.querySelectorAll('button') ?? []).find((b) =>
				/Save/i.test(b.textContent || '')
			);
			return Boolean(btn && !btn.hasAttribute('disabled'));
		});

		// 3. Escape and backdrop click are blocked while savingAssets is true
		await page.evaluate(() => {
			/** @type {any} */ (window).__HOLD_ASSETS = true;
		});
		await saveBtn.click();
		await page.waitForFunction(() =>
			Boolean(
				document
					.querySelector(
						'dialog[aria-labelledby="image-editor-heading"] button[aria-label="Close image editor"]'
					)
					?.hasAttribute('disabled')
			)
		);
		await page.keyboard.press('Escape');
		await page.mouse.click(4, 4);
		assert.equal(
			await page.locator('dialog[aria-labelledby="image-editor-heading"][open]').count(),
			1,
			'expected Escape and backdrop click to be blocked while savingAssets is true'
		);

		// Release save
		await page.evaluate(() => {
			/** @type {any} */ (window).__HOLD_ASSETS = false;
			/** @type {any} */ (window).__RELEASE_ASSETS?.();
		});
		await page.waitForFunction(
			() =>
				!document
					.querySelector(
						'dialog[aria-labelledby="image-editor-heading"] button[aria-label="Close image editor"]'
					)
					?.hasAttribute('disabled')
		);

		// 4. Backdrop click dismisses image editor, keeps scroll locked for mobileDetailDialogEl, and restores focus to Edit logo
		await page.mouse.click(4, 4);
		await page.waitForSelector('dialog[aria-labelledby="image-editor-heading"][open]', {
			state: 'hidden'
		});
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'hidden',
			'expected document scroll to stay locked while underlying mobileDetailDialogEl remains open'
		);
		await page.waitForFunction(
			() => document.activeElement?.getAttribute('aria-label') === 'Edit logo'
		);
		assert.equal(
			await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
			'Edit logo',
			'expected focus to return to Edit logo button after image editor closes'
		);

		// 5. Closing mobileDetailDialogEl releases the final scroll lock
		await page.getByRole('button', { name: /Back/i }).click();
		await page.waitForSelector('dialog[aria-label="Outreach details"][open]', { state: 'hidden' });
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'clip',
			'expected prior document overflow to restore once all stacked outreach dialogs close'
		);

		// 6. Unmounting while stacked dialogs are open releases both locks cleanly
		await page.getByRole('button', { name: /Tempe Sunset Riders/i }).click();
		await page.waitForSelector('dialog[aria-label="Outreach details"][open]');
		await page.getByRole('button', { name: 'Edit cover' }).click();
		await page.waitForSelector('dialog[aria-labelledby="image-editor-heading"][open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		await page.evaluate(() => /** @type {any} */ (window).__UNMOUNT_ADMIN_OUTREACH());
		await page.waitForFunction(() => document.documentElement.style.overflow === 'clip');
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'clip',
			'expected unmounting outreach page while stacked dialogs are open to release all scroll locks'
		);
	} finally {
		await context.close();
	}
});

test('GlobalAssistant uses reference-counted scroll locking across stacked dialogs, safe same-page jump cleanup, and focus fallback', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	const context = await browser.newContext({ viewport: { width: 1024, height: 800 } });
	const page = await context.newPage();
	try {
		await page.route('**/api/ai/assistant', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					reply: 'Here is the target section on this page.',
					navigationTarget: {
						url: '/__test/global-assistant#target-section',
						label: 'Jump to target section'
					}
				})
			});
		});

		await page.goto(`${harness.origin}/__test/global-assistant`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});

		// 1. Open from external trigger, disconnect trigger while open, close -> falls back to toggle button
		await page.click('#external-assistant-trigger');
		await page.waitForSelector('#global-assistant-dialog');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');

		await page.evaluate(() => /** @type {any} */ (window).__HIDE_ASSISTANT_EXTERNAL_TRIGGER(true));
		await page.locator('#global-assistant-dialog button[aria-label="Close assistant"]').click();
		await page.waitForSelector('#global-assistant-dialog', { state: 'hidden' });
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'clip',
			'expected prior documentElement overflow to restore after assistant closes'
		);
		await page.waitForFunction(
			() => document.activeElement?.getAttribute('aria-haspopup') === 'dialog'
		);

		// 2. Same-page jump releases only the assistant lock and keeps an unrelated open dialog locked
		await page.evaluate(() => /** @type {any} */ (window).__ACQUIRE_UNRELATED_LOCK());
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');

		// Open assistant while unrelated dialog holds a lock, submit prompt to get same-page navigation target
		await page.locator('button[aria-haspopup="dialog"]').click();
		await page.waitForSelector('#global-assistant-dialog');
		await page.fill('#global-assistant-dialog textarea', 'Take me to the target section');
		await page.locator('#global-assistant-dialog button[type="submit"]').click();
		const jumpLink = page.locator('#global-assistant-dialog a', {
			hasText: 'Jump to target section'
		});
		await jumpLink.waitFor({ state: 'visible' });
		await jumpLink.click();
		await page.waitForSelector('#global-assistant-dialog', { state: 'hidden' });

		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'hidden',
			'same-page jump in GlobalAssistant must not clear scroll lock held by an unrelated open dialog'
		);

		// Closing the unrelated dialog restores the saved overflow value
		await page.evaluate(() => /** @type {any} */ (window).__RELEASE_UNRELATED_LOCK());
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'clip',
			'expected original documentElement overflow to restore once unrelated dialog closes'
		);
	} finally {
		await context.close();
	}
});

test('Root layout header wires aria-controls and mobile drawer uses reference-counted scroll lock and safe focus fallback', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
	await context.route('https://example.supabase.co/**', async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({
				user: {
					id: 'user-1',
					email: 'alex@example.com',
					user_metadata: { full_name: 'Alex Rider' }
				}
			})
		});
	});
	await context.route('**/api/v1/auth/session', async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({ ok: true })
		});
	});
	const page = await context.newPage();
	await page.addInitScript(() => {
		window.localStorage.setItem(
			'sb-example-auth-token',
			JSON.stringify({
				access_token: 'test-access-token',
				refresh_token: 'test-refresh-token',
				expires_in: 3600,
				expires_at: Math.floor(Date.now() / 1000) + 3600,
				token_type: 'bearer',
				user: {
					id: 'user-1',
					email: 'alex@example.com',
					user_metadata: { full_name: 'Alex Rider' }
				}
			})
		);
	});
	try {
		await page.goto(`${harness.origin}/__test/root-layout`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});

		// 1. Profile menu trigger wires aria-controls to the profile menu id
		const profileTrigger = page.locator('button.profile-trigger');
		assert.equal(await profileTrigger.getAttribute('aria-controls'), 'header-profile-menu');
		await profileTrigger.click();
		await page.waitForSelector('#header-profile-menu');
		assert.equal(await page.locator('#header-profile-menu').getAttribute('role'), 'menu');
		await profileTrigger.click();
		await page.waitForSelector('#header-profile-menu', { state: 'hidden' });

		// 2. Mobile menu button wires aria-controls to mobile navigation dialog and locks documentElement
		const mobileMenuBtn = page.locator('button[aria-label="Menu"]');
		assert.equal(await mobileMenuBtn.getAttribute('aria-controls'), 'mobile-navigation-dialog');
		await mobileMenuBtn.click();
		await page.waitForSelector('#mobile-navigation-dialog');
		assert.deepEqual(
			await page.evaluate(() => ({
				rootOverflow: document.documentElement.style.overflow,
				bodyOverflow: document.body.style.overflow
			})),
			{ rootOverflow: 'hidden', bodyOverflow: '' }
		);

		// 3. Stacked lock stays locked when mobile drawer closes and focus restores to mobileMenuBtn
		await page.evaluate(() => /** @type {any} */ (window).__ACQUIRE_LAYOUT_STACKED_LOCK());
		await page.locator('#mobile-navigation-dialog button.mobile-menu-close').click();
		await page.waitForSelector('#mobile-navigation-dialog', { state: 'hidden' });
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'hidden',
			'expected stacked scroll lock to stay active after mobile drawer closes'
		);
		await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Menu');
		await page.evaluate(() => /** @type {any} */ (window).__RELEASE_LAYOUT_STACKED_LOCK());
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

		// 4. Resizing past 768px hides md:hidden trigger and falls back focus to #main-content
		await mobileMenuBtn.click();
		await page.waitForSelector('#mobile-navigation-dialog');
		await page.setViewportSize({ width: 1024, height: 800 });
		await page.waitForSelector('#mobile-navigation-dialog', { state: 'hidden' });
		// md:hidden hides the dialog before the resize handler releases the scroll lock
		await page.waitForFunction(() => document.documentElement.style.overflow === 'clip');
		await page.waitForFunction(() => document.activeElement?.id === 'main-content');
	} finally {
		await context.close();
	}
});

test('DirectoryMapExplorer expanded modal uses reference-counted scroll lock and restores focus via fallback', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	const context = await browser.newContext({ viewport: { width: 1024, height: 800 } });
	const page = await context.newPage();
	try {
		await page.goto(`${harness.origin}/__test/directory-map`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});

		// Open expanded map modal from trigger
		await page.click('#expand-map-trigger');
		await page.waitForSelector('[role="dialog"][aria-modal="true"]');
		assert.deepEqual(
			await page.evaluate(() => ({
				rootOverflow: document.documentElement.style.overflow,
				bodyOverflow: document.body.style.overflow
			})),
			{ rootOverflow: 'hidden', bodyOverflow: '' }
		);

		// Acquire a stacked lock and remove the original trigger before closing
		await page.evaluate(() => {
			/** @type {any} */ (window).__ACQUIRE_MAP_STACKED_LOCK();
			/** @type {any} */ (window).__HIDE_MAP_TRIGGER(true);
		});
		await page
			.locator('[role="dialog"][aria-modal="true"]')
			.getByRole('button', { name: /Close/i })
			.click();
		await page.waitForSelector('[role="dialog"][aria-modal="true"]', { state: 'hidden' });

		// Stacked lock remains active; focus falls back to inlineSheetEl ([data-map-inspector])
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'hidden',
			'expected stacked scroll lock to stay active after expanded map modal closes'
		);
		await page.waitForFunction(() =>
			Boolean(document.activeElement?.hasAttribute('data-map-inspector'))
		);

		await page.evaluate(() => /** @type {any} */ (window).__RELEASE_MAP_STACKED_LOCK());
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
	} finally {
		await context.close();
	}
});

test('ride widget frame day modal acquires reference-counted scroll lock and releases on close and unmount', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	const context = await browser.newContext({ viewport: { width: 1024, height: 800 } });
	const page = await context.newPage();
	try {
		await page.goto(`${harness.origin}/__test/ride-widget-frame`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});

		// Open day overflow modal
		const moreBtn = page.locator('button.more').first();
		await moreBtn.waitFor({ state: 'visible' });
		await moreBtn.click();
		await page.waitForSelector('dialog.modal-backdrop[open]');
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'hidden',
			'expected day modal to lock documentElement scroll'
		);

		// Backdrop click dismisses dialog, releases lock (keeping any stacked lock), and restores trigger focus
		await page.evaluate(() => /** @type {any} */ (window).__ACQUIRE_WIDGET_STACKED_LOCK());
		await page.mouse.click(4, 4);
		await page.waitForSelector('dialog.modal-backdrop[open]', { state: 'hidden' });
		await page.waitForSelector('#day-modal-title', { state: 'detached' });
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'hidden',
			'expected stacked scroll lock to remain active after day modal closes'
		);
		await page.waitForFunction(() => Boolean(document.activeElement?.classList.contains('more')));
		await page.evaluate(() => /** @type {any} */ (window).__RELEASE_WIDGET_STACKED_LOCK());
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

		// Unmounting while day modal is open releases the scroll lock
		await moreBtn.click();
		await page.waitForSelector('dialog.modal-backdrop[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		await page.evaluate(() => /** @type {any} */ (window).__UNMOUNT_RIDE_WIDGET());
		await page.waitForFunction(() => document.documentElement.style.overflow === 'clip');
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'clip',
			'expected unmounting ride widget frame while day modal is open to release scroll lock'
		);
	} finally {
		await context.close();
	}
});
