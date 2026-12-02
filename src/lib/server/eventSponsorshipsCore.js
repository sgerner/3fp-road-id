import { invalidateGroupSnapshotCache } from '#lib/server/groupSnapshots.js';

const VALID_EVENT_TYPES = new Set(['ride', 'volunteer']);
const MAX_MESSAGE_LENGTH = 1000;
const SPONSORSHIP_SCHEMA_UNAVAILABLE_ERROR =
	'Event sponsorship requests are temporarily unavailable while database updates finish applying.';

/** @param {unknown} value */
function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

/** @param {any} error */
export function isMissingSponsorshipSchemaError(error) {
	if (!error) return false;
	const code = safeTrim(error.code).toUpperCase();
	if (code === '42P01' || code === 'PGRST205') return true;
	const combined = `${safeTrim(error.message)} ${safeTrim(error.details)} ${safeTrim(error.hint)}`;
	return (
		/event_sponsorship_requests/i.test(combined) &&
		/(does not exist|schema cache|could not find)/i.test(combined)
	);
}

function sponsorshipSchemaUnavailableResponse() {
	return {
		ok: false,
		status: 503,
		code: 'SPONSORSHIP_SCHEMA_UNAVAILABLE',
		error: SPONSORSHIP_SCHEMA_UNAVAILABLE_ERROR
	};
}

/**
 * Reserve 4xx client status codes for known validation, permission, or conflict
 * errors while preserving retryable 5xx semantics for server and transport failures.
 *
 * @param {any} error
 * @param {{
 *   validationStatus?: number,
 *   conflictStatus?: number,
 *   constraintAsConflict?: boolean,
 *   responseStatus?: number | null
 * }} [options]
 */
function resolveSponsorshipErrorStatus(
	error,
	{
		validationStatus = 400,
		conflictStatus = 409,
		constraintAsConflict = false,
		responseStatus = null
	} = {}
) {
	const code = safeTrim(error?.code).toUpperCase();
	const causeCode = safeTrim(error?.cause?.code).toUpperCase();
	const name = safeTrim(error?.name);
	const rawStatus = error?.status ?? error?.statusCode ?? responseStatus;
	const explicitStatus =
		rawStatus === null || rawStatus === undefined || rawStatus === '' ? NaN : Number(rawStatus);
	const hasHttpStatus =
		Number.isInteger(explicitStatus) && explicitStatus >= 100 && explicitStatus <= 599;

	if (code === '42501' || code === 'PGRST301' || code === 'PGRST302' || code === 'PGRST303') {
		return 403;
	}
	if (code === '23505' || code === '40001' || code === 'PGRST116' || code === '409') {
		return conflictStatus;
	}
	if (code.startsWith('23')) {
		return constraintAsConflict ? conflictStatus : validationStatus;
	}
	if (code.startsWith('22') || /^PGRST1\d\d$/.test(code) || code === '400' || code === '422') {
		return validationStatus;
	}
	if (code === '404') {
		return 404;
	}

	const isPostgrestTransportStatus = responseStatus === 0 || error?.status === 0;
	const isTransientDbCode =
		/^(08|53|57)/.test(code) || code === '55P03' || code === '40P01' || /^PGRST00[0-3]$/.test(code);
	const networkCode = code || causeCode;
	const isTransportCode =
		/^(ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|ENET|EHOST|UND_ERR_|ABORT_ERR|ERR_NETWORK)/.test(
			networkCode
		);
	const isTransportErrorType =
		error instanceof TypeError || /^(AbortError|TimeoutError|FetchError|NetworkError)$/i.test(name);
	const combinedSignal = `${name} ${code} ${causeCode} ${safeTrim(error?.message)} ${safeTrim(error?.details)} ${safeTrim(error?.hint)}`;
	const hasTransportSignal =
		/\b(fetch failed|network\s*error|connection failure|too many connections|connection slots|econnreset|econnrefused|econnabort|etimedout|enotfound|eai_again|socket hang up|timed out|timeout|aborted|temporarily unavailable|service unavailable)\b/i.test(
			combinedSignal
		);

	if (
		!code &&
		!isPostgrestTransportStatus &&
		!isTransportCode &&
		!isTransportErrorType &&
		!hasTransportSignal &&
		hasHttpStatus &&
		explicitStatus >= 400 &&
		explicitStatus < 500
	) {
		if (explicitStatus === 401 || explicitStatus === 403 || explicitStatus === 404) {
			return explicitStatus;
		}
		if (explicitStatus === 409) {
			return conflictStatus;
		}
		if (explicitStatus === 400 || explicitStatus === 422) {
			return validationStatus;
		}
	}

	if (
		explicitStatus === 503 ||
		isPostgrestTransportStatus ||
		isTransientDbCode ||
		isTransportCode ||
		isTransportErrorType ||
		hasTransportSignal
	) {
		return 503;
	}
	if (hasHttpStatus && explicitStatus >= 500) {
		return explicitStatus;
	}
	if (/^5\d\d$/.test(code)) {
		return Number.parseInt(code, 10);
	}
	if (/\bbad gateway\b/i.test(combinedSignal)) {
		return 502;
	}
	if (/\bgateway timeout\b/i.test(combinedSignal)) {
		return 504;
	}
	return 500;
}

/**
 * @param {number} primaryStatus
 * @param {{ ok: boolean, status: number, concurrentConflict?: boolean }} compensationResult
 */
function resolveCompensatedFailureStatus(primaryStatus, compensationResult) {
	if (compensationResult.ok || primaryStatus >= 500) {
		return primaryStatus;
	}
	if (compensationResult.concurrentConflict) {
		return 409;
	}
	return compensationResult.status >= 500 ? compensationResult.status : 503;
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   normalizedType: string,
 *   normalizedEventId: string,
 *   targetEvent: Record<string, any>,
 *   previousHostGroupId?: string | null,
 *   userId: string,
 *   nowIso: string
 * }} options
 */
async function clearEventHostGroupForSponsorship({
	serviceSupabase,
	normalizedType,
	normalizedEventId,
	targetEvent,
	previousHostGroupId = safeTrim(targetEvent.host_group_id) || null,
	userId,
	nowIso
}) {
	const normalizedPrevHostGroupId = safeTrim(previousHostGroupId) || null;
	const needsUnhostedRideRestore = normalizedType === 'ride' && targetEvent.host_user_id === null;
	if (normalizedPrevHostGroupId === null && !needsUnhostedRideRestore) {
		return { ok: true, status: 200, error: '' };
	}
	const tableName = normalizedType === 'ride' ? 'activity_events' : 'volunteer_events';
	const nextHostUserId = targetEvent.host_user_id || userId;
	try {
		let updateQuery = serviceSupabase
			.from(tableName)
			.update({
				host_group_id: null,
				host_user_id: nextHostUserId,
				updated_at: nowIso
			})
			.eq('id', normalizedEventId);
		if (normalizedPrevHostGroupId !== null) {
			if (typeof updateQuery?.eq === 'function') {
				updateQuery = updateQuery.eq('host_group_id', normalizedPrevHostGroupId);
			}
		} else if (typeof updateQuery?.is === 'function') {
			updateQuery = updateQuery.is('host_group_id', null);
		}
		if (normalizedType === 'ride' && typeof updateQuery?.eq === 'function') {
			updateQuery = updateQuery.eq('activity_type', 'ride');
		}

		/** @type {any} */
		let resetHostGroupError = null;
		/** @type {number | null} */
		let resetStatus = null;
		let verifiedCleared = false;
		let zeroRowsMatched = false;

		if (typeof updateQuery?.select === 'function') {
			const selectedQuery = updateQuery.select('id');
			if (typeof selectedQuery?.maybeSingle === 'function') {
				const { data: clearedRow, error, status } = await selectedQuery.maybeSingle();
				resetHostGroupError = error;
				resetStatus = status ?? null;
				if (!error) {
					if (clearedRow) {
						verifiedCleared = true;
					} else {
						zeroRowsMatched = true;
					}
				}
			}
		}

		if (!verifiedCleared && !zeroRowsMatched && !resetHostGroupError) {
			const { data, count, error, status } = await updateQuery;
			resetHostGroupError = error;
			resetStatus = status ?? null;
			if (!error && (count === 0 || (Array.isArray(data) && data.length === 0))) {
				zeroRowsMatched = true;
			}
		}

		if (resetHostGroupError) {
			console.error(
				'Unable to switch event to personal hosting for sponsorship',
				resetHostGroupError
			);
			if (isMissingSponsorshipSchemaError(resetHostGroupError)) {
				return sponsorshipSchemaUnavailableResponse();
			}
			return {
				ok: false,
				status: resolveSponsorshipErrorStatus(resetHostGroupError, {
					validationStatus: 400,
					conflictStatus: 409,
					responseStatus: resetStatus
				}),
				error: 'Unable to update event hosting state.'
			};
		}

		if (zeroRowsMatched) {
			const reloaded = await loadTargetEventResult(
				serviceSupabase,
				normalizedType,
				normalizedEventId
			);
			if (reloaded.error) {
				return mapLookupFailureResponse(reloaded, {
					logLabel: 'Unable to verify event hosting state after sponsorship update',
					notFoundError: 'Event not found.',
					forbiddenError: 'You do not have permission to request sponsorship for this event.',
					serverError: 'Unable to update event hosting state.'
				});
			}
			if (!reloaded.event) {
				return { ok: false, status: 404, error: 'Event not found.' };
			}
			if (
				!safeTrim(reloaded.event.host_group_id) &&
				(!needsUnhostedRideRestore || Boolean(safeTrim(reloaded.event.host_user_id)))
			) {
				targetEvent.host_group_id = null;
				targetEvent.host_user_id = reloaded.event.host_user_id || nextHostUserId;
				return { ok: true, status: 200, error: '' };
			}
			return {
				ok: false,
				status: 409,
				error: 'Event hosting state changed. Refresh and try again.'
			};
		}

		targetEvent.host_group_id = null;
		targetEvent.host_user_id = nextHostUserId;
		return { ok: true, status: 200, error: '' };
	} catch (error) {
		console.error('Unable to switch event to personal hosting for sponsorship', error);
		if (isMissingSponsorshipSchemaError(error)) {
			return sponsorshipSchemaUnavailableResponse();
		}
		return {
			ok: false,
			status: resolveSponsorshipErrorStatus(error, {
				validationStatus: 400,
				conflictStatus: 409
			}),
			error: 'Unable to update event hosting state.'
		};
	}
}

/**
 * @param {any} serviceSupabase
 * @param {string | null} createdId
 * @param {string} nowIso
 */
async function rollbackInsertedSponsorshipRequest(serviceSupabase, createdId, nowIso) {
	if (!createdId) {
		return { ok: true, status: 200 };
	}
	try {
		const table = serviceSupabase.from('event_sponsorship_requests');
		if (typeof table?.delete === 'function') {
			try {
				let deleteQuery = table.delete().eq('id', createdId);
				if (typeof deleteQuery?.eq === 'function') {
					deleteQuery = deleteQuery.eq('status', 'pending');
				}
				if (typeof deleteQuery?.select === 'function') {
					const selectedDelete = deleteQuery.select('id');
					if (typeof selectedDelete?.maybeSingle === 'function') {
						const { data: deletedRow, error: deleteError } = await selectedDelete.maybeSingle();
						if (!deleteError && deletedRow) {
							return { ok: true, status: 200 };
						}
						if (deleteError) {
							console.error(
								'Unable to delete inserted sponsorship request during host rollback; attempting cancel fallback',
								deleteError
							);
						}
					} else {
						const {
							data: deletedData,
							count: deletedCount,
							error: deleteError
						} = await deleteQuery;
						if (
							!deleteError &&
							deletedCount !== 0 &&
							!(Array.isArray(deletedData) && deletedData.length === 0)
						) {
							return { ok: true, status: 200 };
						}
						if (deleteError) {
							console.error(
								'Unable to delete inserted sponsorship request during host rollback; attempting cancel fallback',
								deleteError
							);
						}
					}
				} else {
					const { data: deletedData, count: deletedCount, error: deleteError } = await deleteQuery;
					if (
						!deleteError &&
						deletedCount !== 0 &&
						!(Array.isArray(deletedData) && deletedData.length === 0)
					) {
						return { ok: true, status: 200 };
					}
					if (deleteError) {
						console.error(
							'Unable to delete inserted sponsorship request during host rollback; attempting cancel fallback',
							deleteError
						);
					}
				}
			} catch (deleteError) {
				console.error(
					'Unable to delete inserted sponsorship request during host rollback; attempting cancel fallback',
					deleteError
				);
			}
		}

		let cancelQuery = serviceSupabase
			.from('event_sponsorship_requests')
			.update({ status: 'cancelled', updated_at: nowIso })
			.eq('id', createdId);
		if (typeof cancelQuery?.eq === 'function') {
			cancelQuery = cancelQuery.eq('status', 'pending');
		}
		if (typeof cancelQuery?.select === 'function') {
			const selectedCancel = cancelQuery.select('id');
			if (typeof selectedCancel?.maybeSingle === 'function') {
				const {
					data: cancelledRow,
					error: cancelError,
					status: cancelStatus
				} = await selectedCancel.maybeSingle();
				if (cancelError) {
					console.error(
						'Unable to cancel inserted sponsorship request after host group update failure',
						cancelError
					);
					return {
						ok: false,
						status: resolveSponsorshipErrorStatus(cancelError, {
							validationStatus: 500,
							conflictStatus: 409,
							responseStatus: cancelStatus
						})
					};
				}
				if (cancelledRow) {
					return { ok: true, status: 200 };
				}
				const {
					data: remaining,
					error: checkError,
					status: checkStatus
				} = await serviceSupabase
					.from('event_sponsorship_requests')
					.select('id, status')
					.eq('id', createdId)
					.maybeSingle();
				if (checkError) {
					console.error(
						'Unable to verify sponsorship request rollback state after host group update failure',
						checkError
					);
					return {
						ok: false,
						status: resolveSponsorshipErrorStatus(checkError, {
							validationStatus: 500,
							conflictStatus: 409,
							responseStatus: checkStatus
						})
					};
				}
				if (!remaining || remaining.status === 'cancelled') {
					return { ok: true, status: 200 };
				}
				if (remaining.status !== 'pending') {
					return { ok: false, status: 409, concurrentConflict: true };
				}
				return { ok: false, status: 503 };
			}
		}

		const { error: cancelError, status: cancelStatus } = await cancelQuery;
		if (cancelError) {
			console.error(
				'Unable to cancel inserted sponsorship request after host group update failure',
				cancelError
			);
			return {
				ok: false,
				status: resolveSponsorshipErrorStatus(cancelError, {
					validationStatus: 500,
					conflictStatus: 409,
					responseStatus: cancelStatus
				})
			};
		}
		return { ok: true, status: 200 };
	} catch (rollbackError) {
		console.error(
			'Unable to roll back sponsorship request after host group update failure',
			rollbackError
		);
		return {
			ok: false,
			status: resolveSponsorshipErrorStatus(rollbackError, {
				validationStatus: 500,
				conflictStatus: 409
			})
		};
	}
}

