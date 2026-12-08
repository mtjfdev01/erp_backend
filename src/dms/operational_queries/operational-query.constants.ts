/**
 * Small workflow registry for Operational Queries.
 * Same source drives Nest approval checks and the read-only Workflows page.
 * (Not related to DMS fundraising Events.)
 */

/**
 * Three query families:
 * - actional: needs a decision (approve / reject / request info) — current flows
 * - informative: FYI only (e.g. "Ali collected 20,000 from box X")
 * - warning: alerts (e.g. box not collected for N months) — reserved, skipped for now
 */
export enum OperationalQueryKind {
  ACTIONAL = "actional",
  INFORMATIVE = "informative",
  WARNING = "warning",
}

/** Legacy DB values still accepted when reading older rows. */
export function isActionalKind(kind?: string | null): boolean {
  const k = String(kind || "").trim().toLowerCase();
  return !k || k === OperationalQueryKind.ACTIONAL || k === "approval";
}

export function isInformativeKind(kind?: string | null): boolean {
  const k = String(kind || "").trim().toLowerCase();
  return k === OperationalQueryKind.INFORMATIVE || k === "notice";
}

export enum OperationalQueryStatus {
  PENDING = "pending",
  AWAITING_RESPONSE = "awaiting_response",
  APPROVED = "approved",
  REJECTED = "rejected",
  CANCELLED = "cancelled",
  CLOSED = "closed",
}

export enum OperationalQueryActivityType {
  REQUESTED = "op.requested",
  APPROVED = "op.approved",
  REJECTED = "op.rejected",
  CROSS_QUESTIONED = "op.cross_questioned",
  CLARIFICATION_REPLIED = "op.clarification_replied",
  CANCELLED = "op.cancelled",
  APPLIED = "op.applied",
  APPLY_FAILED = "op.apply_failed",
  NOTICE_CREATED = "op.notice_created",
}

export type NotifyMode =
  | "selected_approver"
  | "direct_manager"
  | "hierarchy_up"
  | "ceo"
  /** Users with fund_raising.donation_box_donations.reconciler */
  | "box_collection_reconcilers"
  | "offline_donation_reconcilers"
  | "online_donation_reconcilers"
  | "in_kind_donation_reconcilers"
  | "recurring_donation_reconcilers";

/** Notify modes that mean "reconciler / regional seller" for workbench deep-links. */
export const RECONCILER_NOTIFY_MODES: NotifyMode[] = [
  "box_collection_reconcilers",
  "offline_donation_reconcilers",
  "online_donation_reconcilers",
  "in_kind_donation_reconcilers",
  "recurring_donation_reconcilers",
];

export const MANAGER_NOTIFY_MODES: NotifyMode[] = [
  "direct_manager",
  "hierarchy_up",
  "selected_approver",
  "ceo",
];

export interface OperationalWorkflow {
  /** Stable key, e.g. donation_box.change_status */
  key: string;
  /** actional | informative | warning */
  kind: OperationalQueryKind;
  module: string;
  operation: string;
  subjectType: string;
  action: string;
  /** Who may approve */
  approver: string;
  /** What each decision does (shown on Workflows page) */
  actions: string;
  /** Who gets notified when (shown on Workflows page) */
  notifications: string;
  /** Runtime: requester may pick themself as approver */
  allowSelfApproval: boolean;
  /** Runtime: how the primary approver is chosen */
  decider: "selected_approver" | "direct_manager";
  /** Runtime: extra CC notify modes (approver always notified for actional) */
  notify: NotifyMode[];
  hierarchyDepth?: number;
  /**
   * Informative only: deep-link for reconcilers (workbench).
   * Tokens: {subject_id}, {query_id}
   */
  notificationLinkTemplate?: string;
  /**
   * Informative only: deep-link for managers (record view).
   * Tokens: {subject_id}, {query_id}
   */
  managerNotificationLinkTemplate?: string;
}

