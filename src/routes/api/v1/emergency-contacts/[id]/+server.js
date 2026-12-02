import { json } from '@sveltejs/kit';
import { resolveVerifiedSession } from '#lib/server/session';
import { createRequestSupabaseClient } from '#lib/server/supabaseClient';
import { readJsonBody } from '#lib/server/security';
import { pickEmergencyContactFields } from '#lib/server/emergencyContacts';
import { normalizeContactPhoneInput } from '#lib/server/roadIdProfile';
import { validateDialablePhoneInput } from '#lib/server/roadIdProfile';

/**
 * @param {any} rawId
 * @returns {number | null}
 */
function parseContactId(rawId) {
	const trimmed = String(rawId ?? '').trim();
	if (!/^[1-9]\d*$/.test(trimmed)) return null;
	const numeric = Number(trimmed);
	return Number.isSafeInteger(numeric) ? numeric : null;
}

export async function PUT({ request, cookies, params }) {
	const { accessToken, user } = await resolveVerifiedSession(cookies);
	if (!accessToken || !user?.id) {
		return json({ error: 'Authentication required.' }, { status: 401 });
	}

	const contactId = parseContactId(params.id);
	if (contactId === null) {
		return json({ error: 'Invalid emergency contact ID.' }, { status: 400 });
	}
	const parsedBody = await readJsonBody(request, { maxBytes: 8 * 1024 });
	if (!parsedBody.ok) {
		return json({ error: parsedBody.error }, { status: parsedBody.status });
	}
	const payload = parsedBody.value;
	if (
		(payload?.profile_id && payload.profile_id !== user.id) ||
		(payload?.user_id && payload.user_id !== user.id)
	) {
		return json({ error: 'You can only update contacts for your own profile.' }, { status: 403 });
	}
	const safeFields = pickEmergencyContactFields(payload);
	if (!safeFields) {
		return json({ error: 'No valid contact fields were provided.' }, { status: 400 });
	}
	if (
		Object.prototype.hasOwnProperty.call(safeFields, 'contact_name') &&
		!safeFields.contact_name
	) {
		return json({ error: 'Enter a name for each emergency contact.' }, { status: 400 });
	}
	if (typeof safeFields.contact_phone === 'string') {
		const phoneValidation = validateDialablePhoneInput(safeFields.contact_phone, {
			allowEmpty: false,
			errorMessage: 'Enter a valid phone number for each emergency contact.'
		});
		if (!phoneValidation.ok) {
			return json({ error: phoneValidation.error }, { status: 400 });
		}
		safeFields.contact_phone = normalizeContactPhoneInput(safeFields.contact_phone);
	}
	const requestSupabase = createRequestSupabaseClient(accessToken);

	const { data: existing, error: existingError } = await requestSupabase
		.from('emergency_contacts')
		.select('id, profile_id')
		.eq('id', contactId)
		.eq('profile_id', user.id)
		.maybeSingle();

	if (existingError) {
		return json({ error: existingError.message }, { status: 400 });
	}

	if (!existing) {
		return json({ error: 'Contact not found.' }, { status: 404 });
	}

	const { data, error } = await requestSupabase
		.from('emergency_contacts')
		.update(safeFields)
		.eq('id', contactId)
		.eq('profile_id', user.id)
		.select();

	if (error) {
		return json({ error: error.message }, { status: 400 });
	}

	return json(data[0]);
}

export const PATCH = PUT;

export async function DELETE({ cookies, params }) {
	const { accessToken, user } = await resolveVerifiedSession(cookies);
	if (!accessToken || !user?.id) {
		return json({ error: 'Authentication required.' }, { status: 401 });
	}

	const contactId = parseContactId(params.id);
	if (contactId === null) {
		return json({ error: 'Invalid emergency contact ID.' }, { status: 400 });
	}
	const requestSupabase = createRequestSupabaseClient(accessToken);

	const { data, error } = await requestSupabase
		.from('emergency_contacts')
		.delete()
		.eq('id', contactId)
		.eq('profile_id', user.id)
		.select();

	if (error) {
		return json({ error: error.message }, { status: 400 });
	}
	if (!Array.isArray(data) || data.length === 0) {
		return json({ error: 'Contact not found.' }, { status: 404 });
	}

	const remainingRes = await requestSupabase
		.from('emergency_contacts')
		.select('id, contact_name, contact_phone')
		.eq('profile_id', user.id)
		.order('id', { ascending: true });
	if (!remainingRes.error) {
		const nextPrimary = Array.isArray(remainingRes.data) ? (remainingRes.data[0] ?? null) : null;
		await requestSupabase
			.from('profiles')
			.update({
				emergency_contact_name: nextPrimary?.contact_name || null,
				emergency_contact_phone: nextPrimary?.contact_phone || null
			})
			.eq('user_id', user.id);
	}

	return json({ message: 'Contact deleted successfully' });
}