/**
 * @param {any} serviceSupabase
 * @param {Record<string, any>} previousRow
 * @param {string} attemptedGroupId
 * @param {Record<string, any>} patch
 * @param {{ allowMissingRow?: boolean }} [options]
 */
async function restorePendingSponsorshipRequestState(
	serviceSupabase,
	previousRow,
	attemptedGroupId,
	patch,
	{ allowMissingRow = false } = {}
) {
	try {
		let restoreQuery = serviceSupabase
			.from('event_sponsorship_requests')
			.update(patch)
			.eq('id', previousRow.id);
		if (typeof restoreQuery?.eq === 'function') {
			restoreQuery = restoreQuery.eq('status', 'pending').eq('group_id', attemptedGroupId);
		}
		if (typeof restoreQuery?.select === 'function') {
			const selectedRestore = restoreQuery.select('id');
			if (typeof selectedRestore?.maybeSingle === 'function') {
				const {
					data: restoredRow,
					error: restoreError,
					status: restoreStatus
				} = await selectedRestore.maybeSingle();
				if (restoreError) {
					console.error(
						'Unable to restore pending sponsorship request after host group update failure',
						restoreError
					);
					return {
						ok: false,
						status: resolveSponsorshipErrorStatus(restoreError, {
							validationStatus: 500,
							conflictStatus: 409,
							responseStatus: restoreStatus
						})
					};
				}
				if (!restoredRow) {
					const {
						data: remaining,
						error: checkError,
						status: checkStatus
					} = await serviceSupabase
						.from('event_sponsorship_requests')
						.select('id, status, group_id')
						.eq('id', previousRow.id)
						.maybeSingle();
					if (checkError) {
						console.error(
							'Unable to verify sponsorship request state after failed host group update',
							checkError
						);
						return {
							ok: false,
							status: resolveSponsorshipErrorStatus(checkError, {
								validationStatus: 500,
								conflictStatus: 409,
								responseStatus: checkStatus
							})
						};
					}
					if (!remaining) {
						if (allowMissingRow) {
							return { ok: true, status: 200 };
						}
						return { ok: false, status: 409, concurrentConflict: true };
					}
					if (
						remaining.status !== 'pending' ||
						String(remaining.group_id || '') !== String(attemptedGroupId)
					) {
						console.error(
							'Pending sponsorship request state changed before rollback could complete',
							{ requestId: previousRow.id }
						);
						return { ok: false, status: 409, concurrentConflict: true };
					}
					return { ok: false, status: 503 };
				}
				return { ok: true, status: 200 };
			}
		}

		const { error: restoreError, status: restoreStatus } = await restoreQuery;
		if (restoreError) {
			console.error(
				'Unable to restore pending sponsorship request after host group update failure',
				restoreError
			);
			return {
				ok: false,
				status: resolveSponsorshipErrorStatus(restoreError, {
					validationStatus: 500,
					conflictStatus: 409,
					responseStatus: restoreStatus
				})
			};
		}
		return { ok: true, status: 200 };
	} catch (restoreError) {
		console.error(
			'Unable to restore pending sponsorship request after host group update failure',
			restoreError
		);
		return {
			ok: false,
			status: resolveSponsorshipErrorStatus(restoreError, {
				validationStatus: 500,
				conflictStatus: 409
			})
		};
	}
}

/**
 * @param {{ error: any, responseStatus: number | null }} lookupResult
 * @param {{
 *   logLabel: string,
 *   notFoundError: string,
 *   forbiddenError: string,
 *   serverError: string
 * }} messages
 */
function mapLookupFailureResponse(
	lookupResult,
	{ logLabel, notFoundError, forbiddenError, serverError }
) {
	const { error, responseStatus } = lookupResult;
	if (isMissingSponsorshipSchemaError(error)) {
		console.error(logLabel, error);
		return sponsorshipSchemaUnavailableResponse();
	}
	const status = resolveSponsorshipErrorStatus(error, {
		validationStatus: 404,
		conflictStatus: 409,
		responseStatus
	});
	if (status >= 500) {
		console.error(logLabel, error);
		return {
			ok: false,
			status,
			error: serverError
		};
	}
	if (status === 403) {
		return {
			ok: false,
			status: 403,
			error: forbiddenError
		};
	}
	if (status === 404) {
		return {
			ok: false,
			status: 404,
			error: notFoundError
		};
	}
	return {
		ok: false,
		status,
		error: serverError
	};
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   eventType: string,
 *   eventId: string,
 *   groupId: string,
 *   expectedHostGroupId?: string | null,
 *   expectedHostUserId?: string | null,
 *   nowIso: string
 * }} options
 */
async function attachApprovedHostGroupToEvent({
	serviceSupabase,
	eventType,
	eventId,
	groupId,
	expectedHostGroupId = undefined,
	expectedHostUserId = undefined,
	nowIso
}) {
	const tableName = eventType === 'ride' ? 'activity_events' : 'volunteer_events';
	const normalizedExpectedHostGroupId =
		expectedHostGroupId === undefined ? undefined : safeTrim(expectedHostGroupId) || null;
	const normalizedExpectedHostUserId =
		expectedHostUserId === undefined ? undefined : safeTrim(expectedHostUserId) || null;
	try {
		let eqQuery = serviceSupabase
			.from(tableName)
			.update({
				host_group_id: groupId,
				updated_at: nowIso
			})
			.eq('id', eventId);
		if (eventType === 'ride' && typeof eqQuery?.eq === 'function') {
			eqQuery = eqQuery.eq('activity_type', 'ride');
		}
		let usedHostGuard = false;
		if (normalizedExpectedHostGroupId !== undefined) {
			if (normalizedExpectedHostGroupId === null) {
				if (typeof eqQuery?.is === 'function') {
					eqQuery = eqQuery.is('host_group_id', null);
					usedHostGuard = true;
				}
			} else if (typeof eqQuery?.eq === 'function') {
				eqQuery = eqQuery.eq('host_group_id', normalizedExpectedHostGroupId);
				usedHostGuard = true;
			}
		}
		if (eventType === 'ride' && normalizedExpectedHostUserId && typeof eqQuery?.eq === 'function') {
			eqQuery = eqQuery.eq('host_user_id', normalizedExpectedHostUserId);
			usedHostGuard = true;
		}

		const resolveZeroLinkedRows = async () => {
			if (!usedHostGuard) {
				return {
					ok: false,
					status: 404,
					error: 'The requested event is no longer available.'
				};
			}
			const reloaded = await loadTargetEventResult(serviceSupabase, eventType, eventId);
			if (reloaded.error) {
				return mapLookupFailureResponse(reloaded, {
					logLabel: 'Unable to verify target event state during sponsorship approval',
					notFoundError: 'The requested event is no longer available.',
					forbiddenError:
						'You do not have permission to review sponsorship requests for this organization.',
					serverError: 'Unable to attach organization to event. Please try again.'
				});
			}
			if (!reloaded.event) {
				return {
					ok: false,
					status: 404,
					error: 'The requested event is no longer available.'
				};
			}
			if (
				eventType === 'ride' &&
				reloaded.event.host_user_id === null &&
				!safeTrim(reloaded.event.host_group_id)
			) {
				await cancelPendingSponsorshipRequestsForEventCore({
					serviceSupabase,
					activityEventId: eventId
				});
				return {
					ok: false,
					status: 409,
					error:
						'This ride is unhosted and can no longer be attached through a sponsorship request.'
				};
			}
			const reloadedHostGroupId = safeTrim(reloaded.event.host_group_id) || null;
			if (
				(normalizedExpectedHostGroupId !== undefined &&
					reloadedHostGroupId !== normalizedExpectedHostGroupId) ||
				(normalizedExpectedHostUserId !== undefined &&
					(safeTrim(reloaded.event.host_user_id) || null) !== normalizedExpectedHostUserId)
			) {
				return {
					ok: false,
					status: 409,
					error: 'Event hosting state changed. Refresh and try again.'
				};
			}
			return {
				ok: false,
				status: 404,
				error: 'The requested event is no longer available.'
			};
		};

		if (typeof eqQuery?.select === 'function') {
			const selectedQuery = eqQuery.select('id');
			if (typeof selectedQuery?.maybeSingle === 'function') {
				const {
					data: linkedRow,
					error: linkError,
					status: linkStatus
				} = await selectedQuery.maybeSingle();
				if (linkError) {
					console.error('Unable to attach approved host organization to event', linkError);
					if (isMissingSponsorshipSchemaError(linkError)) {
						return sponsorshipSchemaUnavailableResponse();
					}
					return {
						ok: false,
						status: resolveSponsorshipErrorStatus(linkError, {
							validationStatus: 400,
							conflictStatus: 409,
							responseStatus: linkStatus
						}),
						error: 'Unable to attach organization to event. Please try again.'
					};
				}
				if (!linkedRow) {
					return await resolveZeroLinkedRows();
				}
				return { ok: true, status: 200, error: '' };
			}
		}

		const {
			data: linkData,
			count: linkCount,
			error: linkError,
			status: linkStatus
		} = await eqQuery;
		if (linkError) {
			console.error('Unable to attach approved host organization to event', linkError);
			if (isMissingSponsorshipSchemaError(linkError)) {
				return sponsorshipSchemaUnavailableResponse();
			}
			return {
				ok: false,
				status: resolveSponsorshipErrorStatus(linkError, {
					validationStatus: 400,
					conflictStatus: 409,
					responseStatus: linkStatus
				}),
				error: 'Unable to attach organization to event. Please try again.'
			};
		}
		if (linkCount === 0 || (Array.isArray(linkData) && linkData.length === 0)) {
			return await resolveZeroLinkedRows();
		}
		return { ok: true, status: 200, error: '' };
	} catch (error) {
		console.error('Unable to attach approved host organization to event', error);
		if (isMissingSponsorshipSchemaError(error)) {
			return sponsorshipSchemaUnavailableResponse();
		}
		return {
			ok: false,
			status: resolveSponsorshipErrorStatus(error, {
				validationStatus: 400,
				conflictStatus: 409
			}),
			error: 'Unable to attach organization to event. Please try again.'
		};
	}
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   eventType: string,
 *   eventId: string,
 *   groupId: string,
 *   previousHostGroupId: string | null,
 *   nowIso: string
 * }} options
 */
async function rollbackApprovedEventHostGroup({
	serviceSupabase,
	eventType,
	eventId,
	groupId,
	previousHostGroupId,
	nowIso
}) {
	const tableName = eventType === 'ride' ? 'activity_events' : 'volunteer_events';
	try {
		let rollbackQuery = serviceSupabase
			.from(tableName)
			.update({
				host_group_id: previousHostGroupId,
				updated_at: nowIso
			})
			.eq('id', eventId);
		if (typeof rollbackQuery?.eq === 'function') {
			rollbackQuery = rollbackQuery.eq('host_group_id', groupId);
		}
		if (typeof rollbackQuery?.select === 'function') {
			const selectedRollback = rollbackQuery.select('id');
			if (typeof selectedRollback?.maybeSingle === 'function') {
				const {
					data: rolledBackRow,
					error: rollbackError,
					status: rollbackStatus
				} = await selectedRollback.maybeSingle();
				if (rollbackError) {
					console.error(
						'Unable to roll back event host organization after sponsorship review failure',
						rollbackError
					);
					return {
						ok: false,
						status: resolveSponsorshipErrorStatus(rollbackError, {
							validationStatus: 500,
							conflictStatus: 409,
							responseStatus: rollbackStatus
						})
					};
				}
				if (rolledBackRow) {
					return { ok: true, status: 200 };
				}
				const reloaded = await loadTargetEventResult(serviceSupabase, eventType, eventId);
				if (reloaded.error) {
					console.error(
						'Unable to verify event host rollback after sponsorship review failure',
						reloaded.error
					);
					return {
						ok: false,
						status: resolveSponsorshipErrorStatus(reloaded.error, {
							validationStatus: 500,
							conflictStatus: 409,
							responseStatus: reloaded.responseStatus
						})
					};
				}
				if (!reloaded.event || String(reloaded.event.host_group_id ?? '') !== String(groupId)) {
					return { ok: true, status: 200 };
				}
				return { ok: false, status: 503 };
			}
		}

		const { error: rollbackError, status: rollbackStatus } = await rollbackQuery;
		if (rollbackError) {
			console.error(
				'Unable to roll back event host organization after sponsorship review failure',
				rollbackError
			);
			return {
				ok: false,
				status: resolveSponsorshipErrorStatus(rollbackError, {
					validationStatus: 500,
					conflictStatus: 409,
					responseStatus: rollbackStatus
				})
			};
		}
		return { ok: true, status: 200 };
	} catch (rollbackError) {
		console.error(
			'Unable to roll back event host organization after sponsorship review failure',
			rollbackError
		);
		return {
			ok: false,
			status: resolveSponsorshipErrorStatus(rollbackError, {
				validationStatus: 500,
				conflictStatus: 409
			})
		};
	}
}

/**
 * @param {any} serviceSupabase
 * @param {string} selectCols
 * @param {string} filterCol
 * @param {string} filterVal
 */
async function loadGroupByFilter(serviceSupabase, selectCols, filterCol, filterVal) {
	try {
		const { data, error, status } = await serviceSupabase
			.from('groups')
			.select(selectCols)
			.eq(filterCol, filterVal)
			.maybeSingle();
		if (error) {
			return { group: null, error, responseStatus: status ?? null };
		}
		return { group: data ?? null, error: null, responseStatus: status ?? 200 };
	} catch (error) {
		return { group: null, error, responseStatus: null };
	}
}

/** @param {unknown} value */
function escapeHtml(value) {
	return safeTrim(value)
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&#39;');
}

