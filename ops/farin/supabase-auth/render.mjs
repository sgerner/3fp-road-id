import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BRAND, wrapHtmlWithBranding } from '../../../src/lib/email/branding.js';

const directory = process.argv[2];
if (!directory) throw new Error('Pass an output directory for the Supabase Auth templates.');
mkdirSync(directory, { recursive: true });

const templates = [
	['sign-in', 'Sign in to 3 Feet Please', 'Use the button to sign in to your account.'],
	[
		'confirmation',
		'Confirm your email address',
		'Confirm your email to finish setting up your account.'
	],
	['invite', 'Accept your 3 Feet Please invitation', 'Use the button to accept your invitation.'],
	['recovery', 'Reset your password', 'Use the button to choose a new password.'],
	[
		'email-change',
		'Confirm your email address change',
		'Confirm the change from {{ .Email }} to {{ .NewEmail }}.'
	],
	['reauthentication', 'Confirm it’s you', 'Enter this one-time code to continue.']
];

for (const [name, title, message] of templates) {
	const action =
		name === 'reauthentication'
			? ''
			: `<p><a href="{{ .ConfirmationURL }}" style="display:inline-block;padding:12px 20px;background:${BRAND.accent};color:${BRAND.background};text-decoration:none;border-radius:6px;font-weight:bold">${title}</a></p>`;
	const code = '{{ if .Token }}<p>One-time code: <strong>{{ .Token }}</strong></p>{{ end }}';
	const html = wrapHtmlWithBranding(`<p>${message}</p>${action}${code}`, {
		category: 'Account security',
		subjectLine: title,
		portalUrl: 'https://3fp.org',
		actionLabel: 'Visit 3 Feet Please',
		recipientReason: 'If you didn’t request this email, you can ignore it.'
	});
	writeFileSync(join(directory, `${name}.html`), html + '\n');
}
