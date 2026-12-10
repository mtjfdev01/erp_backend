# Central User Management, Software Assignments & SSO

## Data safety

- **No changes to `users` table columns or user IDs.**
- New tables only: `software_apps`, `user_software_assignments`, `software_assignment_audits`, `central_identity_links`.
- Assignments use soft deactivate (`is_active=false`); rows are not deleted on revoke.
- Backfill is idempotent and **refuses** remote apps (only `dms` + `internal_chat`).
- Ambiguous identity email matches are reported only — never auto-merged.

## Registry apps

| app_key | Display name | Notes |
|---------|--------------|--------|
| aas_clinics | AAS Clinics | Needs `SOFTWARE_URL_AAS_CLINICS` |
| bill_management | Bill Management System | Needs `SOFTWARE_URL_BILL_MANAGEMENT` |
| internal_chat | Internal Chat App | ChatTask — `SOFTWARE_URL_INTERNAL_CHAT` / `CHATTASK_URL` |
| dms | DMS | This ERP FE — `SOFTWARE_URL_DMS` / `FRONTEND_URL` |
| hrms | HRMS | Needs `SOFTWARE_URL_HRMS` (sibling repo) |
| lms | LMS | Separate from LIMS — needs `SOFTWARE_URL_LMS` |
| aas_lab_lims | AAS Lab LIMS | Separate from LMS — needs `SOFTWARE_URL_AAS_LAB_LIMS` |

Apps without a launch URL stay `unavailable` and cannot be launched.

## Pilot SSO (this workspace)

1. Staff login via existing `/auth/login` (central session).
2. Redirect to **My Apps** (`/my-apps`).
3. Launch uses `/my-apps/:appKey/launch` → URL + `#shell_handoff=` JWT (never query string).
4. Product backends call `GET /sso/access-check?app_key=...` with the central JWT to enforce assignment.
5. Optional `POST /auth/shell-handoff` with `app_key` enforces assignment; omit `app_key` for legacy ChatTask↔DMS during rollout.

Full OIDC Authorization Code + PKCE per external product is **not** fully implemented here (no IdP package in repo). Register each app’s `oidc_client_id` / callback on `software_apps` when an IdP is fronted; keep local roles/permissions in each product DB.

## Rollout (zero lockout)

1. Deploy backend (sync creates new tables) / run additive SQL if sync is off.
2. **Dry run:** `POST /software-apps/backfill` `{ "dry_run": true }`
3. Confirm counts; then `{ "dry_run": false }` for `dms` + `internal_chat`.
4. Assign other apps per user in **Software Assignments**; leave link status `pending_setup` until local account is linked.
5. Keep password login available until each pilot app’s SSO path is verified.
6. Disable central `isActive` to revoke across apps (token validation already rejects inactive users). Deactivate one assignment to revoke one app only (takes effect on next launch / access-check).

## Config still required

- URLs for clinics, bill, HRMS, LMS, LIMS
- OIDC client IDs + callbacks per environment when IdP is ready
- Integration work in sibling repos (HRMS, AAS Lab, etc.) for callback + access-check