/**
 * @param {string | null | undefined} isoValue
 * @param {string} [timezone]
 */
function formatEventDateLabel(isoValue, timezone = 'UTC') {
	if (!isoValue) return 'Date TBD';
	const parsed = new Date(isoValue);
	if (Number.isNaN(parsed.getTime())) return 'Date TBD';
	try {
		return new Intl.DateTimeFormat('en-US', {
			weekday: 'short',
			month: 'short',
			day: 'numeric',
			year: 'numeric',
			hour: 'numeric',
			minute: '2-digit',
			timeZone: timezone || 'UTC'
		}).format(parsed);
	} catch {
		return parsed.toISOString();
	}
}

/**
 * Determine whether a ride update needs to authorize a new host_group_id.
 * Preserves unchanged host_group_id when invited co-hosts edit other ride details.
 *
 * @param {string | null | undefined} existingHostGroupId
 * @param {string | null | undefined} nextHostGroupId
 */
export function shouldAuthorizeRideHostGroupChange(existingHostGroupId, nextHostGroupId) {
	const next = safeTrim(nextHostGroupId);
	if (!next) return false;
	return next !== safeTrim(existingHostGroupId);
}

/**
 * Resolve the updated host_user_id on ride edits without clobbering the primary
 * host when an invited co-host saves changes.
 *
 * @param {{
 *   existingHostUserId?: string | null,
 *   editorUserId?: string | null,
 *   isHost?: boolean,
 *   sponsorshipGroupId?: string | null
 * }} [options]
 */
export function resolveUpdatedRideHostUserId({
	existingHostUserId = null,
	editorUserId = null,
	isHost = false,
	sponsorshipGroupId = null
} = {}) {
	const existing = safeTrim(existingHostUserId) || null;
	const editor = safeTrim(editorUserId) || null;
	if (safeTrim(sponsorshipGroupId)) {
		return existing || editor;
	}
	if (isHost) {
		return existing || editor;
	}
	if (existing && existing !== editor) {
		return existing;
	}
	return null;
}

/**
 * @param {any} serviceSupabase
 * @param {string | null | undefined} groupId
 */
async function resolveGroupClaimStatusResult(serviceSupabase, groupId) {
	if (!serviceSupabase || !groupId) {
		return { claimed: null, error: null, responseStatus: null };
	}
	try {
		const { count, data, error, status } = await serviceSupabase
			.from('group_members')
			.select('user_id', { count: 'exact', head: true })
			.eq('group_id', groupId)
			.eq('role', 'owner');
		if (error) {
			return { claimed: null, error, responseStatus: status ?? null };
		}
		const resolvedCount = typeof count === 'number' ? count : Array.isArray(data) ? data.length : 0;
		return { claimed: resolvedCount > 0, error: null, responseStatus: status ?? 200 };
	} catch (error) {
		return { claimed: null, error, responseStatus: null };
	}
}

/**
 * @param {any} supabase
 * @param {any} serviceSupabase
 * @param {string | null | undefined} userId
 * @param {string | null | undefined} groupId
 */
async function resolveGroupManagementAccess(supabase, serviceSupabase, userId, groupId) {
	if (!userId || !groupId) {
		return { allowed: false, error: null, responseStatus: null };
	}
	const db = serviceSupabase || supabase;
	if (!db) {
		return { allowed: false, error: null, responseStatus: null };
	}

	try {
		const [memberRes, profileRes] = await Promise.all([
			db
				.from('group_members')
				.select('role')
				.eq('group_id', groupId)
				.eq('user_id', userId)
				.in('role', ['owner', 'admin']),
			db.from('profiles').select('admin').eq('user_id', userId).maybeSingle()
		]);

		if (profileRes?.data?.admin === true) {
			return { allowed: true, error: null, responseStatus: null };
		}
		if (Array.isArray(memberRes?.data) && memberRes.data.length > 0) {
			return { allowed: true, error: null, responseStatus: null };
		}

		const queryError = memberRes?.error || profileRes?.error || null;
		const queryStatus = memberRes?.error ? memberRes?.status : profileRes?.status;
		if (queryError) {
			return { allowed: false, error: queryError, responseStatus: queryStatus ?? null };
		}

		return { allowed: false, error: null, responseStatus: null };
	} catch (error) {
		return { allowed: false, error, responseStatus: null };
	}
}

/**
 * @param {any} supabase
 * @param {any} serviceSupabase
 * @param {string | null | undefined} userId
 * @param {string | null | undefined} groupId
 */
export async function canUserManageGroupCore(supabase, serviceSupabase, userId, groupId) {
	const result = await resolveGroupManagementAccess(supabase, serviceSupabase, userId, groupId);
	return result.allowed;
}

/**
 * @param {any} supabase
 * @param {any} serviceSupabase
 * @param {string | null | undefined} userId
 * @param {Record<string, any> | null | undefined} eventRecord
 */
export async function canUserManageVolunteerEventCore(
	supabase,
	serviceSupabase,
	userId,
	eventRecord
) {
	if (!userId || !eventRecord?.id) return false;
	if (
		String(eventRecord.host_user_id || '') === String(userId) ||
		String(eventRecord.created_by_user_id || '') === String(userId)
	) {
		return true;
	}

	if (supabase?.rpc) {
		const { data, error } = await supabase.rpc('can_manage_volunteer_event', {
			target_event_id: eventRecord.id
		});
		if (!error && typeof data === 'boolean') {
			return data;
		}
	}

	const db = serviceSupabase || supabase;
	if (!db) return false;

	const [{ data: cohostRow }, canManageHostGroup, { data: profile }] = await Promise.all([
		db
			.from('volunteer_event_hosts')
			.select('user_id')
			.eq('event_id', eventRecord.id)
			.eq('user_id', userId)
			.maybeSingle(),
		eventRecord.host_group_id
			? canUserManageGroupCore(supabase, serviceSupabase, userId, eventRecord.host_group_id)
			: Promise.resolve(false),
		db.from('profiles').select('admin').eq('user_id', userId).maybeSingle()
	]);

	return Boolean(cohostRow?.user_id || canManageHostGroup || profile?.admin === true);
}

/**
 * @param {{
 *   supabase?: any,
 *   serviceSupabase?: any,
 *   userId?: string | null,
 *   eventType: string,
 *   eventId: string,
 *   eventRecord: Record<string, any>,
 *   canManageRideFn?: ((supabase: any, activityEventId: string) => Promise<boolean> | boolean) | null
 * }} options
 */
async function resolveEventManagementAccess({
	supabase = null,
	serviceSupabase = null,
	userId = null,
	eventType,
	eventId,
	eventRecord,
	canManageRideFn = null
}) {
	if (!userId || !eventRecord?.id) {
		return { allowed: false, error: null, responseStatus: null };
	}
	if (eventType === 'ride' && canManageRideFn) {
		try {
			return {
				allowed: Boolean(await canManageRideFn(supabase, eventId)),
				error: null,
				responseStatus: null
			};
		} catch (error) {
			return { allowed: false, error, responseStatus: null };
		}
	}
	if (
		String(eventRecord.host_user_id || '') === String(userId) ||
		String(eventRecord.created_by_user_id || '') === String(userId)
	) {
		return { allowed: true, error: null, responseStatus: null };
	}
	if (supabase?.rpc) {
		try {
			const rpcName = eventType === 'ride' ? 'can_manage_activity' : 'can_manage_volunteer_event';
			const rpcArgs =
				eventType === 'ride'
					? { target_activity_event_id: eventRecord.id }
					: { target_event_id: eventRecord.id };
			const { data, error } = await supabase.rpc(rpcName, rpcArgs);
			if (!error && typeof data === 'boolean') {
				return { allowed: data, error: null, responseStatus: null };
			}
		} catch {
			// Fall back to direct service queries below.
		}
	}

	const db = serviceSupabase || supabase;
	if (!db) {
		return { allowed: false, error: null, responseStatus: null };
	}

	try {
		if (eventType === 'ride') {
			const [hostRes, groupAccess, profileRes] = await Promise.all([
				db
					.from('activity_hosts')
					.select('user_id')
					.eq('activity_event_id', eventRecord.id)
					.eq('user_id', userId)
					.maybeSingle(),
				eventRecord.host_group_id
					? resolveGroupManagementAccess(
							supabase,
							serviceSupabase,
							userId,
							eventRecord.host_group_id
						)
					: Promise.resolve({ allowed: false, error: null, responseStatus: null }),
				db.from('profiles').select('admin').eq('user_id', userId).maybeSingle()
			]);
			if (hostRes?.data?.user_id || groupAccess.allowed || profileRes?.data?.admin === true) {
				return { allowed: true, error: null, responseStatus: null };
			}
			const queryError = hostRes?.error || groupAccess.error || profileRes?.error || null;
			const queryStatus = hostRes?.error
				? hostRes?.status
				: groupAccess.error
					? groupAccess.responseStatus
					: profileRes?.status;
			return { allowed: false, error: queryError, responseStatus: queryStatus ?? null };
		}

		const [cohostRes, groupAccess, profileRes] = await Promise.all([
			db
				.from('volunteer_event_hosts')
				.select('user_id')
				.eq('event_id', eventRecord.id)
				.eq('user_id', userId)
				.maybeSingle(),
			eventRecord.host_group_id
				? resolveGroupManagementAccess(supabase, serviceSupabase, userId, eventRecord.host_group_id)
				: Promise.resolve({ allowed: false, error: null, responseStatus: null }),
			db.from('profiles').select('admin').eq('user_id', userId).maybeSingle()
		]);
		if (cohostRes?.data?.user_id || groupAccess.allowed || profileRes?.data?.admin === true) {
			return { allowed: true, error: null, responseStatus: null };
		}
		const queryError = cohostRes?.error || groupAccess.error || profileRes?.error || null;
		const queryStatus = cohostRes?.error
			? cohostRes?.status
			: groupAccess.error
				? groupAccess.responseStatus
				: profileRes?.status;
		return { allowed: false, error: queryError, responseStatus: queryStatus ?? null };
	} catch (error) {
		return { allowed: false, error, responseStatus: null };
	}
}

/**
 * @param {any} serviceSupabase
 * @param {string} eventType
 * @param {string} eventId
 */
async function loadTargetEventResult(serviceSupabase, eventType, eventId) {
	try {
		if (eventType === 'ride') {
			const { data, error, status } = await serviceSupabase
				.from('activity_events')
				.select(
					'id, activity_type, title, slug, status, starts_at, ends_at, timezone, host_user_id, created_by_user_id, host_group_id, contact_email'
				)
				.eq('id', eventId)
				.eq('activity_type', 'ride')
				.maybeSingle();
			if (error) {
				return { event: null, error, responseStatus: status ?? null };
			}
			return {
				event: data
					? {
							...data,
							eventType: 'ride',
							startsAt: data.starts_at,
							endsAt: data.ends_at,
							publicPath: data.slug ? `/ride/${encodeURIComponent(data.slug)}` : '/ride'
						}
					: null,
				error: null,
				responseStatus: status ?? 200
			};
		}

		const { data, error, status } = await serviceSupabase
			.from('volunteer_events')
			.select(
				'id, title, slug, status, event_start, event_end, timezone, host_user_id, created_by_user_id, host_group_id, contact_email'
			)
			.eq('id', eventId)
			.maybeSingle();
		if (error) {
			return { event: null, error, responseStatus: status ?? null };
		}
		return {
			event: data
				? {
						...data,
						eventType: 'volunteer',
						startsAt: data.event_start,
						endsAt: data.event_end,
						publicPath: data.slug ? `/volunteer/${encodeURIComponent(data.slug)}` : '/volunteer'
					}
				: null,
			error: null,
			responseStatus: status ?? 200
		};
	} catch (error) {
		return { event: null, error, responseStatus: null };
	}
}

/**
 * @param {any} serviceSupabase
 * @param {Record<string, any> | null | undefined} group
 */
async function resolveGroupManagerEmails(serviceSupabase, group) {
	const emails = new Set();
	const { data: members } = await serviceSupabase
		.from('group_members')
		.select('user_id')
		.eq('group_id', group?.id)
		.eq('role', 'owner');

	const userIds = Array.from(
		new Set((members ?? []).map((/** @type {any} */ row) => row?.user_id).filter(Boolean))
	);

	if (userIds.length > 0) {
		const { data: profiles } = await serviceSupabase
			.from('profiles')
			.select('email')
			.in('user_id', userIds);
		for (const profile of profiles ?? []) {
			const email = safeTrim(profile?.email).toLowerCase();
			if (email && email.includes('@')) {
				emails.add(email);
			}
		}
	}

	if (emails.size === 0) {
		const fallbackEmail = safeTrim(group?.public_contact_email).toLowerCase();
		if (fallbackEmail && fallbackEmail.includes('@')) {
			emails.add(fallbackEmail);
		}
	}

	return Array.from(emails);
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   user: Record<string, any>,
 *   group: Record<string, any>,
 *   normalizedType: string,
 *   targetEvent: Record<string, any>,
 *   normalizedMessage: string | null,
 *   sendEmailFn?: ((payload: any, opts?: any) => Promise<any>) | null,
 *   publicOrigin?: string,
 *   fetchImpl?: any
 * }} options
 */
