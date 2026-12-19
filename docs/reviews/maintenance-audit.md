# Maintenance audit, December 2026

Started at aa4ccecc. Reviewed tracked source for identical files, repeated helpers and shared security decisions. Checked the production and development dependency trees, migration ordering, CI and deployment guardrails. This is a static maintenance review with regression tests. It does not certify deployed configuration, database contents or every execution path.

## Scope and decisions

- [Development tooling](vite-security.md) records the dependency update.
- [Cron routes](api-simplification.md), [server text handling](server-simplification.md) and [client links](client-simplification.md) record the application findings and exceptions.
- A byte comparison across source, scripts, operations, workflows and Supabase found three pairs of identical files. Two pairs are short admin redirects with explicit permission checks. One pair contains accessible redirect placeholders. Keep these framework entry points independent.
- Historical database migrations are immutable. Verify the existing migration sequence and retain pinned workflow and container references. Keep independent deployment checks at the CI and host boundaries.

## Ride tooling

Six scripts copy the same local environment parser and service role client setup. A credential or session handling change would need six synchronized edits. Share these in a scripts-only module. Preserve shell precedence, quoted values, literal hashes, first-definition wins, optional files, URL fallback and disabled session persistence and refresh. Keep credential validation after argument handling so help and invalid arguments require no secrets.

Weekly Rides and Bike to Work Phoenix also duplicate argument handling. Share the flags, retain each command's help and opposite geocoding defaults, and test both with synthetic values. Keep the more specialized Meetup, seed, maintenance and geocoding options separate.
