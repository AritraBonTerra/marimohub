# Allowed breaking changes — packages/api/openapi.yaml

One line per accepted finding: the endpoint plus the finding's description,
backticks included (format details in `../README.md`). Remove entries after
the PR merges — a stale entry masks future accidental breaks.

The session-only App links UI sends the reviewed grant and publication IDs and
the approved revisions. Reject older requests so they cannot overwrite a newer
decision or grant unreviewed credentials. The CLI exposes neither operation.

- POST /api/v1/projects/{pid}/notebooks/{nid}/deep-links/publication added the new required request property `approved_integrations`
- POST /api/v1/projects/{pid}/notebooks/{nid}/deep-links/publication added the new required request property `expected_publication_id`
- PATCH /api/v1/projects/{pid}/notebooks/{nid}/deep-links/{slug} added the new required request property `expected_grant_id`
