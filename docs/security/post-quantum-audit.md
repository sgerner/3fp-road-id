# Cryptographic and post-quantum audit

The December 10–13, 2026 review covered the 3FP application and the Farin deployment.
The table describes observations during the review. Hybrid key exchange protects
traffic against retrospective decryption. Certificate and software signatures
need separate migration. Classical signatures are a migration priority, not
evidence that an attacker has broken them.

| Priority   | Area                     | Evidence and remaining work                                                                                                                                                                                                                                                                                                |
| ---------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| High       | Backups                  | Switched to age 1.4 with ML-KEM-768/X25519. Verified recovery and offsite checksums before retiring legacy archives. Repeat isolated restores and keep independent offline recovery material.                                                                                                                              |
| High       | TLS                      | Raised the public minimum to TLS 1.2 and verified rejection of 1.0 and 1.1. TLS 1.3 negotiated X25519MLKEM768 at the edge and on sampled origin connections. P-256 certificate authentication remains classical.                                                                                                           |
| High       | Authentication           | Supabase Auth issues RS256 with RSA-3072. The public JWKS includes a second RSA-4096 key. Both are interim because deployed GoTrue lacks ML-DSA issuance. Preserve legacy verification for dependent consumers until migrated.                                                                                             |
| High       | Provider authentication  | Delegated Workspace OAuth and a read-only Directory request succeeded with RSA-4096. RS256 is a provider compatibility exception. Review keyless delegated signing before the next renewal.                                                                                                                                |
| High       | Internal transport       | Require authenticated TLS on private database and gateway links. Stage trust roots and hostname validation per client before enforcement. See the interoperability results below.                                                                                                                                          |
| Medium     | SSH and CI               | Farin negotiated hybrid sntrup761/X25519 with Ed25519 authentication. CI now selects only supported hybrid exchanges, preferring ML-KEM. Actions and base images are pinned and release attestations are verified. Verify signature algorithm support across the build and deployment chain before replacing signing keys. |
| Medium     | Runtime and outbound TLS | Node 26.15.0 with OpenSSL 3.5.10 negotiated hybrid TLS to Google OAuth, Mercury and SES. Stripe selected X25519 and rejected a hybrid-only probe. Retest with the provider before enforcement.                                                                                                                             |
| Medium     | DNS and email            | Cloudflare signing was enabled during the review. Validate the parent DS and resolver authentication separately. DNSSEC algorithm 13 and observed RSA-2048 DKIM are classical. Inventory tenant DKIM and test replacement selectors before rotation.                                                                       |
| Retain     | Application data         | Preserve AES-256-GCM, HKDF-SHA256, secure hashes, HMAC and password hashing. Keep key separation and unique nonces.                                                                                                                                                                                                        |
| Unverified | External systems         | Inventory passkeys, VPN peers, external mail systems and third-party signing services with their operators. Where WireGuard lacks native hybrid support, evaluate a unique securely distributed 256-bit preshared key per peer.                                                                                            |

## Session compatibility and rollout

The optional JWKS verifier checks the configured issuer, audience, expiry,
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

- In isolation, the deployed PostgreSQL 17.6 image completed a libpq
  verify-full query using an ML-DSA-65 certificate, TLS 1.3 and AES-256-GCM.
  It rejected X25519MLKEM768 as a curve setting and failed a hybrid-only
  handshake. Test a supported image with hybrid group selection. Migrate
  clients individually, check pg_stat_ssl and preserve the previous listener
  until rollback has been exercised.
- Isolated ML-DSA mutual TLS with Caddy required a process-wide Go option
  that broke a classical outbound connection. Test a dedicated proxy, strict
  origin trust, authenticated origin pulls and renewal in a staging zone
  before routing traffic. Keep the previous route and trust configuration.
- Stage supported OpenSSH 10.6 or newer and OpenSSL 3.5 or newer on a parallel
  host. Verify mlkem768x25519-sha256 and ssh-mldsa44-ed25519 on the operator
  and CI paths. Add and pin hybrid keys before removing classical ones.
  Retain console recovery and the working host during cutover.
- For DNSSEC rollback, remove the parent DS and wait for cached records to
  expire before stopping signing. Confirm positive and negative answers with
  independent validating resolvers.

This public report omits credential incident details, recovery locations and
operator-specific procedures. Track those separately in restricted records.
