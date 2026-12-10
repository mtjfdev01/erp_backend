# MTJF Central User Module — Integration Guide for Product Teams

**Audience:** Developers of AAS Clinics, Documents/BMS, Chat Talk, HRMS, LMS, LIMS, and other staff apps  
**Owner system:** Central ERP (`ddr_server` + DMS frontend)  
**Purpose:** Explain what each product must implement so staff sign in once, open assigned apps, and keep local roles/permissions unchanged  
**Data rule:** Do **not** recreate, renumber, merge, or delete existing local users. Link only.

---

## 1. What the central system owns vs what your app owns

### Central ERP owns
- Staff identity (email, password, profile, active/archived)
- Central login session
- Software registry (app list + launch URLs)
- Software assignments (which staff may use which app)
- Optional identity link table (`issuer` + `subject` → central `user_id`)
- User update history (central user record only)

### Your product owns
- Your own database and local `users` (or equivalent) table **with existing IDs preserved**
- Your own roles, permissions, privileges, branch/org scope, record-level ACL
- Your own app session (cookie/JWT/local session) after SSO succeeds
- Your own UI and business APIs

**A working central login or a visible My Apps card does not grant access inside your app.**  
Your backend must still enforce your existing authorization.

---

## 2. Current portal apps (reference)

| Central `app_key` | Display name | Launch URL (current) |
|---|---|---|
| `dms` | Donor Management System | `https://erp.mtjfoundation.pk/` |
| `bill_management` / Documents | Documents | `https://frontbms-production.up.railway.app/` |
| `aas_clinics` | AAS Clinics | `https://aasclinics.mtjfoundation.pk/` |
| `internal_chat` | Chat Talk | `https://chattask.up.railway.app/` |

Temporary rollout note: the central My Apps portal may show these apps to all signed-in staff.  
**Product teams must still implement access checks** so unassigned/inactive users cannot use protected APIs long-term.

---

## 3. High-level staff flow

1. Staff opens Central Login (DMS / ERP) and signs in.
2. Staff lands on **My Apps**.
3. Staff clicks your app card.
4. Browser opens your app URL (optionally with a short-lived handoff token in the **URL hash**, never in query string).
5. Your frontend reads the handoff (if present), calls your backend to establish **your** session.
6. Your backend:
   - Validates the central token
   - Confirms central user is active
   - Confirms assignment for your `app_key` (when gating is enabled)
   - Finds existing local user by verified mapping (preferred) or careful email match (review unresolved cases)
   - Creates your normal session
7. All further requests use **your** auth + **your** permissions.

---

## 4. Mandatory: zero loss of existing users / permissions

Before any cutover in your project:

1. Take a recoverable DB backup.
2. Do **not** change existing local user primary keys.
3. Do **not** auto-merge duplicate emails.
4. Add new tables/columns only (additive).
5. Backfill mappings with dry-run first.
6. Keep current local login available until SSO path is verified for pilot users.
7. Compare before/after: user counts, sample effective permissions, historical FK references.

Recommended additive table in each product DB:

```text
central_user_links
  id
  local_user_id          -- FK to your existing users.id (RESTRICT)
  central_user_id        -- ERP user id
  central_email          -- email at link time (audit)
  issuer                 -- optional OIDC issuer
  subject                -- optional OIDC subject
  is_verified            -- boolean
  created_at / updated_at
  UNIQUE(central_user_id) or UNIQUE(issuer, subject)
```

Ambiguous matches (2+ local users for one email) → report for manual review. Never auto-pick.

---

## 5. What each product team must implement

### A. Frontend

1. **Staff sign-in entry**
   - Prefer “Sign in with MTJF Central” (redirect/handoff), separate from donor/patient/student logins.
2. **Handoff receiver**
   - On load, read `#shell_handoff=<token>` from the hash (if present).
   - Clear the hash from the address bar immediately after reading.
   - Send token to your backend session endpoint.
   - Do **not** put the token into query params or local logs.
3. **Session**
   - Store/use your existing session mechanism after success.
4. **Failure UX**
   - If token invalid / not assigned / local user not linked → clear message + link back to central My Apps.

### B. Backend

1. **Validate central JWT**
   - Verify signature with the shared ERP JWT secret / JWKS (as agreed per environment).
   - Reject expired/invalid tokens.
2. **Confirm central account active**
   - Call central API or trust claims only if your security review allows; preferred: call access-check.
3. **Assignment check** (required for production gating)

```http
GET {CENTRAL_API}/sso/access-check?app_key={YOUR_APP_KEY}
Authorization: Bearer <central_jwt>
Cookie: jwt=<central_jwt>   # if cookie auth is used in your environment
```

