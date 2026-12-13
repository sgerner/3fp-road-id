# Cryptographic and post-quantum audit

The December 10–13, 2026 review covered the 3FP application and the Farin deployment.
The table describes observations during the review. Hybrid key exchange protects
traffic against retrospective decryption. Certificate and software signatures
need separate migration. Classical signatures are a migration priority, not
evidence that an attacker has broken them.

| Priority   | Area                     | Evidence and remaining work                                                                                                                                                                                                                                                               |
| ---------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| High       | Backups                  | Switched to age 1.4 with ML-KEM-768/X25519. Verified recovery and offsite checksums before retiring legacy archives. Repeat isolated restores and keep independent offline recovery material.                                                                                             |
| High       | TLS                      | Raised the public minimum to TLS 1.2 and verified rejection of 1.0 and 1.1. TLS 1.3 negotiated X25519MLKEM768 at the edge and on sampled origin connections. P-256 certificate authentication remains classical.                                                                          |
| High       | Authentication           | Supabase Auth issues RS256 with RSA-3072. The public JWKS includes a second RSA-4096 key. Both are interim because deployed GoTrue lacks ML-DSA issuance. Preserve legacy verification for dependent consumers until migrated.                                                            |
| High       | Provider authentication  | Delegated Workspace OAuth and a read-only Directory request succeeded with RSA-4096. RS256 is a provider compatibility exception. Review keyless delegated signing before the next renewal.                                                                                               |
| High       | Internal transport       | PostgreSQL network connections require TLS for non-loopback clients. All five database clients have certificate and hostname verification. Private HTTP proxy hops remain separate work.                                                                                                  |
| Medium     | SSH and CI               | Farin runs OpenSSH 10.6p2 with OpenSSL 3.5.10. External SSH negotiated ML-KEM/X25519. Existing CI and operator authentication keys remain classical. Actions, images and attestations retain their existing integrity controls.                                                           |
| Medium     | Runtime and outbound TLS | Node 26.15.0 with OpenSSL 3.5.10 negotiated hybrid TLS to Google OAuth, Mercury and SES. Stripe selected X25519 and rejected a hybrid-only probe. Retest with the provider before enforcement.                                                                                            |
| Medium     | DNS and email            | Cloudflare signing was enabled during the review. Two parent servers returned the expected DS and two independent resolvers validated the delegation. DNSSEC algorithm 13 and observed RSA-2048 DKIM are classical. Inventory tenant DKIM and test replacement selectors before rotation. |
| Retain     | Application data         | Preserve AES-256-GCM, HKDF-SHA256, secure hashes, HMAC and password hashing. Keep key separation and unique nonces.                                                                                                                                                                       |
| Unverified | External systems         | Inventory passkeys, VPN peers, external mail systems and third-party signing services with their operators. Where WireGuard lacks native hybrid support, evaluate a unique securely distributed 256-bit preshared key per peer.                                                           |

## Session compatibility and rollout

The deployed RS256-only JWKS verifier checks the configured issuer, audience, expiry,
subject, algorithm and RSA modulus size. Auth remains authoritative. See the
[Farin runbook](../../ops/farin/README.md) for configuration. Publish new
keys before signing and allow for the one-minute application cache and upstream
caches. Confirm refresh, OAuth, MFA, signed URLs, Storage and RLS before
retiring a key. Never switch issuance back to HS256.

Focused tests covered rotation, rejected signatures, legacy sessions, token
limits and logout. Chromium exercised chunked cookies. The gateway accepted
an 8168-character bearer token and rejected 8170. The cap is conservative.
Keep a chunk-aware rollback build before introducing larger tokens. Older
readers cannot reconstruct split sessions. Measure latency and header sizes
again with representative ML-DSA tokens once the issuer and consumers support
standardized signatures. Do not truncate tokens or invent an algorithm identifier.

## Interoperability and rollback

### Production transport changes on December 13, 2026

**PostgreSQL.** Auth, PostgREST, Storage, metadata and backup use the private
database CA. The Storage notification listener required explicit TLS parameters
in its connection URL in addition to the application pool settings. Non-loopback
TCP rules require TLS and SCRAM. Local socket and container loopback rules
are unchanged. Every sampled network session used TLS 1.3 with AES-256-GCM.
Plaintext, incorrect names and unknown issuers failed. Auth login, refresh,
public session cookies, Storage bucket listing, metadata schema reads, REST,
schema and globals dumps passed. The temporary user was deleted.

PostgreSQL 17.6 rejected X25519MLKEM768 as a curve and a hybrid-only handshake
failed. Separately, isolated PostgreSQL 17.6 tests varied the CA and server
certificate while holding P-384 key exchange fixed. All images passed the
RSA-4096 control. The following results cover ML-DSA-65 server authentication
only, with disposable data and local trust for database users.