async function notifySponsorshipGroupManagers({
	serviceSupabase,
	user,
	group,
	normalizedType,
	targetEvent,
	normalizedMessage,
	sendEmailFn = null,
	publicOrigin = 'https://3fp.org',
	fetchImpl = undefined
}) {
	/** @type {Record<string, any> | null} */
	let requesterProfile = null;
	try {
		const { data } = await serviceSupabase
			.from('profiles')
			.select('full_name, email')
			.eq('user_id', user.id)
			.maybeSingle();
		requesterProfile = data ?? null;
	} catch (profileError) {
		console.warn('Unable to load requester profile after saving sponsorship request', profileError);
	}

	const requesterName =
		safeTrim(requesterProfile?.full_name) ||
		safeTrim(requesterProfile?.email) ||
		safeTrim(user.email) ||
		'A local organizer';

	let notified = false;
	try {
		const recipients = await resolveGroupManagerEmails(serviceSupabase, group);
		if (recipients.length > 0 && typeof sendEmailFn === 'function') {
			const baseOrigin = safeTrim(publicOrigin).replace(/\/$/, '');
			const manageUrl = baseOrigin
				? `${baseOrigin}/groups/${encodeURIComponent(group.slug)}/manage#sponsorship-requests`
				: `/groups/${encodeURIComponent(group.slug)}/manage#sponsorship-requests`;
			const eventLabel = normalizedType === 'ride' ? 'ride' : 'volunteer event';
			const whenLabel = formatEventDateLabel(targetEvent.startsAt, targetEvent.timezone);

			const textLines = [
				`${requesterName} requested ${group.name} sponsorship for a ${eventLabel}: "${targetEvent.title}".`,
				`When: ${whenLabel}`,
				normalizedMessage ? `Note from organizer: ${normalizedMessage}` : null,
				'',
				'Review and approve or decline this request in your group dashboard:',
				manageUrl
			].filter((line) => line !== null);

			const html = `
				<p><strong>${escapeHtml(requesterName)}</strong> requested <strong>${escapeHtml(group.name)}</strong> sponsorship for a ${escapeHtml(eventLabel)}.</p>
				<ul>
					<li><strong>Event:</strong> ${escapeHtml(targetEvent.title)}</li>
					<li><strong>When:</strong> ${escapeHtml(whenLabel)}</li>
					${normalizedMessage ? `<li><strong>Organizer note:</strong> ${escapeHtml(normalizedMessage)}</li>` : ''}
				</ul>
				<p><a href="${escapeHtml(manageUrl)}">Review request in your group dashboard</a></p>
			`.trim();

			await sendEmailFn(
				{
					to: recipients,
					subject: `Sponsorship request for ${group.name}: ${targetEvent.title}`,
					text: textLines.join('\n'),
					html,
					replyTo: safeTrim(targetEvent.contact_email || requesterProfile?.email) || undefined,
					tags: [
						{ Name: 'context', Value: 'event-sponsorship-request' },
						{ Name: 'event_type', Value: normalizedType }
					]
				},
				{ fetch: fetchImpl }
			);
			notified = true;
		}
	} catch (emailError) {
		console.warn('Sponsorship request saved, but notification email failed', emailError);
	}

	return { requesterName, notified };
}

/**
 * @param {Record<string, any> | null | undefined} row
 * @param {{ group?: Record<string, any> | null, event?: Record<string, any> | null, requesterName?: string }} [context]
 */
function hydrateRequestSummary(row, { group = null, event = null, requesterName = '' } = {}) {
	if (!row) return null;
	const eventType = row.activity_event_id ? 'ride' : 'volunteer';
	return {
		id: row.id,
		groupId: row.group_id,
		groupName: group?.name ?? '',
		groupSlug: group?.slug ?? '',
		requesterUserId: row.requester_user_id,
		requesterName: requesterName || 'Community organizer',
		eventType,
		eventId: row.activity_event_id || row.volunteer_event_id,
		activityEventId: row.activity_event_id ?? null,
		volunteerEventId: row.volunteer_event_id ?? null,
		eventTitle: event?.title ?? 'Untitled event',
		eventSlug: event?.slug ?? '',
		eventStatus: event?.status ?? 'draft',
		eventStartsAt: event?.startsAt ?? event?.starts_at ?? event?.event_start ?? null,
		eventTimezone: event?.timezone ?? 'UTC',
		eventPublicPath:
			event?.publicPath ??
			(event?.slug
				? eventType === 'ride'
					? `/ride/${encodeURIComponent(event.slug)}`
					: `/volunteer/${encodeURIComponent(event.slug)}`
				: ''),
		message: row.message ?? '',
		status: row.status,
		decisionNote: row.decision_note ?? '',
		reviewedAt: row.reviewed_at ?? null,
		createdAt: row.created_at,
		updatedAt: row.updated_at
	};
}

/**
 * @param {{
 *   serviceSupabase?: any,
 *   activityEventId?: string | null,
 *   volunteerEventId?: string | null
 * }} [options]
 */
export async function loadActiveEventSponsorshipRequestCore({
	serviceSupabase = null,
	activityEventId = null,
	volunteerEventId = null
} = {}) {
	if (!serviceSupabase || (!activityEventId && !volunteerEventId)) return null;

	let rows = null;
	try {
		let query = serviceSupabase
			.from('event_sponsorship_requests')
			.select('*')
			.in('status', ['pending', 'declined'])
			.order('created_at', { ascending: false })
			.limit(1);

		if (activityEventId) {
			query = query.eq('activity_event_id', activityEventId);
		} else {
			query = query.eq('volunteer_event_id', volunteerEventId);
		}

		const { data, error } = await query;
		if (error) {
			console.warn('Unable to load active sponsorship request', error);
			return null;
		}
		rows = data;
	} catch (error) {
		console.warn('Unable to load active sponsorship request', error);
		return null;
	}
	const row = rows?.[0];
	if (!row) return null;

	/** @type {Record<string, any> | null} */
	let group = null;
	try {
		const { data: groupData, error: groupError } = await serviceSupabase
			.from('groups')
			.select('id, name, slug, city, state_region')
			.eq('id', row.group_id)
			.maybeSingle();
		if (groupError) {
			console.warn('Unable to load group for active sponsorship request', groupError);
		} else {
			group = groupData ?? null;
		}
	} catch (error) {
		console.warn('Unable to load group for active sponsorship request', error);
	}

	return hydrateRequestSummary(row, { group });
}

/**
 * @param {{
 *   serviceSupabase?: any,
 *   activityEventId?: string | null,
 *   volunteerEventId?: string | null
 * }} [options]
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
export async function cancelPendingSponsorshipRequestsForEventCore({
	serviceSupabase = null,
	activityEventId = null,
	volunteerEventId = null
} = {}) {
	if (!activityEventId && !volunteerEventId) return { ok: true };
	if (!serviceSupabase) {
		return { ok: false, error: 'Sponsorship cancellation is temporarily unavailable.' };
	}
	const nowIso = new Date().toISOString();
	try {
		let query = serviceSupabase
			.from('event_sponsorship_requests')
			.update({ status: 'cancelled', updated_at: nowIso })
			.eq('status', 'pending');

		if (activityEventId) {
			query = query.eq('activity_event_id', activityEventId);
		} else {
			query = query.eq('volunteer_event_id', volunteerEventId);
		}
		const { error } = await query;
		if (error) {
			console.warn('Unable to cancel superseded sponsorship requests', error);
			return { ok: false, error: 'Unable to cancel pending sponsorship request right now.' };
		}
		return { ok: true };
	} catch (error) {
		console.warn('Unable to cancel superseded sponsorship requests', error);
		return { ok: false, error: 'Unable to cancel pending sponsorship request right now.' };
	}
}

/**
 * @param {{
 *   supabase?: any,
 *   serviceSupabase?: any,
 *   user?: Record<string, any> | null,
 *   eventType?: string,
 *   eventId?: string,
 *   groupId?: string,
 *   message?: string | null,
 *   fetchImpl?: any,
 *   canManageRideFn?: ((supabase: any, activityEventId: string) => Promise<boolean> | boolean) | null,
 *   sendEmailFn?: ((payload: any, opts?: any) => Promise<any>) | null,
 *   publicOrigin?: string
 * }} [options]
 */
