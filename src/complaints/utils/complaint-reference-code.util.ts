import { BadRequestException, InternalServerErrorException } from "@nestjs/common";
import type { Repository } from "typeorm";
import { Department } from "../../users/user.entity";
import type { Complaint } from "../entities/complaint.entity";

export type ComplaintReferenceCodeType = "CMP" | "ISS";

export const DEPARTMENT_REFERENCE_CODE_LOOKUP: Record<Department, string> = {
  [Department.STORE]: "STO",
  [Department.PROCUREMENTS]: "PROC",
  [Department.PROGRAM]: "PROG",
  [Department.ACCOUNTS_AND_FINANCE]: "FIN",
  [Department.ADMIN]: "ADM",
  [Department.FUND_RAISING]: "FUND",
  [Department.IT]: "IT",
  [Department.HR]: "HR",
  [Department.MARKETING]: "MKT",
  [Department.AUDIO_VIDEO]: "AV",
  [Department.MEAL]: "MEAL",
  [Department.HEALTH]: "HLTH",
  [Department.EXECUTIVE_OFFICE]: "EXO",
  [Department.CEO]: "CEO",
  [Department.INTERNAL_AUDIT]: "AUD",
  [Department.CRD]: "CRD",
  [Department.AAS_LAB]: "AASL",
  [Department.RECEPTION]: "REC",
  [Department.PATHOLOGY]: "PATH",
  [Department.RADIOLOGY]: "RAD",
  [Department.SMD]: "SMD",
  [Department.CALL_CENTER]: "CALL",
  [Department.OPERATIONS]: "OPS",
  [Department.CEO_OFFICE]: "CEOF",
};

export async function generateComplaintReferenceCode(
  repository: Pick<Repository<Complaint>, "query">,
  type: ComplaintReferenceCodeType,
  department: Department,
  createdAt: Date,
): Promise<string> {
  const departmentCode = DEPARTMENT_REFERENCE_CODE_LOOKUP[department];
  if (!departmentCode) {
    throw new BadRequestException(
      `No reference-code abbreviation is configured for department "${department}"`,
    );
  }
  if (!(createdAt instanceof Date) || Number.isNaN(createdAt.getTime())) {
    throw new BadRequestException("A valid creation timestamp is required");
  }

  const yearMonth = `${String(createdAt.getUTCFullYear()).slice(-2)}${String(
    createdAt.getUTCMonth() + 1,
  ).padStart(2, "0")}`;
  const rows = await repository.query(
    `INSERT INTO "complaint_reference_counters"
       ("type", "department_code", "year_month", "last_sequence")
     VALUES ($1, $2, $3, 1)
     ON CONFLICT ("type", "department_code", "year_month")
     DO UPDATE SET "last_sequence" = "complaint_reference_counters"."last_sequence" + 1
     RETURNING "last_sequence"::text AS "sequence"`,
    [type, departmentCode, yearMonth],
  );
  const sequence = rows?.[0]?.sequence;
  if (typeof sequence !== "string" || !/^\d+$/.test(sequence)) {
    throw new InternalServerErrorException(
      "Unable to allocate a complaint or issue reference number",
    );
  }

  return `${type}-${departmentCode}-${yearMonth}-${sequence.padStart(4, "0")}`;
}