| Client and test                | Passed ML-DSA-65         | Failed ML-DSA-65 |
| ------------------------------ | ------------------------ | ---------------- |
| Auth migration                 | None tested successfully | 2.186.0, 2.199.0 |
| PostgREST schema dump          | 16.8                     | 14.8, 14.18      |
| Postgres Meta bundled pg query | 0.100.1, 1.1.1           | 0.96.3           |
| Storage bundled pg query       | 1.48.26                  | —                |
| Backup schema dump             | pg_dump 17.12            | —                |

[Supabase self-hosting pins](https://github.com/supabase/supabase/blob/342e6e2af614f4b43a7347bd36d7195706cb86ef/docker/docker-compose.yml)
include Auth 2.199.0, PostgREST 14.18 and Meta 0.100.1. Production now runs digest-pinned Auth 2.199.0, PostgREST 16.8 and Meta
0.100.1. PostgREST 16.8 passed the certificate test where 14.18 failed.
Auth still requires the RSA database certificate.

Before rollout, the encrypted backup passed its checksum. On an isolated
Auth restore, all 11 new migrations completed and the old migration runner
accepted the resulting schema. Roll back images with the saved Compose file.
Keep additive migrations in place. A full restore requires reconciling later
writes. After rollout, a pre-existing synthetic session, refresh and fresh
login passed with 1,263-byte RS256 tokens. Both REST versions exposed 496
paths to the service role. Anonymous profile reads returned no rows, malformed
tokens returned 401, and authenticated user-specific lookups passed. Metadata,
Storage and health checks passed. Synthetic accounts were deleted.
An unfiltered profile read with a three-row limit timed out (SQLSTATE 57014)
under both releases. After [PR #532](https://github.com/sgerner/3fp-road-id/pull/532)
batched manager checks, the live request returned only the caller's profile in
316 ms. Both signup triggers were restored from the recorded schema. A new
test account received one non-admin profile with the correct email, and
deleting the account removed the profile. These checks
sampled API behavior and did not exercise every route or identity provider.

The running PostgreSQL 17 process loads OpenSSL 3.6.0, but its
[curve selection](https://github.com/postgres/postgres/blob/REL_17_STABLE/src/backend/libpq/be-secure-openssl.c)
requires an EC curve. [PostgreSQL 18](https://www.postgresql.org/docs/18/runtime-config-connection.html#GUC-SSL-GROUPS)
adds group-list support. No matching Supabase 18 image was found during the
audit. Once available, restore into staging, validate extensions and backups,
test `ssl_groups = 'X25519MLKEM768:secp384r1'`, and measure negotiated groups
per client before a major-version cutover. TLS 1.3 alone does not prove hybrid
key exchange.

Use RSA-4096 and P-384 temporarily. Retest hybrid groups
and ML-DSA across all clients after upgrades. Renew the database certificate
before December 13, 2027. Restore the previous access rules before reverting
clients if rollback is necessary. The persistent access file is selected at
the next database startup. Its path was checked with the server binary and the
same rules were loaded and tested live without a restart.

**Cloudflare.** Authenticated Origin Pulls now use ML-DSA-65 client
certificates on the apex, www and Supabase. The deployed Caddy build accepted
a mixed chain in a Go client test without changing process-wide settings.
A temporary marker verified client authentication on all three public paths
and was removed before enforcement. External direct connections failed even
with spoofed forwarding headers. The on-host deployer retains a direct path
to the application. Supabase requires the client certificate at the TLS layer.

Cloudflare still authenticates the origin with the existing public certificate.
The [custom origin trust store](https://developers.cloudflare.com/ssl/origin-configuration/custom-origin-trust-store/)
requires a paid add-on and supersedes public CA trust. Keep strict validation
and revisit ML-DSA server certificates when free interoperable trust is available.
Renew both client certificates before December 13, 2027. Preserve the CA
mount and host configuration during proxy updates. On rollback, relax the
origin requirement before disabling client certificate presentation.

**SSH.** The dedicated service uses portable OpenSSH 10.6p2 and a private
OpenSSL 3.5.10 build. Ubuntu's packaged libraries remain installed for ABI
compatibility. Rebuild the dedicated software when security updates ship.
An isolated login used ML-KEM key exchange and ssh-mldsa44-ed25519 host and
user signatures. The external operator login negotiated mlkem768x25519-sha256
with the existing Ed25519 pin. SFTP passed. Stage and independently pin new
operator and CI keys before retiring existing access. Retain the distribution
listener for rollback and verify the service after a scheduled reboot.

### DNS recovery

- For DNSSEC rollback, remove the parent DS and wait for cached records to
  expire before stopping signing. Confirm positive and negative answers with
  independent validating resolvers.

This public report omits credential incident details, recovery locations and
operator-specific procedures. Track those separately in restricted records.