export async function createOrUpdateEventSponsorshipRequestCore({
	supabase = null,
	serviceSupabase = null,
	user = null,
	eventType = '',
	eventId = '',
	groupId = '',
	message = '',
	fetchImpl = undefined,
	canManageRideFn = null,
	sendEmailFn = null,
	publicOrigin = 'https://3fp.org'
} = {}) {
	if (!user?.id) {
		return { ok: false, status: 401, error: 'Authentication required.' };
	}
	if (!serviceSupabase) {
		return { ok: false, status: 503, error: 'Sponsorship requests are temporarily unavailable.' };
	}

	const normalizedType = safeTrim(eventType).toLowerCase();
	const normalizedEventId = safeTrim(eventId);
	const normalizedGroupId = safeTrim(groupId);
	const normalizedMessage = safeTrim(message).slice(0, MAX_MESSAGE_LENGTH) || null;

	if (!VALID_EVENT_TYPES.has(normalizedType) || !normalizedEventId || !normalizedGroupId) {
		return {
			ok: false,
			status: 400,
			error: 'Event type, event ID, and target organization are required.'
		};
	}

	const [targetEventLookup, groupLookup] = await Promise.all([
		loadTargetEventResult(serviceSupabase, normalizedType, normalizedEventId),
		loadGroupByFilter(
			serviceSupabase,
			'id, name, slug, city, state_region, public_contact_email',
			'id',
			normalizedGroupId
		)
	]);

	if (targetEventLookup.error) {
		return mapLookupFailureResponse(targetEventLookup, {
			logLabel: 'Unable to load event for sponsorship request',
			notFoundError: 'Event not found.',
			forbiddenError: 'You do not have permission to request sponsorship for this event.',
			serverError: 'Unable to create sponsorship request.'
		});
	}
	const targetEvent = targetEventLookup.event;
	if (!targetEvent) {
		return { ok: false, status: 404, error: 'Event not found.' };
	}

	if (groupLookup.error) {
		return mapLookupFailureResponse(groupLookup, {
			logLabel: 'Unable to load organization for sponsorship request',
			notFoundError: 'Organization not found.',
			forbiddenError: 'You do not have permission to request sponsorship for this event.',
			serverError: 'Unable to create sponsorship request.'
		});
	}
	const group = groupLookup.group;
	if (!group) {
		return { ok: false, status: 404, error: 'Organization not found.' };
	}

	const eventAccess = await resolveEventManagementAccess({
		supabase,
		serviceSupabase,
		userId: user.id,
		eventType: normalizedType,
		eventId: normalizedEventId,
		eventRecord: targetEvent,
		canManageRideFn
	});
	if (eventAccess.error) {
		if (isMissingSponsorshipSchemaError(eventAccess.error)) {
			console.error(
				'Unable to verify event management permission for sponsorship request',
				eventAccess.error
			);
			return sponsorshipSchemaUnavailableResponse();
		}
		const status = resolveSponsorshipErrorStatus(eventAccess.error, {
			validationStatus: 403,
			conflictStatus: 409,
			responseStatus: eventAccess.responseStatus
		});
		if (status !== 403) {
			if (status >= 500) {
				console.error(
					'Unable to verify event management permission for sponsorship request',
					eventAccess.error
				);
			}
			return {
				ok: false,
				status,
				error: 'Unable to create sponsorship request.'
			};
		}
	}

	if (!eventAccess.allowed) {
		return {
			ok: false,
			status: 403,
			error: 'You do not have permission to request sponsorship for this event.'
		};
	}

	const claimLookup = await resolveGroupClaimStatusResult(serviceSupabase, group.id);
	if (claimLookup.error) {
		console.error(
			'Unable to verify organization claim status for sponsorship request',
			claimLookup.error
		);
		if (isMissingSponsorshipSchemaError(claimLookup.error)) {
			return sponsorshipSchemaUnavailableResponse();
		}
		return {
			ok: false,
			status: resolveSponsorshipErrorStatus(claimLookup.error, {
				validationStatus: 400,
				conflictStatus: 409,
				responseStatus: claimLookup.responseStatus
			}),
			error: 'Unable to create sponsorship request.'
		};
	}
	if (claimLookup.claimed === false) {
		return {
			ok: false,
			status: 409,
			code: 'GROUP_UNCLAIMED',
			error:
				'This organization is unclaimed. Claim it inline to publish under its name, or continue with personal hosting.'
		};
	}

	const groupAccess = await resolveGroupManagementAccess(
		supabase,
		serviceSupabase,
		user.id,
		group.id
	);
	if (groupAccess.error) {
		if (isMissingSponsorshipSchemaError(groupAccess.error)) {
			console.error(
				'Unable to check group management status for sponsorship request',
				groupAccess.error
			);
			return sponsorshipSchemaUnavailableResponse();
		}
		const status = resolveSponsorshipErrorStatus(groupAccess.error, {
			validationStatus: 400,
			conflictStatus: 409,
			responseStatus: groupAccess.responseStatus
		});
		if (status >= 500) {
			console.error(
				'Unable to check group management status for sponsorship request',
				groupAccess.error
			);
		}
		return {
			ok: false,
			status,
			error:
				status === 403
					? 'You do not have permission to request sponsorship for this event.'
					: 'Unable to create sponsorship request.'
		};
	}
	if (groupAccess.allowed) {
		return {
			ok: false,
			status: 409,
			code: 'GROUP_ALREADY_MANAGED',
			error: 'You already manage this organization and can attach it directly.'
		};
	}

	const nowIso = new Date().toISOString();
	const eventColumn = normalizedType === 'ride' ? 'activity_event_id' : 'volunteer_event_id';
	/** @type {Record<string, any> | null} */
	let existingPending = null;
	try {
		const {
			data: pendingRow,
			error: pendingError,
			status: pendingStatus
		} = await serviceSupabase
			.from('event_sponsorship_requests')
			.select('*')
			.eq(eventColumn, normalizedEventId)
			.eq('status', 'pending')
			.maybeSingle();
		if (pendingError) {
			console.error('Unable to query pending sponsorship request', pendingError);
			if (isMissingSponsorshipSchemaError(pendingError)) {
				return sponsorshipSchemaUnavailableResponse();
			}
			return {
				ok: false,
				status: resolveSponsorshipErrorStatus(pendingError, {
					validationStatus: 400,
					conflictStatus: 409,
					responseStatus: pendingStatus
				}),
				error: 'Unable to create sponsorship request.'
			};
		}
		existingPending = pendingRow;
	} catch (error) {
		console.error('Unable to query pending sponsorship request', error);
		if (isMissingSponsorshipSchemaError(error)) {
			return sponsorshipSchemaUnavailableResponse();
		}
		return {
			ok: false,
			status: resolveSponsorshipErrorStatus(error, {
				validationStatus: 400,
				conflictStatus: 409
			}),
			error: 'Unable to create sponsorship request.'
		};
	}

	const previousHostGroupId = safeTrim(targetEvent.host_group_id) || null;

	if (existingPending && String(existingPending.group_id) === String(group.id)) {
		/** @type {Record<string, any> | null} */
		let updatedRow = null;
		try {
			let updateQuery = serviceSupabase
				.from('event_sponsorship_requests')
				.update({
					message: normalizedMessage,
					updated_at: nowIso
				})
				.eq('id', existingPending.id);
			if (typeof updateQuery?.eq === 'function') {
				updateQuery = updateQuery.eq('status', 'pending').eq('group_id', group.id);
			}
			const selectedQuery = updateQuery.select('*');
			const {
				data: savedRow,
				error: updateError,
				status: updateStatus
			} = typeof selectedQuery?.maybeSingle === 'function'
				? await selectedQuery.maybeSingle()
				: await selectedQuery.single();

			if (updateError) {
				console.error('Unable to update existing sponsorship request', updateError);
				if (isMissingSponsorshipSchemaError(updateError)) {
					return sponsorshipSchemaUnavailableResponse();
				}
				return {
					ok: false,
					status: resolveSponsorshipErrorStatus(updateError, {
						validationStatus: 400,
						conflictStatus: 409,
						responseStatus: updateStatus
					}),
					error: 'Unable to update sponsorship request.'
				};
			}
			updatedRow = savedRow;
		} catch (error) {
			console.error('Unable to update existing sponsorship request', error);
			if (isMissingSponsorshipSchemaError(error)) {
				return sponsorshipSchemaUnavailableResponse();
			}
			return {
				ok: false,
				status: resolveSponsorshipErrorStatus(error, {
					validationStatus: 400,
					conflictStatus: 409
				}),
				error: 'Unable to update sponsorship request.'
			};
		}

		if (!updatedRow) {
			return {
				ok: false,
				status: 409,
				error: 'Sponsorship request state changed. Refresh and try again.'
			};
		}

		const resetResult = await clearEventHostGroupForSponsorship({
			serviceSupabase,
			normalizedType,
			normalizedEventId,
			targetEvent,
			previousHostGroupId,
			userId: user.id,
			nowIso
		});
		if (!resetResult.ok) {
			const restoreResult = await restorePendingSponsorshipRequestState(
				serviceSupabase,
				existingPending,
				group.id,
				{
					message: existingPending.message ?? null,
					updated_at: existingPending.updated_at ?? nowIso
				},
				{ allowMissingRow: resetResult.status === 404 }
			);
			const failureStatus = resolveCompensatedFailureStatus(resetResult.status, restoreResult);
			return {
				ok: false,
				status: failureStatus,
				...('code' in resetResult && resetResult.code ? { code: resetResult.code } : {}),
				error: resetResult.error
			};
		}

		if (previousHostGroupId !== null) {
			const { requesterName, notified } = await notifySponsorshipGroupManagers({
				serviceSupabase,
				user,
				group,
				normalizedType,
				targetEvent,
				normalizedMessage,
				sendEmailFn,
				publicOrigin,
				fetchImpl
			});
			return {
				ok: true,
				status: 200,
				notified,
				data: hydrateRequestSummary(updatedRow, { group, event: targetEvent, requesterName })
			};
		}

		return {
			ok: true,
			status: 200,
			notified: false,
			data: hydrateRequestSummary(updatedRow, { group, event: targetEvent })
		};
	}

	if (existingPending) {
		/** @type {Record<string, any> | null} */
		let replacedRow = null;
		try {
			let replaceQuery = serviceSupabase
				.from('event_sponsorship_requests')
				.update({
					group_id: group.id,
					requester_user_id: user.id,
					message: normalizedMessage,
					reviewed_by_user_id: null,
					reviewed_at: null,
					decision_note: null,
					created_at: nowIso,
					updated_at: nowIso
				})
				.eq('id', existingPending.id);
			if (typeof replaceQuery?.eq === 'function') {
				replaceQuery = replaceQuery
					.eq('status', 'pending')
					.eq('group_id', existingPending.group_id);
			}
			const selectedReplace = replaceQuery.select('*');
			const {
				data: savedReplacement,
				error: replaceError,
				status: replaceStatus
			} = typeof selectedReplace?.maybeSingle === 'function'
				? await selectedReplace.maybeSingle()
				: await selectedReplace.single();

			if (replaceError) {
				console.error('Unable to replace pending sponsorship request', replaceError);
				if (isMissingSponsorshipSchemaError(replaceError)) {
					return sponsorshipSchemaUnavailableResponse();
				}
				return {
					ok: false,
					status: resolveSponsorshipErrorStatus(replaceError, {
						validationStatus: 400,
						conflictStatus: 409,
						responseStatus: replaceStatus
					}),
					error: 'Unable to create sponsorship request.'
				};
			}
			replacedRow = savedReplacement;
		} catch (error) {
			console.error('Unable to replace pending sponsorship request', error);
			if (isMissingSponsorshipSchemaError(error)) {
				return sponsorshipSchemaUnavailableResponse();
			}
			return {
				ok: false,
				status: resolveSponsorshipErrorStatus(error, {
					validationStatus: 400,
					conflictStatus: 409
				}),
				error: 'Unable to create sponsorship request.'
			};
		}

		if (!replacedRow) {
			return {
				ok: false,
				status: 409,
				error: 'Sponsorship request state changed. Refresh and try again.'
			};
		}

		const resetResult = await clearEventHostGroupForSponsorship({
			serviceSupabase,
			normalizedType,
			normalizedEventId,
			targetEvent,
			previousHostGroupId,
			userId: user.id,
			nowIso
		});
		if (!resetResult.ok) {
			const restoreResult = await restorePendingSponsorshipRequestState(
				serviceSupabase,
				existingPending,
				group.id,
				{
					group_id: existingPending.group_id,
					requester_user_id: existingPending.requester_user_id,
					message: existingPending.message ?? null,
					created_at: existingPending.created_at ?? nowIso,
					updated_at: existingPending.updated_at ?? nowIso
				},
				{ allowMissingRow: resetResult.status === 404 }
			);
			const failureStatus = resolveCompensatedFailureStatus(resetResult.status, restoreResult);
			return {
				ok: false,
				status: failureStatus,
				...('code' in resetResult && resetResult.code ? { code: resetResult.code } : {}),
				error: resetResult.error
			};
		}

		const { requesterName, notified } = await notifySponsorshipGroupManagers({
			serviceSupabase,
			user,
			group,
			normalizedType,
			targetEvent,
			normalizedMessage,
			sendEmailFn,
			publicOrigin,
			fetchImpl
		});

		return {
			ok: true,
			status: 201,
			notified,
			data: hydrateRequestSummary(replacedRow, {
				group,
				event: targetEvent,
				requesterName
			})
		};
	}

	const insertPayload = {
		group_id: group.id,
		requester_user_id: user.id,
		activity_event_id: normalizedType === 'ride' ? normalizedEventId : null,
		volunteer_event_id: normalizedType === 'volunteer' ? normalizedEventId : null,
		message: normalizedMessage,
		status: 'pending',
		created_at: nowIso,
		updated_at: nowIso
	};

	/** @type {Record<string, any> | null} */
	let createdRow = null;
	try {
		const selectedInsert = serviceSupabase
			.from('event_sponsorship_requests')
			.insert(insertPayload)
			.select('*');
		const {
			data: insertedRow,
			error: insertError,
			status: insertStatus
		} = typeof selectedInsert?.maybeSingle === 'function'
			? await selectedInsert.maybeSingle()
			: await selectedInsert.single();

		if (insertError) {
			console.error('Unable to create sponsorship request', insertError);
			if (isMissingSponsorshipSchemaError(insertError)) {
				return sponsorshipSchemaUnavailableResponse();
			}
			return {
				ok: false,
				status: resolveSponsorshipErrorStatus(insertError, {
					validationStatus: 400,
					conflictStatus: 409,
					responseStatus: insertStatus
				}),
				error: 'Unable to create sponsorship request.'
			};
		}
		createdRow = insertedRow;
	} catch (error) {
		console.error('Unable to create sponsorship request', error);
		if (isMissingSponsorshipSchemaError(error)) {
			return sponsorshipSchemaUnavailableResponse();
		}
		return {
			ok: false,
			status: resolveSponsorshipErrorStatus(error, {
				validationStatus: 400,
				conflictStatus: 409
			}),
			error: 'Unable to create sponsorship request.'
		};
	}

	if (!createdRow) {
		return {
			ok: false,
			status: 500,
			error: 'Unable to create sponsorship request.'
		};
	}

	const resetResult = await clearEventHostGroupForSponsorship({
		serviceSupabase,
		normalizedType,
		normalizedEventId,
		targetEvent,
		previousHostGroupId,
		userId: user.id,
		nowIso
	});
	if (!resetResult.ok) {
		const rollbackResult = await rollbackInsertedSponsorshipRequest(
			serviceSupabase,
			createdRow.id ?? null,
			nowIso
		);
		const failureStatus = resolveCompensatedFailureStatus(resetResult.status, rollbackResult);
		return {
			ok: false,
			status: failureStatus,
			...('code' in resetResult && resetResult.code ? { code: resetResult.code } : {}),
			error: resetResult.error
		};
	}

	const { requesterName, notified } = await notifySponsorshipGroupManagers({
		serviceSupabase,
		user,
		group,
		normalizedType,
		targetEvent,
		normalizedMessage,
		sendEmailFn,
		publicOrigin,
		fetchImpl
	});

	return {
		ok: true,
		status: 201,
		notified,
		data: hydrateRequestSummary(createdRow, {
			group,
			event: targetEvent,
			requesterName
		})
	};
}

/**
 * @param {{
 *   supabase?: any,
 *   serviceSupabase?: any,
 *   user?: Record<string, any> | null,
 *   requestId?: string,
 *   eventType?: string,
 *   eventId?: string,
 *   canManageRideFn?: ((supabase: any, activityEventId: string) => Promise<boolean> | boolean) | null
 * }} [options]
 */
