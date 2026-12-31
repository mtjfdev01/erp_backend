import { BadRequestException } from "@nestjs/common";
import { Department } from "../../users/user.entity";
import { ComplaintPriority } from "../entities/complaint.entity";

export const HELP_REQUEST_QUEUES: Partial<
  Record<Department, Record<string, string[]>>
> = {
  [Department.IT]: {
    Hardware: ["Computer / laptop", "Printer", "Other device"],
    Network: ["Internet down", "Slow internet", "Phone / PABX"],
    "ERP / LIMS": ["Cannot log in", "Error or bug", "Report needed"],
    Email: ["Password reset", "New account", "Not receiving mail"],
    CCTV: ["Camera offline", "Recording needed"],
    Access: ["New user", "Change permission", "Remove user"],
  },
  [Department.ADMIN]: {
    Maintenance: ["AC repair", "Plumbing", "Furniture"],
    Electrical: ["Power failure", "Generator / UPS", "Lights or sockets"],
    Transport: ["Vehicle request", "Vehicle problem"],
    Supplies: ["Stationery", "Other items"],
    Housekeeping: ["Cleaning", "Waste"],
  },
};

const HELP_REQUEST_LOCATIONS = new Set([
  "Head Office, Mian Channu",
  "Multan Office",
  "Lahore Office",
  "Karachi Office",
  "AAS Lab Head Office",
  "AAS Collection Center",
  "Alhasanain College",
  "Alhasanain School",
]);

const IMPACT_LABELS: Record<string, string> = {
  me: "Only me",
  dept: "My department",
  site: "The whole site",
};

const SLA_MINUTES: Record<
  ComplaintPriority,
  { first: number; resolution: number }
> = {
  [ComplaintPriority.CRITICAL]: { first: 30, resolution: 240 },
  [ComplaintPriority.HIGH]: { first: 120, resolution: 480 },
  [ComplaintPriority.MEDIUM]: { first: 240, resolution: 1440 },
  [ComplaintPriority.LOW]: { first: 480, resolution: 2400 },
};

export interface HelpRequestDetails {
  category: string;
  problem: string;
  location: string;
  impact: "me" | "dept" | "site";
}

export function getHelpRequestPriority(
  category: string,
  impact: HelpRequestDetails["impact"],
): ComplaintPriority {
  const impactLevel = { me: 0, dept: 1, site: 2 }[impact] || 0;
  const coreAdjustment = ["Network", "ERP / LIMS", "Electrical"].includes(
    category,
  )
    ? 1
    : 0;
  return [
    ComplaintPriority.LOW,
    ComplaintPriority.MEDIUM,
    ComplaintPriority.HIGH,
    ComplaintPriority.CRITICAL,
  ][Math.min(impactLevel + coreAdjustment, 3)];
}

function formatWorkingDuration(minutes: number): string {
  const days = Math.floor(minutes / 480);
  const hours = Math.floor((minutes % 480) / 60);
  const remainder = minutes % 60;
  if (days) return `${days}d${hours ? ` ${hours}h` : ""}`;
  if (hours) return `${hours}h${remainder ? ` ${remainder}m` : ""}`;
  return `${remainder}m`;
}

export function validateHelpRequestDetails(
  department: Department,
  details: HelpRequestDetails,
): ComplaintPriority {
  const categories = HELP_REQUEST_QUEUES[department];
  if (!categories) {
    throw new BadRequestException("Select the IT or Admin queue");
  }
  const problems = categories[details.category];
  if (!problems || !problems.includes(details.problem)) {
    throw new BadRequestException("Select a valid request category and problem");
  }
  if (!HELP_REQUEST_LOCATIONS.has(details.location)) {
    throw new BadRequestException("Select a valid request location");
  }
  if (!Object.prototype.hasOwnProperty.call(IMPACT_LABELS, details.impact)) {
    throw new BadRequestException("Select a valid request impact");
  }
  return getHelpRequestPriority(details.category, details.impact);
}

export function buildHelpRequestDescription(
  details: HelpRequestDetails,
  description: string,
  priority: ComplaintPriority,
): string {
  const sla = SLA_MINUTES[priority];
  return [
    `Category: ${details.category}`,
    `Problem: ${details.problem}`,
    `Location: ${details.location}`,
    `Impact: ${IMPACT_LABELS[details.impact]}`,
    `First response target: ${formatWorkingDuration(sla.first)}`,
    `Resolution target: ${formatWorkingDuration(sla.resolution)}`,
    "",
    description.trim(),
  ].join("\n");
}
