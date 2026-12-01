<script>
	import LegalClauseRow from '#lib/components/legal/LegalClauseRow.svelte';
	import LegalDocumentShell from '#lib/components/legal/LegalDocumentShell.svelte';
</script>

<LegalDocumentShell
	metaTitle="Terms of Service | 3 Feet Please"
	metaDescription="Terms of Service for using 3fp.org."
	headingId="terms-heading"
	titlePrefix="Terms of"
	titleAccent="Service"
	lead="Rules of the road for using 3fp.org, managing community groups, and participating in optional SMS updates."
	lastUpdated="September 19, 2026"
	currentPath="/terms"
>
	<LegalClauseRow number="01" title="Acceptance of Terms">
		<p class="text-surface-200 m-0 text-base leading-relaxed">
			By accessing or using 3fp.org, you agree to these Terms of Service. If you do not agree, do
			not use the service.
		</p>
	</LegalClauseRow>

	<LegalClauseRow number="02" title="Accounts and Access">
		<p class="text-surface-200 m-0 text-base leading-relaxed">
			You are responsible for maintaining account security and for activity that occurs under your
			account. You must not use the service for unlawful, abusive, or unauthorized purposes.
		</p>
	</LegalClauseRow>

	<LegalClauseRow number="03" title="Group and Social Management">
		<p class="text-surface-200 m-0 text-base leading-relaxed">
			Only authorized managers/owners of claimed groups may use social publishing tools. You
			represent that you have rights to post, schedule, and manage connected social accounts and
			submitted content.
		</p>
	</LegalClauseRow>

	<LegalClauseRow number="04" title="User Content">
		<p class="text-surface-200 m-0 text-base leading-relaxed">
			You retain rights to content you submit. By posting content through 3FP, you grant us a
			limited license to host, process, and transmit that content as needed to provide the service.
		</p>
	</LegalClauseRow>

	<LegalClauseRow number="05" title="Third-Party Services">
		<p class="text-surface-200 m-0 text-base leading-relaxed">
			3FP integrates with third-party services such as Meta (Facebook and Instagram), Supabase, and
			SignalWire. Your use of those services is also subject to their own terms and policies.
		</p>
	</LegalClauseRow>

	<LegalClauseRow number="06" title="Optional SMS Messages">
		<p class="text-surface-200 m-0 text-base leading-relaxed">
			If you separately opt in from your authenticated profile, 3FP may send recurring plain-text
			SMS messages about selected ride reminders, volunteer shifts, event-admin replies, and bike
			valet coordination. Message frequency varies and message and data rates may apply. Reply STOP
			to opt out, START to rejoin, or HELP for help. Multimedia messages are not supported. SMS is
			limited to lawful service communications; abuse, spam, automated bulk messaging, and misuse of
			the reply feature are prohibited.
		</p>
	</LegalClauseRow>

	<LegalClauseRow number="07" title="Disclaimers and Liability">
		<p class="text-surface-200 m-0 text-base leading-relaxed">
			The service is provided "as is" without warranties to the fullest extent permitted by law. To
			the maximum extent allowed by law, 3FP is not liable for indirect, incidental, or
			consequential damages.
		</p>
	</LegalClauseRow>

	<LegalClauseRow number="08" title="Changes and Contact">
		<p class="text-surface-200 m-0 text-base leading-relaxed">
			We may update these terms from time to time. Questions can be sent to
			<a href="mailto:hi@3fp.org" class="text-primary-500 font-bold underline">hi@3fp.org</a>.
		</p>
	</LegalClauseRow>
</LegalDocumentShell>