Expected success shape (conceptually):

```json
{
  "success": true,
  "allowed": true,
  "data": {
    "user_id": 123,
    "app_key": "aas_clinics",
    "link_status": "ready",
    "local_user_ref": "..."
  }
}
```

If `allowed=false` → deny login to your app.

4. **Map to local user**
   - First: `central_user_links` by `central_user_id` / subject.
   - Else: email candidate lookup for admin linking tools (not silent auto-merge).
   - If no verified local user → return **Pending setup** (do not create duplicates unless product explicitly approves a controlled provision flow).
5. **Create your session**
   - Issue your cookie/JWT with **local user id**.
6. **Revocation**
   - On each new session establish (and periodically for long-lived sessions), re-check access-check / central active flag.
   - Removing assignment for your app must block new sessions for your app only.
   - Disabling central user must block all apps.

### C. Configuration per environment

Provide/store:
- `CENTRAL_API_BASE_URL`
- `YOUR_APP_KEY` (stable id from central registry)
- `JWT` verification secret or JWKS URL
- Approved callback / launch URL registered in central `software_apps`
- Optional OIDC client id when full OIDC is enabled later

---

## 6. Central APIs you will use

Base: ERP backend (`ddr_server`)

| Method | Path | Who | Purpose |
|---|---|---|---|
| `POST` | `/auth/login` | Central portal | Staff login (central) |
| `GET` | `/my-apps` | Central portal | List assigned ready apps |
| `POST` | `/my-apps/:appKey/launch` | Central portal | Build launch URL (+ hash handoff for pilot apps) |
| `GET` | `/sso/access-check?app_key=` | **Your backend** | Confirm assignment + active user |
| `POST` | `/auth/shell-handoff` | Compatible apps | Exchange handoff JWT for API cookie session (DMS/Chat pattern) |

Admin (central only):
- Software Assignments UI: `/admin/software-assignments`
- APIs under `/software-apps/...`

---

## 7. Linking existing local accounts (migration checklist)

1. Export active local staff users (`id`, email, role summary).
2. Request central user export / or use central identity candidate API (admin).
3. Dry-run match by normalized email.
4. Produce report buckets:
   - Exact 1:1 match → safe to link
   - Already linked → skip
   - Ambiguous → manual review
   - Missing on one side → manual provision/review
5. Apply links only for verified 1:1 rows.
6. Set central assignment `link_status=ready` only after local link exists.
7. Pilot 5–10 users end-to-end before broad enablement.

---

## 8. Security rules (non-negotiable)

1. Never put access tokens in query strings.
2. Prefer hash handoff + immediate hash clear, or Authorization Code + PKCE when OIDC is available.
3. Never log raw passwords or full tokens.
4. Keep external audience logins (donors/patients/students) separate unless explicitly in scope.
5. Do not bypass your local permission checks because central SSO succeeded.
6. Use HTTPS in all non-local environments.

---

## 9. Suggested implementation order (per product)

1. Add `central_user_links` table (additive).
2. Add handoff receiver on frontend.
3. Add backend “exchange handoff → local session” endpoint.
4. Wire `access-check` with your `app_key`.
5. Build admin/report for unresolved email matches.
6. Dry-run backfill links.
7. Pilot users.
8. Keep local login until pilot sign-off.
9. Then enforce SSO-first for staff (optional product decision).

---

## 10. Acceptance tests for your app

- [ ] Assigned + ready user can open your app from My Apps without retyping password (same browser profile).
- [ ] Unassigned user cannot establish a local staff session.
- [ ] Inactive/archived central user is rejected.
- [ ] Existing local user id unchanged after link.
- [ ] Existing roles/permissions still apply after SSO.
- [ ] Deactivating only your app assignment blocks your app, not other apps.
- [ ] Token never appears in query string or server access logs.
- [ ] Donor/patient/student login flows undisturbed.

---

## 11. What to send back to the central team

For each environment (dev/staging/prod), send:
1. Final launch URL
2. Callback URL(s)
3. Chosen `app_key` confirmation
4. Whether you need automatic local user provisioning or link-only
5. Contact engineer for pilot
6. Target pilot date

---

## 12. Contact / source of truth

- Central backend: `ddr_server` (`software_apps`, `auth`, `users`)
- Central docs in repo:
  - `ddr_server/docs/central-software-sso.md`
  - `ddr_server/docs/central-software-sso-alter.sql`
- Central UI:
  - Staff portal: `/my-apps`
  - Admin assignments: `/admin/software-assignments`

---

*Document version: 1.0 — Central User Module integration for external MTJF product teams.*
