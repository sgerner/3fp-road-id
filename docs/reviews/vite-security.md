# Development server dependency review

At aa4ccecc, the production audit was clean. The full npm audit flagged the locked Vite 8.3.3 for [GHSA-p4f5-76q4-ffq7](https://github.com/advisories/GHSA-p4f5-76q4-ffq7). Network exposure of a vulnerable development server can allow remote code execution. The dependency finding alone says nothing about past exposure.

Raise the minimum and lockfile to 8.3.8 on the same minor line. Refresh local installs with `npm ci` and restart any existing development servers. Verify both dependency audits, application checks, tests and the Node production build.
