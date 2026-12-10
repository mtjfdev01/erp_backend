import { SoftwareAppStatus } from "./entities/software-app.entity";
import { SOFTWARE_APP_KEYS } from "./software-apps.constants";

export type SoftwareAppSeed = {
  app_key: string;
  display_name: string;
  icon_key: string;
  sort_order: number;
  env_url_keys: string[];
  default_url?: string | null;
  notes?: string;
};

/**
 * Initial registry. LMS and LIMS are separate products.
 * Missing URL → status unavailable (not launchable) until configured.
 */
export const SOFTWARE_APP_SEEDS: SoftwareAppSeed[] = [
  {
    app_key: SOFTWARE_APP_KEYS.AAS_CLINICS,
    display_name: "AAS Clinics",
    icon_key: "aas_clinics",
    sort_order: 10,
    env_url_keys: ["SOFTWARE_URL_AAS_CLINICS", "VITE_AAS_CLINICS_URL"],
    default_url: "https://aasclinics.mtjfoundation.pk",
    notes: "AAS Clinics production portal.",
  },
  {
    app_key: SOFTWARE_APP_KEYS.BILL_MANAGEMENT,
    display_name: "Documents",
    icon_key: "bill_management",
    sort_order: 20,
    env_url_keys: ["SOFTWARE_URL_BILL_MANAGEMENT", "SOFTWARE_URL_DOCUMENTS"],
    default_url: "https://frontbms-production.up.railway.app",
    notes: "Documents / Bill Management frontend.",
  },
  {
    app_key: SOFTWARE_APP_KEYS.INTERNAL_CHAT,
    display_name: "Chat Talk",
    icon_key: "internal_chat",
    sort_order: 30,
    env_url_keys: [
      "SOFTWARE_URL_INTERNAL_CHAT",
      "CHATTASK_URL",
      "VITE_CHATTASK_URL",
    ],
    default_url: "https://chattask.up.railway.app",
    notes: "Chat Talk (ChatTask) — shell handoff SSO.",
  },
  {
    app_key: SOFTWARE_APP_KEYS.DMS,
    display_name: "Donor Management System",
    icon_key: "dms",
    sort_order: 40,
    env_url_keys: ["SOFTWARE_URL_DMS", "DMS_FRONTEND_URL", "FRONTEND_URL"],
    default_url: "https://erp.mtjfoundation.pk",
    notes: "Donor Management System (DMS / ERP frontend).",
  },
  {
    app_key: SOFTWARE_APP_KEYS.HRMS,
    display_name: "HRMS",
    icon_key: "hrms",
    sort_order: 50,
    env_url_keys: ["SOFTWARE_URL_HRMS"],
    notes:
      "Sibling mtjf_hrms exists outside this repo — supply SOFTWARE_URL_HRMS for launch.",
  },
  {
    app_key: SOFTWARE_APP_KEYS.LMS,
    display_name: "LMS",
    icon_key: "lms",
    sort_order: 60,
    env_url_keys: ["SOFTWARE_URL_LMS"],
    notes:
      "Separate from LIMS. No LMS repo in workspace — supply SOFTWARE_URL_LMS.",
  },
  {
    app_key: SOFTWARE_APP_KEYS.AAS_LAB_LIMS,
    display_name: "AAS Lab LIMS",
    icon_key: "aas_lab_lims",
    sort_order: 70,
    env_url_keys: ["SOFTWARE_URL_AAS_LAB_LIMS", "SOFTWARE_URL_LIMS"],
    notes:
      "Separate from LMS. AAS Lab accounts sibling may apply — supply SOFTWARE_URL_AAS_LAB_LIMS.",
  },
];

export function resolveSeedLaunchUrl(seed: SoftwareAppSeed): string | null {
  for (const key of seed.env_url_keys) {
    const raw = process.env[key];
    if (raw && String(raw).trim()) {
      return String(raw).trim().replace(/\/$/, "");
    }
  }
  if (seed.default_url) {
    return String(seed.default_url).replace(/\/$/, "");
  }
  return null;
}

export function seedStatusForUrl(url: string | null): SoftwareAppStatus {
  return url ? SoftwareAppStatus.ACTIVE : SoftwareAppStatus.UNAVAILABLE;
}