const MANAGER_APPROVAL = {
  approver:
    "Goes to the requester's manager(s) automatically. The requester cannot approve their own request.",
  actions:
    "Approve applies the change. Reject records a reason. Request information opens a reply in the same query.",
  notifications:
    "Notify the requester's manager(s) on submission or reply. Notify the requester when asked for information or when the request is resolved.",
  allowSelfApproval: false as const,
  decider: "direct_manager" as const,
  notify: ["direct_manager"] as NotifyMode[],
};

const DONATION_LOGGED_BASE = {
  kind: OperationalQueryKind.INFORMATIVE,
  /** Fully system-driven — no modal, reason, or approver picker. */
  approver:
    "Fully automated — no user input. No Operational Query approve/reject. Reconcilers act in Reconciliation Workbench.",
  actions:
    "Created automatically when the donation/collection/subscription is saved. No reason or other fields from the user. Managers get FYI with a record link; reconcilers open Workbench to approve or reject.",
  allowSelfApproval: true as const,
  decider: "direct_manager" as const,
};

/** Add new approval operations here and deploy. */
export const OPERATIONAL_WORKFLOWS: OperationalWorkflow[] = [
  {
    key: "general.manual_notice",
    kind: OperationalQueryKind.INFORMATIVE,
    module: "General",
    operation: "Manual informative notice",
    subjectType: "general",
    action: "manual_notice",
    ...DONATION_LOGGED_BASE,
    notifications:
      "Staff-created FYI notice — notifies the requester's manager(s). No approve/reject on this query.",
    notify: ["direct_manager", "hierarchy_up"],
    notificationLinkTemplate: "/dms/operational-queries/view/{query_id}",
    managerNotificationLinkTemplate:
      "/dms/operational-queries/view/{query_id}",
  },
  {
    key: "general.manual_request",
    kind: OperationalQueryKind.ACTIONAL,
    module: "General",
    operation: "Manual approval request",
    subjectType: "general",
    action: "manual_request",
    ...MANAGER_APPROVAL,
    actions:
      "Approve records the decision (no automatic subject change). Reject records a reason. Request information opens a reply in the same query.",
  },
  {
    key: "donation_box.change_status",
    kind: OperationalQueryKind.ACTIONAL,
    module: "Donation Boxes",
    operation: "Change box status",
    subjectType: "donation_box",
    action: "change_status",
    ...MANAGER_APPROVAL,
  },
  {
    key: "donation_box.relocate",
    kind: OperationalQueryKind.ACTIONAL,
    module: "Donation Boxes",
    operation: "Relocate / assign to a new POC",
    subjectType: "donation_box",
    action: "relocate",
    ...MANAGER_APPROVAL,
    actions:
      "Approve applies the relocation and new POC assignment. Reject leaves the box unchanged. Request information opens a reply in the same query.",
  },
  {
    key: "donation_box.reallocate_existing_poc",
    kind: OperationalQueryKind.ACTIONAL,
    module: "Donation Boxes",
    operation: "Reallocate a donation box to an existing POC",
    subjectType: "donation_box",
    action: "reallocate_existing_poc",
    ...MANAGER_APPROVAL,
    actions:
      "Approve reallocates the donation box to the selected existing POC. Reject leaves the box unchanged. Request information opens a reply in the same query.",
  },
  {
    key: "donation_box.created",
    kind: OperationalQueryKind.INFORMATIVE,
    module: "Donation Boxes",
    operation: "Donation box created (automated notify)",
    subjectType: "donation_box",
    action: "created",
    ...DONATION_LOGGED_BASE,
    notifications:
      "Automated on donation-box create — notifies the creator's manager(s) and donation-box collection reconcilers. No user reason/input.",
    notify: ["direct_manager", "box_collection_reconcilers"],
    // No workbench item for box create — both audiences open the box record / OQ.
    notificationLinkTemplate: "/dms/donation_box/view/{subject_id}",
    managerNotificationLinkTemplate:
      "/dms/operational-queries/view/{query_id}",
  },
  {
    key: "donation_box.updated",
    kind: OperationalQueryKind.INFORMATIVE,
    module: "Donation Boxes",
    operation: "Donation box updated (automated notify)",
    subjectType: "donation_box",
    action: "updated",
    ...DONATION_LOGGED_BASE,
    notifications:
      "Automated on donation-box update — notifies the updater's manager(s) and donation-box collection reconcilers. No user reason/input.",
    notify: ["direct_manager", "box_collection_reconcilers"],
    notificationLinkTemplate: "/dms/donation_box/view/{subject_id}",
    managerNotificationLinkTemplate:
      "/dms/operational-queries/view/{query_id}",
  },
  {
    key: "donation_box_donation.collection_logged",
    kind: OperationalQueryKind.INFORMATIVE,
    module: "Donation Box Collections",
    operation: "Collection logged (automated notify)",
    subjectType: "donation_box_donation",
    action: "collection_logged",
    ...DONATION_LOGGED_BASE,
    notifications:
      "Automated on collection save — notifies the collector's manager(s) and donation-box collection reconcilers. No user reason/input.",
    notify: ["direct_manager", "box_collection_reconcilers"],
    notificationLinkTemplate:
      "/dms/reconciliation-workbench?tab=donation_box&search={subject_id}",
    managerNotificationLinkTemplate:
      "/dms/operational-queries/view/{query_id}",
  },
  {
    key: "donation.logged_offline",
    ...DONATION_LOGGED_BASE,
    module: "Offline Donations",
    subjectType: "donation",
    action: "logged_offline",
    operation: "Offline donation logged (automated)",
    notifications:
      "Automated on donation save — notifies managers + offline reconcilers. No user reason/input.",
    notify: ["direct_manager", "offline_donation_reconcilers"],
    notificationLinkTemplate:
      "/dms/reconciliation-workbench?tab=offline&search={subject_id}",
    managerNotificationLinkTemplate:
      "/dms/operational-queries/view/{query_id}",
  },
  {
    key: "donation.logged_online",
    ...DONATION_LOGGED_BASE,
    module: "Online Donations",
    subjectType: "donation",
    action: "logged_online",
    operation: "Online donation logged (automated)",
    notifications:
      "Automated on donation save — notifies managers + online reconcilers. No user reason/input.",
    notify: ["direct_manager", "online_donation_reconcilers"],
    notificationLinkTemplate:
      "/dms/reconciliation-workbench?tab=online&search={subject_id}",
    managerNotificationLinkTemplate:
      "/donations/online_donations/view/{subject_id}",
  },
  {
    key: "donation.logged_in_kind",
    ...DONATION_LOGGED_BASE,
    module: "In-Kind Donations",
    subjectType: "donation",
    action: "logged_in_kind",
    operation: "In-kind donation logged (automated)",
    notifications:
      "Automated on donation save — notifies managers + in-kind reconcilers. No user reason/input.",
    notify: ["direct_manager", "in_kind_donation_reconcilers"],
    notificationLinkTemplate:
      "/dms/reconciliation-workbench?tab=in_kind&search={subject_id}",
    managerNotificationLinkTemplate:
      "/dms/in-kind-donations/view/{subject_id}",
  },
  {
    key: "donation.logged_csr",
    ...DONATION_LOGGED_BASE,
    module: "CSR Donations",
    subjectType: "donation",
    action: "logged_csr",
    operation: "CSR donation logged (automated)",
    notifications:
      "Automated on donation save — notifies managers + offline reconcilers. No user reason/input.",
    notify: ["direct_manager", "offline_donation_reconcilers"],
    notificationLinkTemplate:
      "/dms/reconciliation-workbench?tab=offline&search={subject_id}",
    managerNotificationLinkTemplate:
      "/donations/offline_donations/view/{subject_id}",
  },
  {
    key: "donor.registered",
    ...DONATION_LOGGED_BASE,
    module: "Donors",
    subjectType: "donor",
    action: "registered",
    operation: "Donor registered (automated)",
    notifications:
      "Automated on donor registration — notifies the registrar's manager(s). No user reason/input.",
    notify: ["direct_manager"],
    notificationLinkTemplate: "/dms/donors/view/{subject_id}",
    managerNotificationLinkTemplate: "/dms/donors/view/{subject_id}",
  },
  {
    key: "recurring_donation.subscription_logged",
    ...DONATION_LOGGED_BASE,
    module: "Recurring Donations",
    subjectType: "recurring_donation",
    action: "subscription_logged",
    operation: "Recurring subscription logged (automated)",
    notifications:
      "Automated on subscription save — notifies managers + recurring reconcilers. No user reason/input.",
    notify: ["direct_manager", "recurring_donation_reconcilers"],
    notificationLinkTemplate:
      "/dms/reconciliation-workbench?tab=recurring&recurring_sub_tab=subscriptions&search={subject_id}",
    managerNotificationLinkTemplate:
      "/dms/recurring-donations/view/{subject_id}",
  },
  {
    key: "recurring_donation.installment_logged",
    ...DONATION_LOGGED_BASE,
    module: "Recurring Donations",
    subjectType: "recurring_donation",
    action: "installment_logged",
    operation: "Recurring installment(s) logged (automated)",
    notifications:
      "Automated when installments are added — notifies managers + recurring reconcilers. No user reason/input.",
    notify: ["direct_manager", "recurring_donation_reconcilers"],
    notificationLinkTemplate:
      "/dms/reconciliation-workbench?tab=recurring&recurring_sub_tab=installments&search={subject_id}",
    managerNotificationLinkTemplate:
      "/dms/recurring-donations/view/{subject_id}",
  },
];

