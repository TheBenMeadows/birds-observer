# Security

## Report a vulnerability

Report a vulnerability privately through GitHub: open the repository's Security tab and click "Report a vulnerability". The report is visible only to the maintainers. Do not open a public issue for a vulnerability.

The service in `bin/` and `src/`, the scripts in `scripts/` and the systemd unit in `deploy/` are in scope. The service is unaudited and signs with hot keys (see the README); a report that shows a way to make it spend more than its configured caps is the most useful kind.

## Checks that run

- **Scorecard** (`.github/workflows/scorecard.yml`, weekly and on push to main): the OpenSSF Scorecard checks, with results on the Security tab.
- **CodeQL** code scanning, turned on in the repository settings.
- **Dependabot** (`.github/dependabot.yml`): weekly update pull requests for `package-lock.json` and for the pinned actions, 7 days after each release.

The unit tests (`npm test`) run locally; there is no test workflow. `package.json` overrides `ws` (viem pins an exact version) and `uuid` (`@metamask/utils` 11 asks for uuid 9) to releases with the advisories fixed. The lockfile was last checked with osv-scanner on 2026-12-31 and had no known advisories.

## Known, accepted risks

None at present.
