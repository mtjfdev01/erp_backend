"""Generate Central User Module Integration Guide PDF for sharing with product teams."""
from pathlib import Path

from fpdf import FPDF


OUT = Path(__file__).with_name("Central-User-Module-Integration-Guide.pdf")


class GuidePDF(FPDF):
    def header(self):
        self.set_font("Helvetica", "B", 9)
        self.set_text_color(80, 80, 80)
        self.cell(0, 8, "MTJF Central User Module - Integration Guide", align="L")
        self.ln(10)

    def footer(self):
        self.set_y(-15)
        self.set_font("Helvetica", "I", 8)
        self.set_text_color(120, 120, 120)
        self.cell(0, 10, f"Page {self.page_no()}/{{nb}}", align="C")

    def _write(self, text, h):
        self.set_x(self.l_margin)
        # Helvetica core fonts need latin-1 friendly text
        safe = (
            text.replace("\u2014", "-")
            .replace("\u2013", "-")
            .replace("\u2018", "'")
            .replace("\u2019", "'")
            .replace("\u201c", '"')
            .replace("\u201d", '"')
            .replace("\u2022", "-")
            .replace("\u2192", "->")
        )
        self.multi_cell(0, h, safe)

    def h1(self, text):
        self.set_font("Helvetica", "B", 16)
        self.set_text_color(20, 40, 70)
        self._write(text, 9)
        self.ln(2)

    def h2(self, text):
        self.ln(2)
        self.set_font("Helvetica", "B", 12)
        self.set_text_color(31, 75, 122)
        self._write(text, 7)
        self.ln(1)

    def h3(self, text):
        self.set_font("Helvetica", "B", 10)
        self.set_text_color(40, 40, 40)
        self._write(text, 6)
        self.ln(0.5)

    def body(self, text):
        self.set_font("Helvetica", "", 10)
        self.set_text_color(30, 30, 30)
        self._write(text, 5.5)
        self.ln(1)

    def bullet(self, text):
        self.set_font("Helvetica", "", 10)
        self.set_text_color(30, 30, 30)
        self._write(f"- {text}", 5.5)

    def code(self, text):
        self.set_font("Courier", "", 8.5)
        self.set_text_color(20, 20, 20)
        self.set_fill_color(245, 247, 250)
        self.set_x(self.l_margin)
        self.multi_cell(0, 4.8, text, fill=True)
        self.ln(2)