export async function cancelEventSponsorshipRequestCore({
	supabase = null,
	serviceSupabase = null,
	user = null,
	requestId = '',
	eventType = '',
	eventId = '',
	canManageRideFn = null
} = {}) {
	if (!user?.id) {
		return { ok: false, status: 401, error: 'Authentication required.' };
	}
	if (!serviceSupabase) {
		return { ok: false, status: 503, error: 'Sponsorship requests are temporarily unavailable.' };
	}

	const normalizedRequestId = safeTrim(requestId);
	const normalizedCancelType = safeTrim(eventType).toLowerCase();
	const normalizedCancelEventId = safeTrim(eventId);
	const cancelEventCol =
		normalizedCancelType === 'ride' ? 'activity_event_id' : 'volunteer_event_id';

	let query = serviceSupabase.from('event_sponsorship_requests').select('*');
	if (normalizedRequestId) {
		query = query.eq('id', normalizedRequestId);
	} else if (VALID_EVENT_TYPES.has(normalizedCancelType) && normalizedCancelEventId) {
		query = query.eq('status', 'pending').eq(cancelEventCol, normalizedCancelEventId);
	} else {
		return { ok: false, status: 400, error: 'Request ID or event target is required.' };
	}

	/** @type {Record<string, any> | null} */
	let row = null;
	try {
		const { data: fetchedRow, error, status: lookupStatus } = await query.maybeSingle();
		if (error) {
			console.error('Unable to look up sponsorship request to cancel', error);
			if (isMissingSponsorshipSchemaError(error)) {
				return sponsorshipSchemaUnavailableResponse();
			}
			return {
				ok: false,
				status: resolveSponsorshipErrorStatus(error, {
					validationStatus: 400,
					conflictStatus: 409,
					responseStatus: lookupStatus
				}),
				error: 'Unable to cancel sponsorship request.'
			};
		}
		row = fetchedRow;
		if (!row && !normalizedRequestId) {
			const {
				data: cancelledRows,
				error: cancelledErr,
				status: cancelledStatus
			} = await serviceSupabase
				.from('event_sponsorship_requests')
				.select('*')
				.eq('status', 'cancelled')
				.eq(cancelEventCol, normalizedCancelEventId)
				.order('updated_at', { ascending: false })
				.limit(1);
			if (cancelledErr) {
				console.error('Unable to look up sponsorship request to cancel', cancelledErr);
				if (isMissingSponsorshipSchemaError(cancelledErr)) {
					return sponsorshipSchemaUnavailableResponse();
				}
				return {
					ok: false,
					status: resolveSponsorshipErrorStatus(cancelledErr, {
						validationStatus: 400,
						conflictStatus: 409,
						responseStatus: cancelledStatus
					}),
					error: 'Unable to cancel sponsorship request.'
				};
			}
			if (Array.isArray(cancelledRows) && cancelledRows[0]) {
				row = cancelledRows[0];
			}
		}
	} catch (error) {
		console.error('Unable to look up sponsorship request to cancel', error);
		if (isMissingSponsorshipSchemaError(error)) {
			return sponsorshipSchemaUnavailableResponse();
		}
		return {
			ok: false,
			status: resolveSponsorshipErrorStatus(error, {
				validationStatus: 400,
				conflictStatus: 409
			}),
			error: 'Unable to cancel sponsorship request.'
		};
	}
	if (!row) {
		return { ok: true, status: 200, data: { cancelled: false } };
	}

	const rowEventType = row.activity_event_id ? 'ride' : 'volunteer';
	const rowEventId = row.activity_event_id || row.volunteer_event_id;
	/** @type {Record<string, any> | null} */
	let loadedTargetEvent = null;
	let loadedTargetEventDone = false;

	let authorized = String(row.requester_user_id) === String(user.id);
	if (!authorized) {
		const targetEventLookup = await loadTargetEventResult(
			serviceSupabase,
			rowEventType,
			rowEventId
		);
		loadedTargetEventDone = true;
		if (targetEventLookup.error) {
			if (isMissingSponsorshipSchemaError(targetEventLookup.error)) {
				console.error(
					'Unable to load event while authorizing sponsorship cancellation',
					targetEventLookup.error
				);
				return sponsorshipSchemaUnavailableResponse();
			}
			const status = resolveSponsorshipErrorStatus(targetEventLookup.error, {
				validationStatus: 404,
				conflictStatus: 409,
				responseStatus: targetEventLookup.responseStatus
			});
			if (status >= 500 || status === 409) {
				if (status >= 500) {
					console.error(
						'Unable to load event while authorizing sponsorship cancellation',
						targetEventLookup.error
					);
				}
				return {
					ok: false,
					status,
					error: 'Unable to cancel sponsorship request.'
				};
			}
		}
		loadedTargetEvent = targetEventLookup.event;
		if (loadedTargetEvent) {
			const eventAccess = await resolveEventManagementAccess({
				supabase,
				serviceSupabase,
				userId: user.id,
				eventType: rowEventType,
				eventId: rowEventId,
				eventRecord: loadedTargetEvent,
				canManageRideFn
			});
			if (eventAccess.error) {
				if (isMissingSponsorshipSchemaError(eventAccess.error)) {
					console.error(
						'Unable to verify permission to cancel sponsorship request',
						eventAccess.error
					);
					return sponsorshipSchemaUnavailableResponse();
				}
				const status = resolveSponsorshipErrorStatus(eventAccess.error, {
					validationStatus: 403,
					conflictStatus: 409,
					responseStatus: eventAccess.responseStatus
				});
				if (status !== 403) {
					if (status >= 500) {
						console.error(
							'Unable to verify permission to cancel sponsorship request',
							eventAccess.error
						);
					}
					return {
						ok: false,
						status,
						error: 'Unable to cancel sponsorship request.'
					};
				}
			}
			authorized = eventAccess.allowed;
		}
	}

	if (!authorized) {
		return { ok: false, status: 403, error: 'You do not have permission to cancel this request.' };
	}

	const nowIso = new Date().toISOString();
	if (row.status === 'cancelled') {
		if (rowEventId && row.group_id) {
			const orphanCleanup = await cleanupOrphanedUncommittedHostGroup({
				supabase,
				serviceSupabase,
				eventType: rowEventType,
				eventId: rowEventId,
				groupId: row.group_id,
				targetEvent: loadedTargetEventDone ? loadedTargetEvent : undefined,
				nowIso
			});
			if (!orphanCleanup.ok) {
				if ('code' in orphanCleanup && orphanCleanup.code === 'SPONSORSHIP_SCHEMA_UNAVAILABLE') {
					return sponsorshipSchemaUnavailableResponse();
				}
				return {
					ok: false,
					status: orphanCleanup.status >= 500 ? orphanCleanup.status : 503,
					error: 'Unable to cancel sponsorship request.'
				};
			}
		}
		return { ok: true, status: 200, data: { cancelled: false } };
	}
	if (row.status !== 'pending') {
		return {
			ok: false,
			status: 409,
			error: `This sponsorship request was already ${row.status}.`
		};
	}
	try {
		let cancelQuery = serviceSupabase
			.from('event_sponsorship_requests')
			.update({ status: 'cancelled', updated_at: nowIso })
			.eq('id', row.id);
		if (typeof cancelQuery?.eq === 'function') {
			cancelQuery = cancelQuery.eq('status', 'pending');
		}

		/** @type {any} */
		let cancelError = null;
		/** @type {number | null} */
		let cancelStatus = null;
		let verifiedCancelled = false;
		let zeroPendingMatched = false;

		if (typeof cancelQuery?.select === 'function') {
			const selectedCancel = cancelQuery.select('id');
			if (typeof selectedCancel?.maybeSingle === 'function') {
				const { data: cancelledRow, error, status } = await selectedCancel.maybeSingle();
				cancelError = error;
				cancelStatus = status ?? null;
				if (!error) {
					if (cancelledRow) {
						verifiedCancelled = true;
					} else {
						zeroPendingMatched = true;
					}
				}
			}
		}

		if (!verifiedCancelled && !zeroPendingMatched && !cancelError) {
			const { data, count, error, status } = await cancelQuery;
			cancelError = error;
			cancelStatus = status ?? null;
			if (!error && (count === 0 || (Array.isArray(data) && data.length === 0))) {
				zeroPendingMatched = true;
			}
		}

		if (cancelError) {
			console.error('Unable to cancel sponsorship request', cancelError);
			if (isMissingSponsorshipSchemaError(cancelError)) {
				return sponsorshipSchemaUnavailableResponse();
			}
			return {
				ok: false,
				status: resolveSponsorshipErrorStatus(cancelError, {
					validationStatus: 400,
					conflictStatus: 409,
					responseStatus: cancelStatus
				}),
				error: 'Unable to cancel sponsorship request.'
			};
		}

		if (zeroPendingMatched) {
			const {
				data: latestRow,
				error: latestError,
				status: latestStatus
			} = await serviceSupabase
				.from('event_sponsorship_requests')
				.select('id, status')
				.eq('id', row.id)
				.maybeSingle();
			if (latestError) {
				console.error('Unable to verify sponsorship request state after cancel', latestError);
				if (isMissingSponsorshipSchemaError(latestError)) {
					return sponsorshipSchemaUnavailableResponse();
				}
				return {
					ok: false,
					status: resolveSponsorshipErrorStatus(latestError, {
						validationStatus: 400,
						conflictStatus: 409,
						responseStatus: latestStatus
					}),
					error: 'Unable to cancel sponsorship request.'
				};
			}
			if (latestRow && latestRow.status !== 'cancelled' && latestRow.status !== 'pending') {
				return {
					ok: false,
					status: 409,
					error: `This sponsorship request was already ${latestRow.status}.`
				};
			}
			return { ok: true, status: 200, data: { cancelled: false } };
		}
	} catch (error) {
		console.error('Unable to cancel sponsorship request', error);
		if (isMissingSponsorshipSchemaError(error)) {
			return sponsorshipSchemaUnavailableResponse();
		}
		return {
			ok: false,
			status: resolveSponsorshipErrorStatus(error, {
				validationStatus: 400,
				conflictStatus: 409
			}),
			error: 'Unable to cancel sponsorship request.'
		};
	}

	if (rowEventId && row.group_id) {
		const orphanCleanup = await cleanupOrphanedUncommittedHostGroup({
			supabase,
			serviceSupabase,
			eventType: rowEventType,
			eventId: rowEventId,
			groupId: row.group_id,
			targetEvent: loadedTargetEventDone ? loadedTargetEvent : undefined,
			nowIso
		});
		if (!orphanCleanup.ok) {
			try {
				const { error: restoreErr } = await serviceSupabase
					.from('event_sponsorship_requests')
					.update({ status: 'pending', updated_at: row.updated_at ?? nowIso })
					.eq('id', row.id)
					.eq('status', 'cancelled');
				if (restoreErr && safeTrim(restoreErr.code) !== '23505') {
					console.error(
						'Unable to restore cancelled sponsorship request after host cleanup failure',
						restoreErr
					);
				}
			} catch (restoreErr) {
				console.error(
					'Unable to restore cancelled sponsorship request after host cleanup failure',
					restoreErr
				);
			}
			if ('code' in orphanCleanup && orphanCleanup.code === 'SPONSORSHIP_SCHEMA_UNAVAILABLE') {
				return sponsorshipSchemaUnavailableResponse();
			}
			return {
				ok: false,
				status: orphanCleanup.status >= 500 ? orphanCleanup.status : 503,
				error: 'Unable to cancel sponsorship request.'
			};
		}
	}

	return { ok: true, status: 200, data: { cancelled: true, id: row.id } };
}

/**
 * @param {{
 *   serviceSupabase?: any,
 *   groupId?: string | null,
 *   group?: Record<string, any> | null,
 *   limit?: number
 * }} [options]
 */
export async function listGroupSponsorshipRequestsCore({
	serviceSupabase = null,
	groupId = null,
	group = null,
	limit = 50
} = {}) {
	if (!serviceSupabase || !groupId) return [];

	let rows = null;
	try {
		const { data, error } = await serviceSupabase
			.from('event_sponsorship_requests')
			.select('*')
			.eq('group_id', groupId)
			.in('status', ['pending', 'approved', 'declined'])
			.order('created_at', { ascending: false })
			.limit(Math.max(1, Math.min(200, Number(limit) || 50)));

		if (error || !Array.isArray(data) || data.length === 0) {
			if (error) {
				console.warn('Unable to list group sponsorship requests', error);
			}
			return [];
		}
		rows = data;
	} catch (error) {
		console.warn('Unable to list group sponsorship requests', error);
		return [];
	}

	const activityIds = Array.from(new Set(rows.map((r) => r.activity_event_id).filter(Boolean)));
	const volunteerIds = Array.from(new Set(rows.map((r) => r.volunteer_event_id).filter(Boolean)));
	const requesterIds = Array.from(new Set(rows.map((r) => r.requester_user_id).filter(Boolean)));

	/** @type {{ data?: any[] | null, error?: any }} */
	let activityRes = { data: [] };
	/** @type {{ data?: any[] | null, error?: any }} */
	let volunteerRes = { data: [] };
	/** @type {{ data?: any[] | null, error?: any }} */
	let profilesRes = { data: [] };
	try {
		[activityRes, volunteerRes, profilesRes] = await Promise.all([
			activityIds.length
				? serviceSupabase
						.from('activity_events')
						.select('id, title, slug, status, starts_at, timezone')
						.in('id', activityIds)
				: Promise.resolve({ data: [] }),
			volunteerIds.length
				? serviceSupabase
						.from('volunteer_events')
						.select('id, title, slug, status, event_start, timezone')
						.in('id', volunteerIds)
				: Promise.resolve({ data: [] }),
			requesterIds.length
				? serviceSupabase
						.from('profiles')
						.select('user_id, full_name, email')
						.in('user_id', requesterIds)
				: Promise.resolve({ data: [] })
		]);
		const hydrationError = activityRes?.error || volunteerRes?.error || profilesRes?.error;
		if (hydrationError) {
			console.warn('Unable to hydrate group sponsorship request details', hydrationError);
		}
	} catch (error) {
		console.warn('Unable to hydrate group sponsorship request details', error);
	}

	const activitiesById = new Map(
		(activityRes.data ?? []).map((/** @type {any} */ item) => [
			String(item.id),
			{
				...item,
				startsAt: item.starts_at,
				publicPath: item.slug ? `/ride/${encodeURIComponent(item.slug)}` : '/ride'
			}
		])
	);
	const volunteersById = new Map(
		(volunteerRes.data ?? []).map((/** @type {any} */ item) => [
			String(item.id),
			{
				...item,
				startsAt: item.event_start,
				publicPath: item.slug ? `/volunteer/${encodeURIComponent(item.slug)}` : '/volunteer'
			}
		])
	);
	const requesterNamesById = new Map(
		(profilesRes.data ?? []).map((/** @type {any} */ profile) => [
			String(profile.user_id),
			safeTrim(profile.full_name) || safeTrim(profile.email) || 'Community organizer'
		])
	);

	return rows.map((row) => {
		const event = row.activity_event_id
			? activitiesById.get(String(row.activity_event_id))
			: volunteersById.get(String(row.volunteer_event_id));
		const requesterName =
			requesterNamesById.get(String(row.requester_user_id)) || 'Community organizer';
		return hydrateRequestSummary(row, { group, event, requesterName });
	});
}

/**
 * Verify with serviceSupabase that an authenticated user manages group_id on a
 * pending event_sponsorship_requests row for the target ride or volunteer event.
 *
 * @param {{
 *   supabase?: any,
 *   serviceSupabase?: any,
 *   userId?: string | null,
 *   eventType?: string,
 *   eventId?: string | null,
 *   slug?: string | null
 * }} [options]
 */
export async function verifyPendingSponsorshipPreviewCore({
	supabase = null,
	serviceSupabase = null,
	userId = null,
	eventType = '',
	eventId = null,
	slug = null
} = {}) {
	const normalizedUserId = safeTrim(userId);
	const normalizedType = safeTrim(eventType).toLowerCase();
	const normalizedEventId = safeTrim(eventId);
	const normalizedSlug = safeTrim(slug);

	if (!serviceSupabase || !normalizedUserId || !VALID_EVENT_TYPES.has(normalizedType)) {
		return null;
	}
	if (!normalizedEventId && !normalizedSlug) {
		return null;
	}

	let targetEvent = null;
	try {
		if (normalizedType === 'ride') {
			let query = serviceSupabase
				.from('activity_events')
				.select(
					'id, activity_type, title, slug, status, starts_at, ends_at, timezone, host_user_id, created_by_user_id, host_group_id, contact_email'
				)
				.eq('activity_type', 'ride');
			query = normalizedEventId
				? query.eq('id', normalizedEventId)
				: query.eq('slug', normalizedSlug);
			const { data, error } = await query.maybeSingle();
			if (error || !data) return null;
			targetEvent = {
				...data,
				eventType: 'ride',
				startsAt: data.starts_at,
				endsAt: data.ends_at,
				publicPath: data.slug ? `/ride/${encodeURIComponent(data.slug)}` : '/ride'
			};
		} else {
			let query = serviceSupabase
				.from('volunteer_events')
				.select(
					'id, title, slug, status, event_start, event_end, timezone, host_user_id, created_by_user_id, host_group_id, contact_email'
				);
			query = normalizedEventId
				? query.eq('id', normalizedEventId)
				: query.eq('slug', normalizedSlug);
			const { data, error } = await query.maybeSingle();
			if (error || !data) return null;
			targetEvent = {
				...data,
				eventType: 'volunteer',
				startsAt: data.event_start,
				endsAt: data.event_end,
				publicPath: data.slug ? `/volunteer/${encodeURIComponent(data.slug)}` : '/volunteer'
			};
		}
	} catch {
		return null;
	}

	const eventColumn = normalizedType === 'ride' ? 'activity_event_id' : 'volunteer_event_id';
	let pendingRows = null;
	try {
		const { data, error } = await serviceSupabase
			.from('event_sponsorship_requests')
			.select('*')
			.eq(eventColumn, targetEvent.id)
			.eq('status', 'pending')
			.order('created_at', { ascending: false })
			.limit(5);

		if (error) {
			console.warn('Unable to verify pending sponsorship preview', error);
			return null;
		}
		pendingRows = Array.isArray(data) ? data : [];
	} catch (error) {
		console.warn('Unable to verify pending sponsorship preview', error);
		return null;
	}

	for (const row of pendingRows) {
		if (!row?.group_id) continue;
		const canManageGroup = await canUserManageGroupCore(
			supabase,
			serviceSupabase,
			normalizedUserId,
			row.group_id
		);
		if (!canManageGroup) continue;

		/** @type {Record<string, any> | null} */
		let group = null;
		try {
			const { data: groupData, error: groupError } = await serviceSupabase
				.from('groups')
				.select('id, name, slug, city, state_region')
				.eq('id', row.group_id)
				.maybeSingle();
			if (groupError) {
				console.warn('Unable to load group for pending sponsorship preview', groupError);
			} else {
				group = groupData ?? null;
			}
		} catch (error) {
			console.warn('Unable to load group for pending sponsorship preview', error);
		}

		return {
			event: targetEvent,
			group,
			request: hydrateRequestSummary(row, { group, event: targetEvent })
		};
	}

	return null;
}

