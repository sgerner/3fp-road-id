# API request safeguards

A scan of 158 files under `src/routes/api` found repeated rate-limit responses, session checks, body validation and cron authorization. Response shape, limits and required permissions vary by endpoint. A common middleware layer would obscure those differences. The clearest repeated policy was how all 14 cron endpoints select credentials for 12 database secret names.

## Finding and change

Separate parsers make it easy to introduce an unintended fallback or to change which credential wins when headers disagree. Consolidate header selection by secret name and reject missing credentials before invoking the database verifier. Preserve these existing contracts in order of precedence.

| Jobs                                                                                  | First         | Second        | Last                 |
| ------------------------------------------------------------------------------------- | ------------- | ------------- | -------------------- |
| Group updates, ride emails, SMS dispatch and reminders                                | X-Cron-Secret | Authorization | None                 |
| Membership and volunteer emails                                                       | X-Cron-Secret | Authorization | X-Vercel-Secret      |
| Domain status, ride imports and maintenance, social publishing, storage deduplication | Authorization | X-Cron-Secret | X-Vercel-Secret      |
| Domain renewals, accounting sync, merchandise sync                                    | Authorization | X-Cron-Secret | X-Vercel-Cron-Secret |

Authorization accepts a raw token or a case-insensitive Bearer prefix. Select one value before verification. Never retry a lower-priority header after an invalid credential. Preserve the environment checks on domain renewals (before database verification) and membership and volunteer emails (after database verification), including existing error handling and cache controls. The two ride jobs share a secret, as do the two SMS jobs. Changing these bindings would require coordinating scheduler configuration.

Thirteen new tests cover conflicting headers, unsupported aliases, missing credentials, unknown jobs and each job’s fallback order. The targeted run passed 87 tests, including the 74 that passed before the refactor. The same nine database-dependent tests were skipped in both runs.