def build():
    pdf = GuidePDF(format="A4")
    pdf.alias_nb_pages()
    pdf.set_auto_page_break(auto=True, margin=18)
    pdf.add_page()

    pdf.h1("MTJF Central User Module")
    pdf.body("Integration Guide for Product Development Teams")
    pdf.body(
        "Audience: AAS Clinics, Documents/BMS, Chat Talk, HRMS, LMS, LIMS, and other staff apps. "
        "Owner system: Central ERP (ddr_server + DMS). "
        "Rule: do not recreate, renumber, merge, or delete existing local users. Link only."
    )

    pdf.h2("1. Ownership split")
    pdf.h3("Central ERP owns")
    for t in [
        "Staff identity (email, password, profile, active/archived)",
        "Central login session and My Apps portal",
        "Software registry and per-user software assignments",
        "Optional identity links (issuer/subject -> central user id)",
        "Central user update history",
    ]:
        pdf.bullet(t)
    pdf.ln(1)
    pdf.h3("Your product owns")
    for t in [
        "Your own DB and existing local user IDs (unchanged)",
        "Your roles, permissions, privileges, org/branch scope, record ACL",
        "Your app session after SSO succeeds",
        "Your UI and business APIs",
    ]:
        pdf.bullet(t)
    pdf.ln(1)
    pdf.body(
        "Important: a working central login or a visible My Apps card does NOT grant access inside your app. "
        "Your backend must still enforce your existing authorization."
    )

    pdf.h2("2. Current portal apps (reference)")
    pdf.body(
        "dms = Donor Management System -> https://erp.mtjfoundation.pk/\n"
        "documents/bill_management = Documents -> https://frontbms-production.up.railway.app/\n"
        "aas_clinics = AAS Clinics -> https://aasclinics.mtjfoundation.pk/\n"
        "internal_chat = Chat Talk -> https://chattask.up.railway.app/"
    )
    pdf.body(
        "Temporary rollout: central portal may show apps to all signed-in staff. "
        "Product teams must still implement access checks for production gating."
    )

    pdf.h2("3. Staff flow")
    for i, t in enumerate(
        [
            "Staff signs in on Central Login (ERP/DMS).",
            "Staff lands on My Apps.",
            "Staff clicks your app card.",
            "Browser opens your launch URL (optional short-lived handoff token in URL HASH only, never query string).",
            "Your frontend reads handoff, clears hash, calls your backend session endpoint.",
            "Your backend validates token, checks assignment/active status, maps to existing local user, creates YOUR session.",
            "All further requests use your auth + your permissions.",
        ],
        start=1,
    ):
        pdf.bullet(f"{i}. {t}")

    pdf.h2("4. Zero data-loss requirements")
    for t in [
        "Take a recoverable DB backup before cutover.",
        "Do not change existing local user primary keys.",
        "Do not auto-merge duplicate emails.",
        "Use additive schema only (new tables/columns).",
        "Dry-run backfill before apply.",
        "Keep current local login until SSO is verified for pilot users.",
        "Compare before/after user counts, sample permissions, and historical FK references.",
    ]:
        pdf.bullet(t)
    pdf.ln(1)
    pdf.body("Recommended additive table in each product DB:")
    pdf.code(
        "central_user_links(\n"
        "  id,\n"
        "  local_user_id FK -> your users.id (RESTRICT),\n"
        "  central_user_id,\n"
        "  central_email,\n"
        "  issuer, subject, is_verified,\n"
        "  created_at, updated_at\n"
        ")"
    )

    pdf.h2("5. What each product team must implement")
    pdf.h3("A. Frontend")
    for t in [
        "Add staff 'Sign in with MTJF Central' entry (separate from donor/patient/student login).",
        "On load, read #shell_handoff=<token> from hash; clear hash immediately.",
        "POST token to your backend; do not put token in query params or logs.",
        "Use your existing session storage after success.",
        "Show clear failure if not assigned / not linked; link back to central My Apps.",
    ]:
        pdf.bullet(t)
    pdf.ln(1)
    pdf.h3("B. Backend")
    for t in [
        "Validate central JWT (shared secret/JWKS per environment).",
        "Confirm central account is active.",
        "Call GET {CENTRAL_API}/sso/access-check?app_key={YOUR_APP_KEY} with the central JWT.",
        "Map to existing local user via central_user_links (preferred).",
        "Email match only for candidate review; never silent auto-merge of ambiguous rows.",
        "If no verified local user: return Pending setup (do not create duplicates unless explicitly approved).",
        "Issue your normal session with local user id.",
        "Re-check assignment/active status on session establish (and periodically for long sessions).",
    ]:
        pdf.bullet(t)
    pdf.ln(1)
    pdf.h3("C. Environment config to set")
    for t in [
        "CENTRAL_API_BASE_URL",
        "YOUR_APP_KEY (stable registry id)",
        "JWT verification secret or JWKS URL",
        "Approved launch/callback URL registered centrally",
        "Optional OIDC client id when full OIDC is enabled later",
    ]:
        pdf.bullet(t)

    pdf.h2("6. Central APIs")
    pdf.body(
        "POST /auth/login - central staff login\n"
        "GET /my-apps - list assigned ready apps (portal)\n"
        "POST /my-apps/:appKey/launch - launch URL (+ hash handoff for pilot apps)\n"
        "GET /sso/access-check?app_key= - YOUR backend should call this\n"
        "POST /auth/shell-handoff - exchange handoff JWT for API cookie (DMS/Chat pattern)"
    )

    pdf.h2("7. Local account linking checklist")
    for t in [
        "Export active local staff (id, email, role summary).",
        "Dry-run match by normalized email.",
        "Bucket: 1:1 safe link / already linked / ambiguous / missing.",
        "Apply only verified 1:1 links.",
        "Set central assignment link_status=ready only after local link exists.",
        "Pilot 5-10 users end-to-end before broad enablement.",
    ]:
        pdf.bullet(t)

    pdf.h2("8. Security rules")
    for t in [
        "Never put access tokens in query strings.",
        "Prefer hash handoff + immediate clear, or Auth Code + PKCE when OIDC is ready.",
        "Never log passwords or full tokens.",
        "Keep external audience logins separate unless explicitly in scope.",
        "Do not bypass local permission checks because SSO succeeded.",
        "Use HTTPS outside local development.",
    ]:
        pdf.bullet(t)

    pdf.h2("9. Suggested order of work")
    for t in [
        "Add central_user_links table (additive).",
        "Add frontend handoff receiver.",
        "Add backend exchange-handoff -> local session endpoint.",
        "Wire access-check with your app_key.",
        "Build unresolved-match report for admins.",
        "Dry-run backfill, then pilot, then optional SSO-first for staff.",
    ]:
        pdf.bullet(t)

    pdf.h2("10. Acceptance tests")
    for t in [
        "Assigned+ready user opens your app from My Apps without retyping password (same browser profile).",
        "Unassigned user cannot establish staff session.",
        "Inactive/archived central user is rejected.",
        "Existing local user id unchanged after link.",
        "Existing roles/permissions still apply after SSO.",
        "Deactivating only your assignment blocks only your app.",
        "Token never appears in query string or access logs.",
        "Donor/patient/student login flows undisturbed.",
    ]:
        pdf.bullet(t)

    pdf.h2("11. Send back to central team")
    for t in [
        "Final launch URL per environment",
        "Callback URL(s)",
        "Confirmed app_key",
        "Link-only vs controlled provisioning preference",
        "Pilot engineer + target date",
    ]:
        pdf.bullet(t)

    pdf.h2("12. Source of truth")
    pdf.body(
        "Central backend: ddr_server (software_apps, auth, users).\n"
        "Docs: ddr_server/docs/central-software-sso.md\n"
        "Staff portal: /my-apps\n"
        "Admin assignments: /admin/software-assignments"
    )
    pdf.body("Document version 1.0")

    pdf.output(str(OUT))
    print(f"Wrote {OUT}")


if __name__ == "__main__":
    build()