/**
 * Sanitize a ride record for read-only sponsorship preview by an unapproved club manager.
 *
 * @param {Record<string, any> | null | undefined} ride
 */
export function sanitizeRideSponsorshipPreview(ride) {
	if (!ride || typeof ride !== 'object') return null;
	const activity = ride.activity
		? {
				...ride.activity,
				contact_email: null,
				contact_phone: null
			}
		: null;
	const occurrences = Array.isArray(ride.occurrences)
		? ride.occurrences.map((occ) => ({
				...occ,
				rsvps: []
			}))
		: [];
	const hosts = Array.isArray(ride.hosts)
		? ride.hosts.map((host) => ({
				userId: host?.userId ?? null,
				profile: host?.profile
					? {
							userId: host.profile.userId ?? null,
							fullName: host.profile.fullName ?? null,
							email: null
						}
					: null
			}))
		: [];
	const groupManagers = Array.isArray(ride.groupManagers)
		? ride.groupManagers.map((manager) => ({
				userId: manager?.userId ?? null,
				role: manager?.role ?? null,
				profile: manager?.profile
					? {
							userId: manager.profile.userId ?? null,
							fullName: manager.profile.fullName ?? null,
							email: null
						}
					: null
			}))
		: [];
	return {
		...ride,
		activity,
		source_event_id: ride.source_event_id ?? ride.activity?.source_event_id ?? null,
		external_event_url: ride.external_event_url ?? ride.rideDetails?.external_event_url ?? null,
		external_organizer_name:
			ride.external_organizer_name ?? ride.rideDetails?.external_organizer_name ?? null,
		canManageRsvps: false,
		rideDetails: ride.rideDetails ?? null,
		occurrences,
		recurrenceRule: ride.recurrenceRule ?? null,
		exclusions: Array.isArray(ride.exclusions) ? ride.exclusions : [],
		difficultyLevels: Array.isArray(ride.difficultyLevels) ? ride.difficultyLevels : [],
		ridingDisciplines: Array.isArray(ride.ridingDisciplines) ? ride.ridingDisciplines : [],
		hosts,
		groupManagers,
		emailTemplates: []
	};
}

/**
 * Load sanitized read-only volunteer event preview data using serviceSupabase
 * after verifyPendingSponsorshipPreviewCore has authorized the viewer.
 *
 * @param {{
 *   serviceSupabase?: any,
 *   eventId?: string | null
 * }} [options]
 */
export async function loadVolunteerSponsorshipPreviewCore({
	serviceSupabase = null,
	eventId = null
} = {}) {
	const normalizedEventId = safeTrim(eventId);
	if (!serviceSupabase || !normalizedEventId) return null;

	const { data: rawEvent, error: eventError } = await serviceSupabase
		.from('volunteer_events')
		.select('*')
		.eq('id', normalizedEventId)
		.maybeSingle();
	if (eventError || !rawEvent) return null;

	const event = {
		...rawEvent,
		host_group_details: null,
		host_group_id: rawEvent.host_group_id ?? null,
		contact_email: null,
		contact_phone: null
	};

	const [hostGroupRes, eventTypeRes, opportunitiesRes, questionsRes] = await Promise.all([
		event.host_group_id
			? serviceSupabase.from('groups').select('*').eq('id', event.host_group_id).maybeSingle()
			: Promise.resolve({ data: null }),
		event.event_type_slug
			? serviceSupabase
					.from('volunteer_event_types')
					.select('*')
					.eq('slug', event.event_type_slug)
					.maybeSingle()
			: Promise.resolve({ data: null }),
		serviceSupabase
			.from('volunteer_opportunities')
			.select('*')
			.eq('event_id', event.id)
			.order('title', { ascending: true }),
		serviceSupabase
			.from('volunteer_custom_questions')
			.select('*')
			.eq('event_id', event.id)
			.order('position', { ascending: true })
	]);

	const opportunityRows = Array.isArray(opportunitiesRes?.data) ? opportunitiesRes.data : [];
	const opportunityIds = opportunityRows.map((opp) => opp?.id).filter(Boolean);
	/** @type {any[]} */
	let shiftRows = [];
	if (opportunityIds.length > 0) {
		const { data: shiftsData } = await serviceSupabase
			.from('volunteer_opportunity_shifts')
			.select('*')
			.in('opportunity_id', opportunityIds)
			.order('starts_at', { ascending: true });
		shiftRows = Array.isArray(shiftsData) ? shiftsData : [];
	}

	const shiftsByOppId = new Map();
	for (const shift of shiftRows) {
		const oppId = String(shift?.opportunity_id ?? '');
		if (!oppId) continue;
		if (!shiftsByOppId.has(oppId)) shiftsByOppId.set(oppId, []);
		shiftsByOppId.get(oppId)?.push(shift);
	}

	const opportunities = opportunityRows.map((opp) => ({
		...opp,
		shifts: shiftsByOppId.get(String(opp.id)) ?? []
	}));

	return {
		event,
		hostGroup: hostGroupRes?.data ?? null,
		eventType: eventTypeRes?.data ?? null,
		opportunities,
		customQuestions: Array.isArray(questionsRes?.data) ? questionsRes.data : [],
		signups: [],
		signupShifts: [],
		signupResponses: [],
		profiles: [],
		shiftSignupCounts: {},
		approvalCounts: { confirmed: 0, pending: 0 },
		userSignups: [],
		organizerEmail: '',
		isSponsorshipPreview: true,
		canManage: false,
		canManageEvent: false,
		draftForbidden: false,
		authRequired: false
	};
}

/**
 * Detach an uncommitted `host_group_id === groupId` left behind on an event by a
 * double-faulted approval attempt once no approved sponsorship or direct host-group
 * management authorizes that organization on the event.
 *
 * @param {{
 *   supabase?: any,
 *   serviceSupabase: any,
 *   eventType: string,
 *   eventId: string,
 *   groupId: string,
 *   targetEvent?: Record<string, any> | null,
 *   nowIso: string
 * }} options
 */
async function cleanupOrphanedUncommittedHostGroup({
	supabase = null,
	serviceSupabase,
	eventType,
	eventId,
	groupId,
	targetEvent = undefined,
	nowIso
}) {
	/** @type {Record<string, any> | null} */
	let resolvedEvent = targetEvent ?? null;
	if (targetEvent === undefined) {
		const lookup = await loadTargetEventResult(serviceSupabase, eventType, eventId);
		if (lookup.error) {
			if (isMissingSponsorshipSchemaError(lookup.error)) {
				console.error(
					'Unable to verify event host state while cleaning up sponsorship request',
					lookup.error
				);
				return sponsorshipSchemaUnavailableResponse();
			}
			const status = resolveSponsorshipErrorStatus(lookup.error, {
				validationStatus: 404,
				conflictStatus: 409,
				responseStatus: lookup.responseStatus
			});
			if (status === 404) {
				return { ok: true, status: 200 };
			}
			console.error(
				'Unable to verify event host state while cleaning up sponsorship request',
				lookup.error
			);
			return { ok: false, status: status >= 500 ? status : 503 };
		}
		resolvedEvent = lookup.event;
	}
	if (!resolvedEvent || String(safeTrim(resolvedEvent.host_group_id)) !== String(groupId)) {
		return { ok: true, status: 200 };
	}

	const eventColumn = eventType === 'ride' ? 'activity_event_id' : 'volunteer_event_id';
	try {
		const {
			data: approvedRows,
			error: approvedError,
			status: approvedStatus
		} = await serviceSupabase
			.from('event_sponsorship_requests')
			.select('id')
			.eq(eventColumn, eventId)
			.eq('group_id', groupId)
			.eq('status', 'approved')
			.limit(1);
		if (approvedError) {
			console.error(
				'Unable to check approved sponsorship state while cleaning up event host',
				approvedError
			);
			if (isMissingSponsorshipSchemaError(approvedError)) {
				return sponsorshipSchemaUnavailableResponse();
			}
			const status = resolveSponsorshipErrorStatus(approvedError, {
				validationStatus: 500,
				conflictStatus: 409,
				responseStatus: approvedStatus
			});
			return { ok: false, status: status >= 500 ? status : 503 };
		}
		if (Array.isArray(approvedRows) && approvedRows.length > 0) {
			return { ok: true, status: 200 };
		}
	} catch (error) {
		console.error('Unable to check approved sponsorship state while cleaning up event host', error);
		if (isMissingSponsorshipSchemaError(error)) {
			return sponsorshipSchemaUnavailableResponse();
		}
		const status = resolveSponsorshipErrorStatus(error, {
			validationStatus: 500,
			conflictStatus: 409
		});
		return { ok: false, status: status >= 500 ? status : 503 };
	}

	const hostUserIds = Array.from(
		new Set([safeTrim(resolvedEvent.host_user_id), safeTrim(resolvedEvent.created_by_user_id)])
	).filter(Boolean);
	for (const candidateUserId of hostUserIds) {
		const access = await resolveGroupManagementAccess(
			supabase,
			serviceSupabase,
			candidateUserId,
			groupId
		);
		if (access.error) {
			console.error(
				'Unable to verify host group management while cleaning up event host',
				access.error
			);
			const status = resolveSponsorshipErrorStatus(access.error, {
				validationStatus: 500,
				conflictStatus: 409,
				responseStatus: access.responseStatus
			});
			return { ok: false, status: status >= 500 ? status : 503 };
		}
		if (access.allowed) {
			return { ok: true, status: 200 };
		}
	}

	const detachResult = await rollbackApprovedEventHostGroup({
		serviceSupabase,
		eventType,
		eventId,
		groupId,
		previousHostGroupId: null,
		nowIso
	});
	if (!detachResult.ok) {
		return { ok: false, status: detachResult.status >= 500 ? detachResult.status : 503 };
	}
	resolvedEvent.host_group_id = null;
	return { ok: true, status: 200 };
}

/**
 * @param {{
 *   supabase?: any,
 *   serviceSupabase?: any,
 *   user?: Record<string, any> | null,
 *   groupSlug?: string,
 *   requestId?: string,
 *   decision?: string,
 *   decisionNote?: string | null,
 *   fetchImpl?: any,
 *   sendEmailFn?: ((payload: any, opts?: any) => Promise<any>) | null,
 *   invalidateGroupCacheFn?: ((target: any, maybeSlug?: any) => any) | null,
 *   publicOrigin?: string
 * }} [options]
 */