export type OperationalQueryRoutingProfile = {
  decider: "selected_approver" | "direct_manager";
  notify: NotifyMode[];
  hierarchy_depth?: number;
  allowSelfApproval: boolean;
};

export function routingKey(subjectType: string, action: string): string {
  return `${String(subjectType || "").trim()}.${String(action || "").trim()}`;
}

export function getWorkflow(
  subjectType: string,
  action: string,
): OperationalWorkflow | null {
  const key = routingKey(subjectType, action);
  const direct = OPERATIONAL_WORKFLOWS.find((w) => w.key === key);
  if (direct) return direct;
  // Legacy alias
  if (key === "donation_box.reevaluate_existing_poc") {
    return (
      OPERATIONAL_WORKFLOWS.find(
        (w) => w.key === "donation_box.reallocate_existing_poc",
      ) || null
    );
  }
  return null;
}

export function getRoutingProfile(
  subjectType: string,
  action: string,
): OperationalQueryRoutingProfile | null {
  const wf = getWorkflow(subjectType, action);
  if (!wf) return null;
  return {
    decider: wf.decider,
    notify: wf.notify,
    hierarchy_depth: wf.hierarchyDepth,
    allowSelfApproval: wf.allowSelfApproval,
  };
}

/** Payload for GET /operational-queries/workflows */
export function listWorkflowsForUi() {
  return OPERATIONAL_WORKFLOWS.map((w) => ({
    key: w.key,
    kind: w.kind,
    module: w.module,
    operation: w.operation,
    approver: w.approver,
    actions: w.actions,
    notifications: w.notifications,
    allow_self_approval: w.allowSelfApproval,
  }));
}

/** Query-type legend for UI (warning listed but not implemented yet). */
export function listQueryKindLegend() {
  return [
    {
      kind: OperationalQueryKind.ACTIONAL,
      label: "Actional",
      description:
        "Requires a decision (approve, reject, or request information).",
      enabled: true,
    },
    {
      kind: OperationalQueryKind.INFORMATIVE,
      label: "Informative",
      description:
        "Fully automated FYI (e.g. donation/collection logged). No user reason or form — managers are notified; reconcilers approve in Workbench.",
      enabled: true,
    },
    {
      kind: OperationalQueryKind.WARNING,
      label: "Warning / alert",
      description:
        "Alerts such as a collection unit not collected for N months. Not enabled yet.",
      enabled: false,
    },
  ];
}