export async function reviewEventSponsorshipRequestCore({
	supabase = null,
	serviceSupabase = null,
	user = null,
	groupSlug = '',
	requestId = '',
	decision = '',
	decisionNote = '',
	fetchImpl = undefined,
	sendEmailFn = null,
	invalidateGroupCacheFn = invalidateGroupSnapshotCache,
	publicOrigin = 'https://3fp.org'
} = {}) {
	if (!user?.id) {
		return { ok: false, status: 401, error: 'Authentication required.' };
	}
	if (!serviceSupabase) {
		return { ok: false, status: 503, error: 'Sponsorship review is temporarily unavailable.' };
	}

	const normalizedDecision = safeTrim(decision).toLowerCase();
	if (normalizedDecision !== 'approve' && normalizedDecision !== 'decline') {
		return { ok: false, status: 400, error: 'Decision must be "approve" or "decline".' };
	}

	const groupLookup = await loadGroupByFilter(
		serviceSupabase,
		'id, name, slug',
		'slug',
		safeTrim(groupSlug)
	);
	if (groupLookup.error) {
		return mapLookupFailureResponse(groupLookup, {
			logLabel: 'Unable to query organization for sponsorship review',
			notFoundError: 'Organization not found.',
			forbiddenError:
				'You do not have permission to review sponsorship requests for this organization.',
			serverError: 'Unable to review sponsorship request. Please try again.'
		});
	}
	const group = groupLookup.group;
	if (!group) {
		return { ok: false, status: 404, error: 'Organization not found.' };
	}

	const groupAccess = await resolveGroupManagementAccess(
		supabase,
		serviceSupabase,
		user.id,
		group.id
	);
	if (groupAccess.error) {
		if (isMissingSponsorshipSchemaError(groupAccess.error)) {
			console.error(
				'Unable to verify organization management for sponsorship review',
				groupAccess.error
			);
			return sponsorshipSchemaUnavailableResponse();
		}
		const status = resolveSponsorshipErrorStatus(groupAccess.error, {
			validationStatus: 403,
			conflictStatus: 409,
			responseStatus: groupAccess.responseStatus
		});
		if (status !== 403) {
			if (status >= 500) {
				console.error(
					'Unable to verify organization management for sponsorship review',
					groupAccess.error
				);
			}
			return {
				ok: false,
				status,
				error: 'Unable to review sponsorship request. Please try again.'
			};
		}
	}
	if (!groupAccess.allowed) {
		return {
			ok: false,
			status: 403,
			error: 'You do not have permission to review sponsorship requests for this organization.'
		};
	}

	/** @type {Record<string, any> | null} */
	let existing = null;
	try {
		const {
			data: existingRow,
			error: existingError,
			status: existingStatus
		} = await serviceSupabase
			.from('event_sponsorship_requests')
			.select('*')
			.eq('id', safeTrim(requestId))
			.eq('group_id', group.id)
			.maybeSingle();

		if (existingError) {
			if (isMissingSponsorshipSchemaError(existingError)) {
				console.error('Unable to query sponsorship request for review', existingError);
				return sponsorshipSchemaUnavailableResponse();
			}
			const status = resolveSponsorshipErrorStatus(existingError, {
				validationStatus: 404,
				conflictStatus: 409,
				responseStatus: existingStatus
			});
			if (status >= 500) {
				console.error('Unable to query sponsorship request for review', existingError);
				return {
					ok: false,
					status,
					error: 'Unable to review sponsorship request. Please try again.'
				};
			}
			return {
				ok: false,
				status,
				error:
					status === 403
						? 'You do not have permission to review sponsorship requests for this organization.'
						: status === 404
							? 'Sponsorship request not found.'
							: 'Unable to review sponsorship request. Please try again.'
			};
		}
		existing = existingRow;
	} catch (error) {
		if (isMissingSponsorshipSchemaError(error)) {
			console.error('Unable to query sponsorship request for review', error);
			return sponsorshipSchemaUnavailableResponse();
		}
		const status = resolveSponsorshipErrorStatus(error, {
			validationStatus: 404,
			conflictStatus: 409
		});
		if (status >= 500) {
			console.error('Unable to query sponsorship request for review', error);
			return {
				ok: false,
				status,
				error: 'Unable to review sponsorship request. Please try again.'
			};
		}
		return {
			ok: false,
			status,
			error:
				status === 403
					? 'You do not have permission to review sponsorship requests for this organization.'
					: status === 404
						? 'Sponsorship request not found.'
						: 'Unable to review sponsorship request. Please try again.'
		};
	}

	if (!existing) {
		return { ok: false, status: 404, error: 'Sponsorship request not found.' };
	}
	const eventType = existing.activity_event_id ? 'ride' : 'volunteer';
	const eventId = existing.activity_event_id || existing.volunteer_event_id;
	const nowIso = new Date().toISOString();

	if (existing.status !== 'pending') {
		if (existing.status === 'cancelled' && eventId) {
			const orphanCleanup = await cleanupOrphanedUncommittedHostGroup({
				supabase,
				serviceSupabase,
				eventType,
				eventId,
				groupId: group.id,
				nowIso
			});
			if (!orphanCleanup.ok) {
				if ('code' in orphanCleanup && orphanCleanup.code === 'SPONSORSHIP_SCHEMA_UNAVAILABLE') {
					return sponsorshipSchemaUnavailableResponse();
				}
				return {
					ok: false,
					status: orphanCleanup.status >= 500 ? orphanCleanup.status : 503,
					error: 'Unable to review sponsorship request. Please try again.'
				};
			}
		}
		return {
			ok: false,
			status: 409,
			error: `This sponsorship request was already ${existing.status}.`
		};
	}

	const targetEventLookup = await loadTargetEventResult(serviceSupabase, eventType, eventId);
	if (targetEventLookup.error) {
		return mapLookupFailureResponse(targetEventLookup, {
			logLabel: 'Unable to load target event for sponsorship review',
			notFoundError: 'The requested event is no longer available.',
			forbiddenError:
				'You do not have permission to review sponsorship requests for this organization.',
			serverError: 'Unable to review sponsorship request. Please try again.'
		});
	}
	const targetEvent = targetEventLookup.event;
	if (!targetEvent) {
		return { ok: false, status: 404, error: 'The requested event is no longer available.' };
	}
	if (
		eventType === 'ride' &&
		normalizedDecision === 'approve' &&
		targetEvent.host_user_id === null &&
		!targetEvent.host_group_id
	) {
		await cancelPendingSponsorshipRequestsForEventCore({
			serviceSupabase,
			activityEventId: eventId
		});
		return {
			ok: false,
			status: 409,
			error: 'This ride is unhosted and can no longer be attached through a sponsorship request.'
		};
	}

	const nextStatus = normalizedDecision === 'approve' ? 'approved' : 'declined';
	const cleanNote = safeTrim(decisionNote).slice(0, MAX_MESSAGE_LENGTH) || null;
	const observedHostGroupId = safeTrim(targetEvent.host_group_id) || null;
	const observedRideHostUserId =
		eventType === 'ride' && typeof targetEvent.host_user_id === 'string'
			? safeTrim(targetEvent.host_user_id) || undefined
			: undefined;
	const hadUncommittedSameGroupLink = observedHostGroupId === String(group.id);
	const previousHostGroupId = hadUncommittedSameGroupLink ? null : observedHostGroupId;

	const rollbackOrCleanupApprovedHostLink = () =>
		hadUncommittedSameGroupLink
			? cleanupOrphanedUncommittedHostGroup({
					supabase,
					serviceSupabase,
					eventType,
					eventId,
					groupId: group.id,
					targetEvent,
					nowIso
				})
			: rollbackApprovedEventHostGroup({
					serviceSupabase,
					eventType,
					eventId,
					groupId: group.id,
					previousHostGroupId,
					nowIso
				});

	if (normalizedDecision === 'approve') {
		const linkResult = await attachApprovedHostGroupToEvent({
			serviceSupabase,
			eventType,
			eventId,
			groupId: group.id,
			expectedHostGroupId: observedHostGroupId,
			expectedHostUserId: observedRideHostUserId,
			nowIso
		});
		if (!linkResult.ok) {
			return linkResult;
		}
	} else if (hadUncommittedSameGroupLink) {
		const detachResult = await cleanupOrphanedUncommittedHostGroup({
			supabase,
			serviceSupabase,
			eventType,
			eventId,
			groupId: group.id,
			targetEvent,
			nowIso
		});
		if (!detachResult.ok) {
			if ('code' in detachResult && detachResult.code === 'SPONSORSHIP_SCHEMA_UNAVAILABLE') {
				return sponsorshipSchemaUnavailableResponse();
			}
			return {
				ok: false,
				status: detachResult.status >= 500 ? detachResult.status : 503,
				error: 'Unable to review sponsorship request. Please try again.'
			};
		}
	}

	/** @type {Record<string, any> | null} */
	let updatedRequest = null;
	/** @type {any} */
	let reviewWriteError = null;
	/** @type {number | null} */
	let reviewWriteStatus = null;

	try {
		let reviewUpdateQuery = serviceSupabase
			.from('event_sponsorship_requests')
			.update({
				status: nextStatus,
				reviewed_by_user_id: user.id,
				reviewed_at: nowIso,
				decision_note: cleanNote,
				updated_at: nowIso
			})
			.eq('id', existing.id)
			.eq('status', 'pending');
		if (typeof reviewUpdateQuery?.eq === 'function') {
			reviewUpdateQuery = reviewUpdateQuery.eq('group_id', group.id);
		}
		const selectedReview = reviewUpdateQuery.select('*');
		const {
			data: updatedRow,
			error: updateError,
			status: updateStatus
		} = typeof selectedReview?.maybeSingle === 'function'
			? await selectedReview.maybeSingle()
			: await selectedReview.single();

		if (updateError) {
			reviewWriteError = updateError;
			reviewWriteStatus = updateStatus ?? null;
		} else {
			updatedRequest = updatedRow;
		}
	} catch (error) {
		reviewWriteError = error;
	}

	if (reviewWriteError) {
		if (isMissingSponsorshipSchemaError(reviewWriteError)) {
			if (normalizedDecision === 'approve') {
				await rollbackOrCleanupApprovedHostLink();
			}
			console.error('Unable to update sponsorship request during review', reviewWriteError);
			return sponsorshipSchemaUnavailableResponse();
		}

		const primaryStatus = resolveSponsorshipErrorStatus(reviewWriteError, {
			validationStatus: 400,
			conflictStatus: 409,
			constraintAsConflict: true,
			responseStatus: reviewWriteStatus
		});

		if (normalizedDecision === 'approve' && primaryStatus >= 500) {
			/** @type {Record<string, any> | null} */
			let readBackRow = null;
			/** @type {any} */
			let readBackError = null;
			/** @type {number | null} */
			let readBackStatus = null;
			let readBackSucceeded = false;

			try {
				const {
					data,
					error: lookupError,
					status: lookupStatus
				} = await serviceSupabase
					.from('event_sponsorship_requests')
					.select('*')
					.eq('id', existing.id)
					.maybeSingle();
				if (lookupError) {
					readBackError = lookupError;
					readBackStatus = lookupStatus ?? null;
				} else if (typeof lookupStatus === 'number' && lookupStatus >= 500) {
					readBackError = new Error(`Read-back returned HTTP ${lookupStatus}`);
					readBackStatus = lookupStatus;
				} else {
					readBackRow = data ?? null;
					readBackSucceeded = true;
				}
			} catch (lookupError) {
				readBackError = lookupError;
			}

			if (!readBackSucceeded) {
				console.error(
					'Unable to verify sponsorship request state after ambiguous approval write',
					readBackError
				);
				console.error('Unable to update sponsorship request during review', reviewWriteError);
				if (isMissingSponsorshipSchemaError(readBackError)) {
					return sponsorshipSchemaUnavailableResponse();
				}
				const resolvedReadBackStatus = resolveSponsorshipErrorStatus(readBackError, {
					validationStatus: 503,
					conflictStatus: 503,
					responseStatus: readBackStatus
				});
				const inconclusiveStatus = resolvedReadBackStatus === 503 ? 503 : primaryStatus;
				return {
					ok: false,
					status: inconclusiveStatus,
					error: 'Unable to update sponsorship request. Refresh and try again.'
				};
			}

			if (
				readBackRow?.status === 'approved' &&
				String(readBackRow.group_id || '') === String(group.id)
			) {
				if (
					readBackRow.reviewed_by_user_id &&
					String(readBackRow.reviewed_by_user_id) !== String(user.id)
				) {
					return {
						ok: false,
						status: 409,
						error: 'This sponsorship request was already approved.'
					};
				}
				updatedRequest = readBackRow;
			} else {
				const rollbackResult = await rollbackOrCleanupApprovedHostLink();
				const status = resolveCompensatedFailureStatus(primaryStatus, rollbackResult);
				if (status >= 500) {
					console.error('Unable to update sponsorship request during review', reviewWriteError);
				}
				return {
					ok: false,
					status,
					error: 'Unable to update sponsorship request. Refresh and try again.'
				};
			}
		} else {
			/** @type {{ ok: boolean, status: number }} */
			let rollbackResult = { ok: true, status: 200 };
			if (normalizedDecision === 'approve') {
				rollbackResult = await rollbackOrCleanupApprovedHostLink();
			}
			const status = resolveCompensatedFailureStatus(primaryStatus, rollbackResult);
			if (status >= 500) {
				console.error('Unable to update sponsorship request during review', reviewWriteError);
			}
			return {
				ok: false,
				status,
				error: 'Unable to update sponsorship request. Refresh and try again.'
			};
		}
	}

	if (!updatedRequest) {
		/** @type {Record<string, any> | null} */
		let concurrentRow = null;
		/** @type {any} */
		let concurrentLookupError = null;
		/** @type {number | null} */
		let concurrentLookupStatus = null;
		try {
			const {
				data,
				error: lookupError,
				status: lookupStatus
			} = await serviceSupabase
				.from('event_sponsorship_requests')
				.select('id, status, group_id')
				.eq('id', existing.id)
				.maybeSingle();
			if (lookupError) {
				concurrentLookupError = lookupError;
				concurrentLookupStatus = lookupStatus ?? null;
			} else {
				concurrentRow = data ?? null;
			}
		} catch (lookupError) {
			concurrentLookupError = lookupError;
		}

		if (concurrentLookupError) {
			console.error(
				'Unable to verify sponsorship request state after concurrent review update',
				concurrentLookupError
			);
			if (isMissingSponsorshipSchemaError(concurrentLookupError)) {
				return sponsorshipSchemaUnavailableResponse();
			}
			const recheckStatus = resolveSponsorshipErrorStatus(concurrentLookupError, {
				validationStatus: 500,
				conflictStatus: 409,
				responseStatus: concurrentLookupStatus
			});
			return {
				ok: false,
				status: recheckStatus >= 500 ? recheckStatus : 503,
				error: 'Unable to update sponsorship request. Refresh and try again.'
			};
		}

		const concurrentlyApprovedSameGroup =
			concurrentRow?.status === 'approved' &&
			String(concurrentRow.group_id || '') === String(group.id);

		if (normalizedDecision === 'approve' && !concurrentlyApprovedSameGroup) {
			const rollbackResult = await rollbackOrCleanupApprovedHostLink();
			if (!rollbackResult.ok) {
				if ('code' in rollbackResult && rollbackResult.code === 'SPONSORSHIP_SCHEMA_UNAVAILABLE') {
					return sponsorshipSchemaUnavailableResponse();
				}
				return {
					ok: false,
					status: rollbackResult.status >= 500 ? rollbackResult.status : 503,
					error: 'Unable to update sponsorship request. Refresh and try again.'
				};
			}
		}

		return {
			ok: false,
			status: 409,
			error: concurrentlyApprovedSameGroup
				? 'This sponsorship request was already approved.'
				: 'Unable to update sponsorship request. Refresh and try again.'
		};
	}

	if (normalizedDecision === 'approve') {
		targetEvent.host_group_id = group.id;
		if (typeof invalidateGroupCacheFn === 'function') {
			invalidateGroupCacheFn({ groupId: group.id, slug: group.slug });
		}
	}

	try {
		const { data: requesterProfile } = await serviceSupabase
			.from('profiles')
			.select('email, full_name')
			.eq('user_id', existing.requester_user_id)
			.maybeSingle();
		const requesterEmail = safeTrim(requesterProfile?.email);
		if (requesterEmail && requesterEmail.includes('@') && typeof sendEmailFn === 'function') {
			const baseOrigin = safeTrim(publicOrigin).replace(/\/$/, '');
			const eventUrl = baseOrigin
				? `${baseOrigin}${targetEvent.publicPath}`
				: targetEvent.publicPath;
			const actionWord = normalizedDecision === 'approve' ? 'approved' : 'declined';
			const textLines = [
				`${group.name} ${actionWord} your sponsorship request for "${targetEvent.title}".`,
				normalizedDecision === 'approve'
					? `${group.name} is now listed as the host organization on your event page.`
					: 'Your event remains under your personal hosting.',
				cleanNote ? `Note from ${group.name}: ${cleanNote}` : null,
				eventUrl ? `View event: ${eventUrl}` : null
			].filter(Boolean);

			await sendEmailFn(
				{
					to: [requesterEmail],
					subject: `Sponsorship ${actionWord}: ${targetEvent.title} (${group.name})`,
					text: textLines.join('\n'),
					html: `<p><strong>${escapeHtml(group.name)}</strong> ${escapeHtml(actionWord)} your sponsorship request for <strong>${escapeHtml(targetEvent.title)}</strong>.</p>${cleanNote ? `<p><strong>Note:</strong> ${escapeHtml(cleanNote)}</p>` : ''}${eventUrl ? `<p><a href="${escapeHtml(eventUrl)}">View event</a></p>` : ''}`,
					tags: [
						{ Name: 'context', Value: 'event-sponsorship-decision' },
						{ Name: 'decision', Value: nextStatus }
					]
				},
				{ fetch: fetchImpl }
			);
		}
	} catch (emailError) {
		console.warn('Sponsorship decision saved, but requester notification failed', emailError);
	}

	return {
		ok: true,
		status: 200,
		data: hydrateRequestSummary(updatedRequest, { group, event: targetEvent })
	};
}
