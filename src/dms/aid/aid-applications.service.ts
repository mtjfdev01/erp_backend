import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { PermissionsService } from "../../permissions/permissions.service";
import { DataScopeService } from "../../permissions/data-scope/data-scope.service";
import type { ResolvedDataScope } from "../../permissions/data-scope/data-scope.types";
import { Department, User } from "../../users/user.entity";
import {
  excludeHealthAidApplications,
  isHealthAidApplication,
  isProgramDepartmentUser,
  canSkipHealthVerificationAssignment,
  HEALTH_ASSIGNMENT_SKIPPED_FLAG,
  isHealthAssignmentSkipped,
  isHealthDepartmentUser,
} from "./aid-program-scope";
import { AidDisbursementsService } from "./aid-disbursements.service";
import { UsersService } from "../../users/users.service";
import { S3StorageService } from "../../utils/storage/s3-storage.service";
import {
  AidApplicationStatus,
  AidAttachmentContext,
  AidCaseSource,
  AidCeoApprovalStatus,
  AidDeliveryStatus,
  AidRequestType,
  AidWriterRelation,
} from "./aid.enums";
import {
  AID_COOLDOWN_DAYS,
  AID_SUCCESS_STATUSES,
} from "./aid-leakage.constants";
import {
  assertInvestigationComplete,
  buildInvestigationItems,
  normalizeInvestigationEntry,
} from "./aid-verification-checklist";
import {
  computeVulnerabilityScore,
  extractAmountFromNote,
  vulnerabilityDeltas,
  type VulnerabilityInputs,
} from "./aid-vulnerability-score";
import { AidPeopleService } from "./aid-people.service";
import {
  ApproveDraftAidApplicationDto,
  CeoDecideAidApplicationDto,
  CompleteVerificationAidApplicationDto,
  CreateAidApplicationDto,
  DeliverAidApplicationDto,
  InvestigationRecommendationDto,
  ManagerForwardAidApplicationDto,
  MealForwardAidApplicationDto,
  RejectAidApplicationDto,
  UpdateAidApplicationDto,
  UpdateMealReviewDto,
  UpdatePreviewApprovalDto,
  ConsiderSkipVerificationDto,
  VerificationNotRequiredAidApplicationDto,
  VerifyAidApplicationDto,
} from "./dto/aid.dto";
import { AidApplication } from "./entities/aid-application.entity";
import { AidAttachment } from "./entities/aid-attachment.entity";
import { AidHouseholdMember } from "./entities/aid-household-member.entity";
import { AidKinshipEdge } from "./entities/aid-kinship-edge.entity";
import { AidPerson } from "./entities/aid-person.entity";
import {
  LOOKUP_PROFILES,
  listEntityLookup,
  type EntityLookupParams,
  type LookupOption,
} from "../../utils/lookup";
import { AidAuditService } from "./audit/aid-audit.service";
import {
  AID_AUDIT_ACTIONS,
  AID_AUDIT_SOURCE,
} from "./audit/aid-audit.constants";
import {
  aidAuditUserId,
  buildAidFieldChanges,
  buildAidStatusChange,
  buildChecklistStatusChanges,
  buildJsonObjectChanges,
  serializeAidAuditValue,
} from "./audit/aid-audit.util";
import type { AidAuditChange } from "./audit/aid-audit.types";
import {
  aidAppNoSeedLast,
  aidAppNoYearSuffix,
  formatAidProgramApplicationNo,
  isProgramApplicationNo,
  resolveAidProgramAppNoCode,
} from "./aid-application-number";

function isMarriageGiftApp(
  type?: string | null,
  program?: string | null,
): boolean {
  const t = String(type || "").toLowerCase();
  const p = String(program || "").toLowerCase();
  return (
    t === AidRequestType.MARRIAGE_GIFT ||
    p === "community_services_marriage_gift" ||
    p.startsWith("marriage_gift")
  );
}

function isFinancialAssistanceApp(
  type?: string | null,
  program?: string | null,
): boolean {
  const t = String(type || "").toLowerCase();
  const p = String(program || "").toLowerCase();
  return (
    t === AidRequestType.FINANCIAL_ASSISTANCE ||
    p === "community_services_financial_assistance" ||
    p.includes("financial_assistance")
  );
}

@Injectable()
export class AidApplicationsService {
  constructor(
    @InjectRepository(AidApplication)
    private readonly appRepo: Repository<AidApplication>,
    @InjectRepository(AidAttachment)
    private readonly attachmentRepo: Repository<AidAttachment>,
    @InjectRepository(AidPerson)
    private readonly personRepo: Repository<AidPerson>,
    @InjectRepository(AidHouseholdMember)
    private readonly memberRepo: Repository<AidHouseholdMember>,
    private readonly peopleService: AidPeopleService,
    private readonly usersService: UsersService,
    private readonly permissionsService: PermissionsService,
    private readonly dataScopeService: DataScopeService,
    private readonly s3: S3StorageService,
    private readonly aidAudit: AidAuditService,
    private readonly disbursementsService: AidDisbursementsService,
  ) {}

  /**
   * Verification Process Access Scope — filters by investigator assignee
   * (`assigned_to_user_id`), not created_by.
   * self → only cases assigned to me; team/department → assigned to allowed users;
   * org / view_all / super_admin → no assignee filter.
   */
  private async resolveVerificationDataScope(
    user?: User | null,
  ): Promise<ResolvedDataScope | null> {
    if (!user?.id || Number(user.id) === -1) return null;
    return this.dataScopeService.resolveScope(
      user.id,
      user.role,
      user.department,
      "program",
      "aid_verification",
    );
  }

  private applyVerificationAssigneeScope(
    qb: ReturnType<Repository<AidApplication>["createQueryBuilder"]>,
    scope: ResolvedDataScope | null,
    paramKey = "aidVerifyScopeUserIds",
    includeUnassignedHealthDoctorReview = false,
  ): void {
    if (!scope) return;
    if (scope.bypass || scope.type === "org" || scope.allowedUserIds == null) {
      return;
    }
    if (!includeUnassignedHealthDoctorReview) {
      this.dataScopeService.applyUserIdsFilter(qb, scope.allowedUserIds, {
        columns: ["a.assigned_to_user_id"],
        paramKey,
      });
      return;
    }
    const ids = Array.isArray(scope.allowedUserIds)
      ? scope.allowedUserIds
      : [];
    qb.andWhere(
      `(
        a.assigned_to_user_id IN (:...${paramKey})
        OR (
          a.requested_aid_type = :healthDoctorReviewType
          AND COALESCE(a.verification_checklist->>'${HEALTH_ASSIGNMENT_SKIPPED_FLAG}', 'false') = 'true'
          AND a.status IN (:...healthDoctorReviewStatuses)
        )
      )`,
      {
        [paramKey]: ids.length ? ids : [-1],
        healthDoctorReviewType: AidRequestType.HEALTH,
        healthDoctorReviewStatuses: [
          AidApplicationStatus.DOCTOR_REVIEW_REQUIRED,
          AidApplicationStatus.MANAGER_REVIEW,
        ],
      },
    );
  }

  /** Unassigned Health cases stay off Verification Process unless the doctor is reviewing them. */
  private excludeHealthAssignmentSkipped(
    qb: ReturnType<Repository<AidApplication>["createQueryBuilder"]>,
  ): void {
    qb.andWhere(
      `COALESCE(a.verification_checklist->>'${HEALTH_ASSIGNMENT_SKIPPED_FLAG}', 'false') <> 'true'`,
    );
  }

  private async canReviewHealthDoctorCases(user?: User | null): Promise<boolean> {
    if (!user) return false;
    return this.isHealthDepartmentManager(user ?? undefined);
  }

  private async safeAudit(params: {
    app: Pick<AidApplication, "id" | "application_no">;
    action: string;
    changes: AidAuditChange[];
    user?: User | null;
    metadata?: Record<string, unknown> | null;
  }) {
    if (!params.changes?.length && !params.metadata) return;
    await this.aidAudit.log({
      applicationId: Number(params.app.id),
      applicationNo: params.app.application_no ?? null,
      action: params.action,
      source: AID_AUDIT_SOURCE.STAFF_UI,
      changes: params.changes?.length
        ? params.changes
        : [
            {
              field: "record",
              old_value: null,
              new_value: params.action,
            },
          ],
      performedByUserId: aidAuditUserId(params.user?.id),
      metadata: params.metadata ?? null,
    });
  }

  private async healthAppAssignedToProgramUser(
    app: AidApplication,
  ): Promise<boolean> {
    const assignee =
      app.assigned_to ||
      (app.assigned_to_user_id
        ? await this.usersService.findOne(app.assigned_to_user_id).catch(() => null)
        : null);
    return (
      String(assignee?.department || "").toLowerCase() === Department.PROGRAM
    );
  }

  private async isHealthDepartmentManager(user?: User): Promise<boolean> {
    if (!user?.id) return false;
    if (Number(user.id) === -1) return true;
    if (
      await this.permissionsService.hasPermission(Number(user.id), "super_admin")
    ) {
      return true;
    }
    if (!isHealthDepartmentUser(user)) return false;
    const role = String(user.role || "").toLowerCase();
    return (
      role === "manager" ||
      role === "assistant_manager" ||
      role === "dept_head"
    );
  }

  /** Program manager in Program dept (or super admin) — can skip/forward to CEO. */
  private async isProgramDepartmentManager(user?: User): Promise<boolean> {
    if (!user?.id) return false;
    if (Number(user.id) === -1) return true;
    if (
      await this.permissionsService.hasPermission(Number(user.id), "super_admin")
    ) {
      return true;
    }
    if (user.department !== Department.PROGRAM) return false;
    if (
      await this.permissionsService.hasPermission(
        Number(user.id),
        "program_manager",
      )
    ) {
      return true;
    }
    // Department managers often have role=manager without the program_manager flag
    const role = String(user.role || "").toLowerCase();
    return (
      role === "manager" ||
      role === "assistant_manager" ||
      role === "dept_head"
    );
  }

  /** Canonical PM recommendation: recommend | not_recommend (legacy mapped). */
  private normalizeRecommendationDecision(raw?: string | null): string {
    const d = String(raw || "").trim();
    if (!d) return "";
    if (d === "reject" || d === "not_recommend") return "not_recommend";
    if (
      d === "recommend" ||
      d === "approve_as_requested" ||
      d === "approve_with_changes"
    ) {
      return "recommend";
    }
    return d;
  }

  private assertRecommendationValid(
    rec: InvestigationRecommendationDto | null | undefined,
    label = "Recommendation",
  ): {
    decision: string;
    amount: number | null;
    period_months: number | null;
    remarks: string;
    found_monthly_income: number | null;
    ration_options: Array<"full" | "half" | "monthly" | "alternate">;
  } {
    const allowedRation = new Set(["full", "half", "monthly", "alternate"]);
    const ration_options = (Array.isArray(rec?.ration_options) ? rec!.ration_options : [])
      .map((v) => String(v || "").trim().toLowerCase())
      .filter((v): v is "full" | "half" | "monthly" | "alternate" =>
        allowedRation.has(v),
      );
    const uniqueRation = [...new Set(ration_options)];
    const isRationPackage = uniqueRation.length > 0;

    const decision = this.normalizeRecommendationDecision(
      rec?.decision || (isRationPackage ? "recommend" : ""),
    );
    if (decision !== "recommend" && decision !== "not_recommend") {
      throw new BadRequestException(
        `${label} is required (Recommend / Not Recommend)`,
      );
    }

    const remarks = String(rec?.remarks || "").trim();
    // Not Recommend: remarks optional. Recommend: still required.
    if (decision === "recommend" && remarks.length < 3) {
      throw new BadRequestException(
        `${label} remarks are required (min 3 characters)`,
      );
    }

    let amount: number | null = rec?.amount ?? null;
    let period_months: number | null = rec?.period_months ?? null;
    let finalRation = uniqueRation;

    if (decision === "not_recommend") {
      amount = null;
      period_months = null;
      finalRation = [];
    } else if (isRationPackage) {
      // Manager/CEO ration picks — no amount/period required
      amount =
        Number.isFinite(Number(rec?.amount)) && Number(rec?.amount) > 0
          ? Number(rec?.amount)
          : null;
      period_months = null;
    } else {
      const amt = Number(rec?.amount);
      if (!Number.isFinite(amt) || amt <= 0) {
        throw new BadRequestException(
          `Recommended amount (PKR) is required when recommending`,
        );
      }
      amount = amt;
      const months = Number(rec?.period_months);
      period_months =
        Number.isFinite(months) && months > 0 ? months : period_months;
    }
    const found = rec?.found_monthly_income;
    return {
      decision,
      amount,
      period_months,
      remarks,
      found_monthly_income:
        found != null && Number.isFinite(Number(found)) ? Number(found) : null,
      ration_options: finalRation,
    };
  }

  /** Plain fields used for manager / final recommendation snapshots. */
  private recommendationCoreFields(
    src: Record<string, unknown> | null | undefined,
  ) {
    if (!src || typeof src !== "object") return null;
    const hasAnything =
      src.decision != null ||
      src.amount != null ||
      src.period_months != null ||
      String(src.remarks || "").trim() !== "" ||
      (Array.isArray(src.ration_options) && src.ration_options.length > 0);
    if (!hasAnything) return null;
    return {
      decision: src.decision ?? null,
      amount: src.amount ?? null,
      period_months: src.period_months ?? null,
      remarks: src.remarks ?? null,
      found_monthly_income: src.found_monthly_income ?? null,
      ration_options: Array.isArray(src.ration_options)
        ? src.ration_options
        : [],
    };
  }

  /**
   * Keep the first manager recommendation forever when CEO (or later edits)
   * overwrite top-level investigation_recommendation fields.
   */
  private withPreservedManagerRecommendation(
    prev: Record<string, unknown>,
    nextCore: Record<string, unknown>,
  ): Record<string, unknown> {
    const existing =
      prev.manager_recommendation &&
      typeof prev.manager_recommendation === "object"
        ? (prev.manager_recommendation as Record<string, unknown>)
        : null;
    const snapshot =
      this.recommendationCoreFields(existing) ||
      this.recommendationCoreFields(prev);
    return {
      ...prev,
      ...nextCore,
      ...(snapshot ? { manager_recommendation: snapshot } : {}),
    };
  }

  /** CEO (or staff elevated) may edit recommendation while awaiting CEO approval. */
  private async assertCanCeoEditRecommendation(user?: User) {
    if (!user?.id) {
      throw new ForbiddenException("Authentication required");
    }
    if (Number(user.id) === -1) return;
    if (
      await this.permissionsService.hasPermission(Number(user.id), "super_admin")
    ) {
      return;
    }
    if (
      await this.permissionsService.hasPermission(
        Number(user.id),
        "program_manager",
      )
    ) {
      return;
    }
    if (
      await this.permissionsService.hasPermission(
        Number(user.id),
        "fund_raising_manager",
      )
    ) {
      return;
    }
    const keys = [
      "program.aid_applications.ceo_approve",
      "fund_raising.aid_applications.ceo_approve",
    ];
    for (const key of keys) {
      if (await this.permissionsService.hasPermission(Number(user.id), key)) {
        return;
      }
    }
    throw new ForbiddenException(
      "You do not have permission to edit this recommendation",
    );
  }

  /** MEAL Preview section: meal_edit permission or staff elevated. */
  private async assertCanEditMeal(user?: User) {
    if (!user?.id) {
      throw new ForbiddenException("Authentication required");
    }
    if (Number(user.id) === -1) return;
    if (
      await this.permissionsService.hasPermission(Number(user.id), "super_admin")
    ) {
      return;
    }
    if (
      await this.permissionsService.hasPermission(
        Number(user.id),
        "program_manager",
      )
    ) {
      return;
    }
    if (
      await this.permissionsService.hasPermission(
        Number(user.id),
        "fund_raising_manager",
      )
    ) {
      return;
    }
    const keys = [
      "program.aid_applications.meal_edit",
      "fund_raising.aid_applications.meal_edit",
    ];
    for (const key of keys) {
      if (await this.permissionsService.hasPermission(Number(user.id), key)) {
        return;
      }
    }
    throw new ForbiddenException(
      "You do not have permission to edit the MEAL section",
    );
  }

  private async userIsSuperAdmin(user?: User): Promise<boolean> {
    if (!user?.id) return false;
    if (Number(user.id) === -1) return true;
    return this.permissionsService.hasPermission(Number(user.id), "super_admin");
  }

  /** Program department users do not see Health applications. Super admin still sees all. */
  private async programDepartmentHidesHealth(
    user?: User | null,
  ): Promise<boolean> {
    if (!isProgramDepartmentUser(user)) return false;
    return !(await this.userIsSuperAdmin(user ?? undefined));
  }

  private normalizeMealReview(
    raw: Record<string, unknown> | null | undefined,
    previous: Record<string, unknown> | null = null,
    opts: { allowUnlock?: boolean } = {},
  ): Record<string, unknown> | null {
    if (raw == null) return null;
    const prev = previous && typeof previous === "object" ? previous : {};
    if (prev.locked === true && !opts.allowUnlock) {
      throw new BadRequestException(
        "MEAL section is locked and cannot be edited",
      );
    }
    const verificationAllowed = new Set([
      "verified",
      "not_verified",
      "skipped",
    ]);
    const recommendationAllowed = new Set([
      "recommended",
      "not_recommended",
    ]);

    let verification_status: string | null =
      prev.verification_status != null
        ? String(prev.verification_status)
        : null;
    if (Object.prototype.hasOwnProperty.call(raw, "verification_status")) {
      const v = raw.verification_status;
      if (v == null || v === "") verification_status = null;
      else {
        const s = String(v).toLowerCase();
        verification_status = verificationAllowed.has(s) ? s : null;
      }
    }

    let recommendation_status: string | null =
      prev.recommendation_status != null
        ? String(prev.recommendation_status)
        : null;
    if (Object.prototype.hasOwnProperty.call(raw, "recommendation_status")) {
      const v = raw.recommendation_status;
      if (v == null || v === "") recommendation_status = null;
      else {
        const s = String(v).toLowerCase();
        recommendation_status = recommendationAllowed.has(s) ? s : null;
      }
    }

    let remarks: string | null =
      prev.remarks != null ? String(prev.remarks) : null;
    if (Object.prototype.hasOwnProperty.call(raw, "remarks")) {
      const r = raw.remarks;
      remarks =
        r == null || String(r).trim() === "" ? null : String(r).trim();
    }

    const locked = opts.allowUnlock
      ? raw.locked === true
      : raw.locked === true || prev.locked === true
        ? true
        : false;

    const locked_at = locked
      ? prev.locked === true && prev.locked_at
        ? prev.locked_at
        : new Date().toISOString()
      : null;

    return {
      verification_status,
      recommendation_status,
      remarks,
      locked,
      ...(locked_at ? { locked_at } : {}),
      updated_at: new Date().toISOString(),
    };
  }

  private stampMealReviewActor(
    next: Record<string, unknown> | null,
    previous: Record<string, unknown> | null,
    user?: User,
  ): Record<string, unknown> | null {
    if (!next) return null;
    const prev = previous && typeof previous === "object" ? previous : {};
    const actorId = user?.id ?? this.actorId(prev.updated_by_id);
    const locked = next.locked === true;
    return {
      ...next,
      updated_by_id: actorId,
      locked_by_id: locked
        ? prev.locked === true
          ? this.actorId(prev.locked_by_id) || actorId
          : actorId
        : null,
    };
  }

  private normalizePreviewApproval(
    raw: Record<string, unknown> | null | undefined,
    previous: Record<string, unknown> | null = null,
    opts: { allowUnlock?: boolean } = {},
  ): Record<string, unknown> | null {
    if (raw == null) return null;
    const prev = previous && typeof previous === "object" ? previous : {};
    if (prev.locked === true && !opts.allowUnlock) {
      throw new BadRequestException(
        "Approval section is locked and cannot be edited",
      );
    }
    const decisionAllowed = new Set([
      "recommend",
      "not_recommend",
      "approved",
      "approved_with_changes",
      "rejected",
      "re_investigate",
    ]);

    let decision: string | null =
      prev.decision != null ? String(prev.decision) : null;
    if (Object.prototype.hasOwnProperty.call(raw, "decision")) {
      const v = raw.decision;
      if (v == null || v === "") decision = null;
      else {
        const s = String(v).toLowerCase();
        decision = decisionAllowed.has(s) ? s : null;
      }
    }

    let remarks: string | null =
      prev.remarks != null ? String(prev.remarks) : null;
    if (Object.prototype.hasOwnProperty.call(raw, "remarks")) {
      const r = raw.remarks;
      remarks =
        r == null || String(r).trim() === "" ? null : String(r).trim();
    }

    const allowedRation = new Set(["full", "half", "monthly", "alternate"]);
    let ration_options: string[] = Array.isArray(prev.ration_options)
      ? (prev.ration_options as unknown[])
          .map((v) => String(v || "").trim().toLowerCase())
          .filter((v) => allowedRation.has(v))
      : [];
    if (Object.prototype.hasOwnProperty.call(raw, "ration_options")) {
      ration_options = (
        Array.isArray(raw.ration_options) ? raw.ration_options : []
      )
        .map((v) => String(v || "").trim().toLowerCase())
        .filter((v) => allowedRation.has(v));
      ration_options = [...new Set(ration_options)];
    }

    let approved_support: string | null =
      prev.approved_support != null ? String(prev.approved_support) : null;
    if (Object.prototype.hasOwnProperty.call(raw, "approved_support")) {
      const s = raw.approved_support;
      approved_support =
        s == null || String(s).trim() === "" ? null : String(s).trim();
    }
    if (
      !approved_support &&
      ration_options.length > 0 &&
      Object.prototype.hasOwnProperty.call(raw, "ration_options")
    ) {
      approved_support = ration_options.join(", ");
    }

    let approved_amount: number | null =
      prev.approved_amount != null && Number.isFinite(Number(prev.approved_amount))
        ? Number(prev.approved_amount)
        : prev.amount != null && Number.isFinite(Number(prev.amount))
          ? Number(prev.amount)
          : null;
    if (Object.prototype.hasOwnProperty.call(raw, "approved_amount")) {
      const a = raw.approved_amount;
      if (a == null || a === "") approved_amount = null;
      else {
        const n = Number(a);
        approved_amount = Number.isFinite(n) ? n : null;
      }
    } else if (Object.prototype.hasOwnProperty.call(raw, "amount")) {
      const a = raw.amount;
      if (a == null || a === "") approved_amount = null;
      else {
        const n = Number(a);
        approved_amount = Number.isFinite(n) ? n : null;
      }
    }

    let period_months: number | null =
      prev.period_months != null && Number.isFinite(Number(prev.period_months))
        ? Number(prev.period_months)
        : null;
    if (Object.prototype.hasOwnProperty.call(raw, "period_months")) {
      const p = raw.period_months;
      if (p == null || p === "") period_months = null;
      else {
        const n = Number(p);
        period_months = Number.isFinite(n) && n > 0 ? n : null;
      }
    }

    if (decision === "not_recommend" || decision === "rejected") {
      ration_options = [];
      approved_amount = null;
      period_months = null;
      if (Object.prototype.hasOwnProperty.call(raw, "approved_support")) {
        /* keep explicit */
      } else {
        approved_support = null;
      }
    }

    const locked = opts.allowUnlock
      ? raw.locked === true
      : raw.locked === true || prev.locked === true
        ? true
        : false;

    const locked_at = locked
      ? prev.locked === true && prev.locked_at
        ? prev.locked_at
        : new Date().toISOString()
      : null;

    return {
      decision,
      remarks,
      ration_options,
      amount: approved_amount,
      period_months,
      approved_support,
      approved_amount,
      locked,
      ...(locked_at ? { locked_at } : {}),
      updated_at: new Date().toISOString(),
    };
  }

  /** Closed CEO / case outcome for Preview CEO Recommendation. */
  private previewDecisionFromCeoOutcome(app: AidApplication): string | null {
    const status = String(app.status || "").toLowerCase();
    const ceo = String(app.ceo_approval_status || "").toLowerCase();
    if (ceo === AidCeoApprovalStatus.REJECTED || status === AidApplicationStatus.REJECTED) {
      return "not_recommend";
    }
    if (
      ceo === AidCeoApprovalStatus.APPROVED ||
      status === AidApplicationStatus.SUCCESSFUL ||
      status === AidApplicationStatus.DELIVERED
    ) {
      return "recommend";
    }
    return null;
  }

  private previewApprovalUiDecision(raw: unknown): string {
    const d = String(raw || "")
      .trim()
      .toLowerCase();
    if (!d) return "";
    if (
      d === "not_recommend" ||
      d === "reject" ||
      d === "rejected" ||
      d === "re_investigate"
    ) {
      return "not_recommend";
    }
    if (
      d === "recommend" ||
      d === "approved" ||
      d === "approved_with_changes" ||
      d === "approve_as_requested"
    ) {
      return "recommend";
    }
    return "";
  }

  /**
   * Keep Preview CEO Recommendation aligned with the closed case outcome.
   * Returns true when preview_approval was rewritten.
   */
  private syncPreviewApprovalWithCeoOutcome(app: AidApplication): boolean {
    const finalDecision = this.previewDecisionFromCeoOutcome(app);
    if (!finalDecision) return false;
    const prev =
      app.preview_approval && typeof app.preview_approval === "object"
        ? (app.preview_approval as Record<string, unknown>)
        : {};
    const current = this.previewApprovalUiDecision(prev.decision);
    const rec = (app.investigation_recommendation || {}) as Record<
      string,
      unknown
    >;
    const closedRemarks =
      String(prev.remarks || "").trim() ||
      String(rec.remarks || "").trim() ||
      String(app.ceo_rejection_reason || "").trim() ||
      null;
    const alreadyAligned =
      current === finalDecision &&
      prev.locked === true &&
      (finalDecision !== "not_recommend" ||
        String(prev.remarks || "").trim().length > 0);
    if (alreadyAligned) return false;

    const decidedAt =
      app.ceo_decided_at instanceof Date
        ? app.ceo_decided_at.toISOString()
        : app.ceo_decided_at
          ? String(app.ceo_decided_at)
          : new Date().toISOString();

    if (finalDecision === "not_recommend") {
      app.preview_approval = {
        ...prev,
        decision: "not_recommend",
        remarks: closedRemarks,
        ration_options: [],
        amount: null,
        approved_amount: null,
        approved_support: null,
        period_months: null,
        locked: true,
        locked_at: decidedAt,
        updated_at: new Date().toISOString(),
      };
      return true;
    }

    app.preview_approval = {
      ...prev,
      decision: current === "recommend" ? prev.decision || "recommend" : "recommend",
      remarks:
        String(prev.remarks || "").trim() ||
        String(rec.remarks || "").trim() ||
        null,
      ration_options: Array.isArray(prev.ration_options)
        ? prev.ration_options
        : Array.isArray(rec.ration_options)
          ? rec.ration_options
          : [],
      amount: prev.amount ?? rec.amount ?? null,
      approved_amount: prev.approved_amount ?? rec.amount ?? null,
      locked: true,
      locked_at: prev.locked_at || decidedAt,
      updated_at: new Date().toISOString(),
    };
    return true;
  }

  /**
   * Reassign case owner (non-draft): approve_draft capability or super admin.
   * Investigators with only verification update must not reassign.
   */
  private async assertCanAssignApplication(user?: User) {
    if (!user?.id) {
      throw new ForbiddenException("Authentication required");
    }
    if (Number(user.id) === -1) return;
    if (
      await this.permissionsService.hasPermission(Number(user.id), "super_admin")
    ) {
      return;
    }
    if (
      await this.permissionsService.hasPermission(
        Number(user.id),
        "program_manager",
      )
    ) {
      return;
    }
    if (
      await this.permissionsService.hasPermission(
        Number(user.id),
        "fund_raising_manager",
      )
    ) {
      return;
    }
    const keys = [
      "program.aid_drafts.approve_draft",
      "program.aid_applications.approve_draft",
      "fund_raising.aid_drafts.approve_draft",
      "fund_raising.aid_applications.approve_draft",
    ];
    for (const key of keys) {
      if (await this.permissionsService.hasPermission(Number(user.id), key)) {
        return;
      }
    }
    throw new ForbiddenException(
      "You do not have permission to assign this application",
    );
  }

  /**
   * Investigation (checklist / verify / site-visit attach):
   * assigned investigator, super admin, or bulk_verify (Mark all complete).
   */
  private async assertCanPerformInvestigation(
    app: AidApplication,
    user?: User,
  ) {
    if (!user?.id) {
      throw new ForbiddenException("Authentication required");
    }
    if (Number(user.id) === -1) return;

    if (
      await this.permissionsService.hasPermission(Number(user.id), "super_admin")
    ) {
      return;
    }
    if (
      (await this.permissionsService.hasPermission(
        Number(user.id),
        "program.aid_verification.bulk_verify",
      )) ||
      (await this.permissionsService.hasPermission(
        Number(user.id),
        "program.aid_applications.bulk_verify",
      )) ||
      (await this.permissionsService.hasPermission(
        Number(user.id),
        "fund_raising.aid_verification.bulk_verify",
      )) ||
      (await this.permissionsService.hasPermission(
        Number(user.id),
        "fund_raising.aid_applications.bulk_verify",
      ))
    ) {
      return;
    }

    if (
      app.assigned_to_user_id != null &&
      Number(app.assigned_to_user_id) === Number(user.id)
    ) {
      return;
    }

    throw new ForbiddenException(
      "Only the assigned investigator, super admin, or users with Mark all complete may perform the investigation",
    );
  }

  private pickAuditActor(user: any) {
    if (!user || typeof user !== "object") return null;
    return {
      id: user.id,
      first_name: user.first_name || null,
      last_name: user.last_name || null,
      email: user.email || null,
    };
  }

  private actorId(value: unknown): number | null {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : null;
  }

  /** Resolve manager / MEAL / CEO actors for History from stored ids, then audit. */
  private async resolveJourneyActors(app: AidApplication) {
    const rec =
      (app.investigation_recommendation as Record<string, unknown> | null) || {};
    const meal = (app.meal_review as Record<string, unknown> | null) || {};

    let managerId = this.actorId(rec.manager_forwarded_by_id);
    if (
      !managerId &&
      String(rec.submitted_by_role || "").toLowerCase() === "program_manager"
    ) {
      managerId = this.actorId(rec.submitted_by_id);
    }
    let mealId =
      this.actorId(rec.meal_forwarded_by_id) ||
      this.actorId(meal.locked_by_id) ||
      this.actorId(meal.updated_by_id);
    let ceoId =
      this.actorId(app.ceo_decided_by_id) ||
      this.actorId((app as any).ceo_decided_by?.id);

    const managerDone = Boolean(
      rec.manager_forwarded_at || rec.manager_recommendation,
    );
    const mealDone = Boolean(
      rec.meal_forwarded_at ||
        meal.locked === true ||
        meal.verification_status ||
        meal.recommendation_status,
    );
    const ceoDone = Boolean(
      app.ceo_decided_at ||
        app.ceo_approval_status === AidCeoApprovalStatus.APPROVED ||
        app.ceo_approval_status === AidCeoApprovalStatus.REJECTED,
    );

    const auditActors: Record<string, ReturnType<AidApplicationsService["pickAuditActor"]>> =
      {};
    if (
      (managerDone && !managerId) ||
      (mealDone && !mealId) ||
      (ceoDone && !ceoId)
    ) {
      try {
        const logs = await this.aidAudit.findByApplicationId(app.id);
        // Skip system/heal rows that have no performer so the real reviewer is used.
        const latest = (actions: string[]) =>
          logs.find(
            (row) =>
              actions.includes(row.action) &&
              this.actorId(row.performed_by_id) != null,
          ) || null;
        if (!managerId) {
          const row = latest([
            AID_AUDIT_ACTIONS.MANAGER_FORWARDED,
            AID_AUDIT_ACTIONS.VERIFICATION_NOT_REQUIRED,
          ]);
          managerId = this.actorId(row?.performed_by_id);
          if (row?.performed_by) {
            auditActors.manager = this.pickAuditActor(row.performed_by);
          }
        }
        if (!mealId) {
          const row = latest([
            AID_AUDIT_ACTIONS.MEAL_FORWARDED,
            AID_AUDIT_ACTIONS.MEAL_UPDATED,
          ]);
          mealId = this.actorId(row?.performed_by_id);
          if (row?.performed_by) {
            auditActors.meal = this.pickAuditActor(row.performed_by);
          }
        }
        if (!ceoId) {
          const row = latest([AID_AUDIT_ACTIONS.CEO_DECIDED]);
          ceoId = this.actorId(row?.performed_by_id);
          if (row?.performed_by) {
            auditActors.ceo = this.pickAuditActor(row.performed_by);
          }
        }
      } catch {
        /* History names are best-effort; application load must still succeed. */
      }
    }

    const ids = [managerId, mealId, ceoId].filter(
      (id): id is number => id != null,
    );
    const users = ids.length ? await this.usersService.findByIds(ids) : [];
    const byId = new Map(
      users.map((user) => [user.id, this.pickAuditActor(user)]),
    );

    const missingLookup =
      (managerId != null && !byId.get(managerId) && !auditActors.manager) ||
      (mealId != null && !byId.get(mealId) && !auditActors.meal) ||
      (ceoId != null &&
        !this.pickAuditActor((app as any).ceo_decided_by) &&
        !byId.get(ceoId) &&
        !auditActors.ceo);
    if (missingLookup) {
      try {
        const logs = await this.aidAudit.findByApplicationId(app.id);
        const byPerformer = (id: number | null) =>
          id == null
            ? null
            : this.pickAuditActor(
                logs.find((row) => Number(row.performed_by_id) === id)
                  ?.performed_by,
              );
        if (managerId != null && !byId.get(managerId) && !auditActors.manager) {
          auditActors.manager = byPerformer(managerId);
        }
        if (mealId != null && !byId.get(mealId) && !auditActors.meal) {
          auditActors.meal = byPerformer(mealId);
        }
        if (
          ceoId != null &&
          !byId.get(ceoId) &&
          !auditActors.ceo &&
          !this.pickAuditActor((app as any).ceo_decided_by)
        ) {
          auditActors.ceo = byPerformer(ceoId);
        }
      } catch {
        /* History names are best-effort. */
      }
    }

    return {
      manager_forwarded_by:
        (managerId != null ? byId.get(managerId) : null) ||
        auditActors.manager ||
        null,
      meal_forwarded_by:
        (mealId != null ? byId.get(mealId) : null) ||
        auditActors.meal ||
        null,
      ceo_decided_by:
        this.pickAuditActor((app as any).ceo_decided_by) ||
        (ceoId != null ? byId.get(ceoId) : null) ||
        auditActors.ceo ||
        null,
    };
  }

  /**
   * Next main-program application number: `{CODE}-{YY}-{####}`.
   * Uses DB max for that prefix, floored by the manual seed last number.
   */
  private async nextApplicationNo(
    requestedAidType?: string | null,
  ): Promise<string> {
    const code = resolveAidProgramAppNoCode(requestedAidType);
    const yy = aidAppNoYearSuffix();
    const prefix = `${code}-${yy}-`;
    const seedLast = aidAppNoSeedLast(code, yy);

    const latest = await this.appRepo
      .createQueryBuilder("a")
      .where("a.application_no LIKE :prefix", { prefix: `${prefix}%` })
      .orderBy("a.application_no", "DESC")
      .getOne();

    let last = seedLast;
    if (latest?.application_no) {
      const part = latest.application_no.split("-").pop();
      const n = Number(part);
      if (Number.isFinite(n) && n > last) last = n;
    }

    return formatAidProgramApplicationNo(code, yy, last + 1);
  }

  /** Assign program application no on Consider if missing / still old AID-* format. */
  private async ensureProgramApplicationNo(app: AidApplication): Promise<boolean> {
    if (isProgramApplicationNo(app.application_no)) return false;
    app.application_no = await this.nextApplicationNo(app.requested_aid_type);
    return true;
  }

  async create(dto: CreateAidApplicationDto, user?: User) {
    let beneficiaryId = dto.beneficiary_person_id;
    let writerId = dto.writer_person_id;

    if (dto.beneficiary && !beneficiaryId) {
      const b = await this.peopleService.create(dto.beneficiary, user);
      beneficiaryId = b.id;
    } else if (dto.beneficiary && beneficiaryId) {
      // Existing person linked at create — persist photo_url and other form fields
      await this.peopleService.update(
        beneficiaryId,
        dto.beneficiary as any,
        user,
      );
    }
    if (dto.writer && !writerId) {
      const w = await this.peopleService.create(dto.writer, user);
      writerId = w.id;
    } else if (dto.writer && writerId) {
      await this.peopleService.update(writerId, dto.writer as any, user);
    }
    if (!beneficiaryId) {
      throw new BadRequestException("beneficiary_person_id is required");
    }
    if (!writerId) {
      writerId = beneficiaryId;
    }

    await this.peopleService.findOne(beneficiaryId);
    await this.peopleService.findOne(writerId);

    const writerRelation =
      writerId === beneficiaryId
        ? AidWriterRelation.SELF
        : dto.writer_relation || AidWriterRelation.OTHER;

    const missingDocs = this.normalizeMissingDocuments(dto.missing_documents);

    const row = this.appRepo.create({
      // Official number is issued on Consider (approve-draft), not at draft save.
      application_no: null,
      beneficiary_person_id: beneficiaryId,
      writer_person_id: writerId,
      writer_relation: writerRelation,
      household_id: dto.household_id ?? null,
      title: dto.title?.trim() || null,
      request_summary: dto.request_summary?.trim() || null,
      case_source: dto.case_source || AidCaseSource.WALK_IN,
      requested_aid_type: dto.requested_aid_type || AidRequestType.OTHER,
      aid_program: dto.aid_program?.trim() || null,
      expected_amount:
        dto.expected_amount != null && Number.isFinite(Number(dto.expected_amount))
          ? String(dto.expected_amount)
          : null,
      expected_amount_max:
        dto.expected_amount_max != null &&
        Number.isFinite(Number(dto.expected_amount_max))
          ? String(dto.expected_amount_max)
          : null,
      education_details:
        dto.requested_aid_type === AidRequestType.EDUCATION
          ? dto.education_details ?? null
          : null,
      health_details:
        dto.requested_aid_type === AidRequestType.HEALTH
          ? dto.health_details ?? null
          : null,
      ration_details:
        dto.requested_aid_type === AidRequestType.RATION
          ? dto.ration_details ?? null
          : null,
      marriage_gift_details: isMarriageGiftApp(
        dto.requested_aid_type,
        dto.aid_program,
      )
        ? dto.marriage_gift_details ?? null
        : null,
      financial_assistance_details: isFinancialAssistanceApp(
        dto.requested_aid_type,
        dto.aid_program,
      )
        ? dto.financial_assistance_details ?? null
        : null,
      clean_water_details:
        dto.requested_aid_type === AidRequestType.CLEAN_WATER
          ? dto.clean_water_details ?? null
          : null,
      zakat_permission: dto.zakat_permission ?? {
        lang: "ur",
        declaration_accepted: false,
        applicant_thumb: null,
        applicant_signature: null,
      },
      consent_form: dto.consent_form ?? {
        variant: "media",
        lang: "ur",
        consent_accepted: false,
        applicant_thumb: null,
        applicant_signature: null,
      },
      missing_documents: missingDocs.length ? missingDocs : null,
      status: missingDocs.length
        ? AidApplicationStatus.INCOMPLETE_DOCS
        : AidApplicationStatus.DRAFT,
      ceo_approval_status: AidCeoApprovalStatus.NOT_REQUIRED,
      delivery_status: AidDeliveryStatus.NOT_STARTED,
      // Assignment is done by the draft approver (program user), not at intake
      assigned_to_user_id: null,
      submitted_at: null,
      considered_at: null,
      created_by: user || null,
      updated_by: user || null,
    });
    const saved = await this.appRepo.save(row);

    if (isHealthAidApplication(saved.requested_aid_type)) {
      await this.promoteHealthApplicationOnCreate(saved, missingDocs, user);
    }

    for (const fm of dto.family_members || []) {
      if (!fm?.relation_type) continue;
      const hasPerson =
        fm.existing_person_id ||
        (fm.person && String(fm.person.full_name || "").trim());
      if (!hasPerson) continue;
      try {
        // Persist intake fields when linking an existing relative (same as update()).
        if (fm.existing_person_id && fm.person) {
          await this.peopleService.update(
            Number(fm.existing_person_id),
            fm.person as any,
            user,
          );
        }
        await this.peopleService.addFamilyMember(beneficiaryId, fm, user);
      } catch (err) {
        if (err instanceof ConflictException) continue;
        throw err;
      }
    }

    await this.safeAudit({
      app: saved,
      action: AID_AUDIT_ACTIONS.CREATED,
      user,
      changes: [
        {
          field: "status",
          old_value: null,
          new_value: serializeAidAuditValue(saved.status),
        },
      ],
      metadata: {
        requested_aid_type: saved.requested_aid_type,
        aid_program: saved.aid_program,
      },
    });

    return this.findOne(saved.id);
  }

  /**
   * Health program applications skip Drafts and enter Applications immediately.
   * No investigator is assigned, so verification is not started.
   */
  private async promoteHealthApplicationOnCreate(
    app: AidApplication,
    missingDocs: string[],
    user?: User,
  ) {
    const now = new Date();
    app.considered_at = now;
    app.submitted_at = now;
    app.assigned_to_user_id = null;
    app.ceo_approval_status = AidCeoApprovalStatus.NOT_REQUIRED;
    app.status = missingDocs.length
      ? AidApplicationStatus.INCOMPLETE_DOCS
      : AidApplicationStatus.DOCTOR_REVIEW_REQUIRED;
    app.verification_checklist = {
      [HEALTH_ASSIGNMENT_SKIPPED_FLAG]: true,
      _assignment_skipped_at: now.toISOString(),
      _assignment_skipped_by_id: user?.id ?? null,
      _direct_application: true,
    };
    app.investigation_recommendation = {
      decision: null,
      amount: null,
      period_months: null,
      remarks: "Awaiting doctor recommendation",
      found_monthly_income: null,
      ration_options: [],
      submitted_by_role: "health_direct_intake",
    };
    await this.ensureProgramApplicationNo(app);
    await this.appRepo.save(app);
  }

  /**
   * Pipeline stage for data-entry board (maps to AidApplicationStatus).
   */
  private applyStageFilter(
    qb: ReturnType<Repository<AidApplication>["createQueryBuilder"]>,
    stage?: string,
  ) {
    const s = String(stage || "").trim().toLowerCase();
    if (!s) return;
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);

    switch (s) {
      case "draft":
        qb.andWhere("a.status = :st", { st: AidApplicationStatus.DRAFT });
        break;
      case "submitted":
        qb.andWhere("a.status = :st", { st: AidApplicationStatus.SUBMITTED });
        break;
      case "investigation":
        qb.andWhere("a.status IN (:...sts)", {
          sts: [
            AidApplicationStatus.UNDER_REVIEW,
            AidApplicationStatus.VERIFICATION_COMPLETED,
          ],
        });
        break;
      case "manager_review":
        qb.andWhere("a.status IN (:...sts)", {
          sts: [
            AidApplicationStatus.MANAGER_REVIEW,
            AidApplicationStatus.VERIFICATION_COMPLETED,
            AidApplicationStatus.DOCTOR_REVIEW_REQUIRED,
          ],
        });
        break;
      case "doctor_review":
        qb.andWhere("a.status = :st", {
          st: AidApplicationStatus.DOCTOR_REVIEW_REQUIRED,
        });
        break;
      case "pending_approval":
        qb.andWhere("a.status IN (:...sts)", {
          sts: [
            AidApplicationStatus.MEAL_APPROVAL_REQUIRED,
            AidApplicationStatus.CEO_APPROVAL_REQUIRED,
          ],
        });
        break;
      case "meal_approval":
        qb.andWhere("a.status = :st", {
          st: AidApplicationStatus.MEAL_APPROVAL_REQUIRED,
        });
        break;
      case "approved":
        qb.andWhere("a.status IN (:...sts)", {
          sts: [
            AidApplicationStatus.SUCCESSFUL,
            AidApplicationStatus.DELIVERED,
          ],
        });
        qb.andWhere("a.updated_at >= :monthStart", { monthStart });
        break;
      case "incomplete":
        qb.andWhere("a.status = :st", {
          st: AidApplicationStatus.INCOMPLETE,
        });
        break;
      case "returned":
        qb.andWhere("a.status = :st", { st: AidApplicationStatus.REJECTED });
        break;
      default:
        break;
    }
  }

  private applyListFilters(
    qb: ReturnType<Repository<AidApplication>["createQueryBuilder"]>,
    params: {
      search?: string;
      requested_aid_type?: string;
      district?: string;
      assigned_to_user_id?: number | string;
      /**
       * Applications where this user appears on an audit log row
       * (created / verified / forwarded / CEO decide / etc.).
       */
      interacted_by_user_id?: number | string;
      /** Exact calendar day on updated_at (YYYY-MM-DD). Wins over start/end when set. */
      date?: string;
      start_date?: string;
      end_date?: string;
    },
  ) {
    const search = String(params.search || "").trim();
    if (search) {
      qb.andWhere(
        "(a.application_no ILIKE :q OR a.title ILIKE :q OR beneficiary.full_name ILIKE :q OR beneficiary.cnic ILIKE :q OR writer.full_name ILIKE :q OR writer.cnic ILIKE :q OR hh_head.full_name ILIKE :q OR hh_head.cnic ILIKE :q)",
        { q: `%${search}%` },
      );
    }
    const aidType = String(params.requested_aid_type || "").trim();
    if (aidType) {
      qb.andWhere("a.requested_aid_type = :aidType", { aidType });
    }
    const district = String(params.district || "").trim();
    if (district) {
      qb.andWhere("beneficiary.district ILIKE :district", {
        district: `%${district}%`,
      });
    }
    const assignee = Number(params.assigned_to_user_id);
    if (Number.isFinite(assignee) && assignee > 0) {
      qb.andWhere("a.assigned_to_user_id = :assignee", { assignee });
    }

    const interactedBy = Number(params.interacted_by_user_id);
    if (Number.isFinite(interactedBy) && interactedBy > 0) {
      qb.andWhere(
        `EXISTS (
          SELECT 1
          FROM aid_application_audit_logs aal
          WHERE aal.application_id = a.id
            AND aal.performed_by_id = :interactedBy
        )`,
        { interactedBy },
      );
    }

    const day = String(params.date || "").trim();
    const startDate = String(params.start_date || "").trim();
    const endDate = String(params.end_date || "").trim();
    if (day) {
      qb.andWhere("a.updated_at >= :dayStart AND a.updated_at <= :dayEnd", {
        dayStart: `${day} 00:00:00`,
        dayEnd: `${day} 23:59:59.999`,
      });
    } else {
      if (startDate) {
        qb.andWhere("a.updated_at >= :listStart", {
          listStart: `${startDate} 00:00:00`,
        });
      }
      if (endDate) {
        qb.andWhere("a.updated_at <= :listEnd", {
          listEnd: `${endDate} 23:59:59.999`,
        });
      }
    }
  }

  private mapStatusToStage(status: string | null | undefined): string {
    switch (String(status || "").toLowerCase()) {
      case AidApplicationStatus.DRAFT:
      case AidApplicationStatus.INCOMPLETE_DOCS:
        return "draft";
      case AidApplicationStatus.INCOMPLETE:
        return "incomplete";
      case AidApplicationStatus.SUBMITTED:
        return "submitted";
      case AidApplicationStatus.UNDER_REVIEW:
        return "investigation";
      case AidApplicationStatus.VERIFICATION_COMPLETED:
      case AidApplicationStatus.MANAGER_REVIEW:
        return "manager_review";
      case AidApplicationStatus.DOCTOR_REVIEW_REQUIRED:
        return "manager_review";
      case AidApplicationStatus.MEAL_APPROVAL_REQUIRED:
        return "meal_approval";
      case AidApplicationStatus.CEO_APPROVAL_REQUIRED:
        return "pending_approval";
      case AidApplicationStatus.SUCCESSFUL:
      case AidApplicationStatus.DELIVERED:
        return "approved";
      case AidApplicationStatus.REJECTED:
      case AidApplicationStatus.OUT_OF_AREA:
        return "returned";
      default:
        return "submitted";
    }
  }

  private async buildStageCounts(
    params: {
      search?: string;
      requested_aid_type?: string;
      district?: string;
      assigned_to_user_id?: number | string;
    },
    verificationScope?: ResolvedDataScope | null,
    hideHealth = false,
    includeHealthDoctorReview = false,
  ) {
    const base = () => {
      const qb = this.appRepo
        .createQueryBuilder("a")
        .leftJoin("a.beneficiary", "beneficiary")
        .leftJoin("a.writer", "writer")
        .leftJoin("a.household", "household")
        .leftJoin("household.head_person", "hh_head")
        .where("a.is_archived = :archived", { archived: false });
      this.applyListFilters(qb, params);
      excludeHealthAidApplications(qb, "a", hideHealth);
      this.applyVerificationAssigneeScope(
        qb,
        verificationScope ?? null,
        "aidVerifyStageScopeUserIds",
        includeHealthDoctorReview,
      );
      if (!includeHealthDoctorReview) {
        this.excludeHealthAssignmentSkipped(qb);
      }
      return qb;
    };

    const countFor = async (stage: string) => {
      const qb = base();
      this.applyStageFilter(qb, stage);
      return qb.getCount();
    };

    const [
      draft,
      incomplete,
      submitted,
      investigation,
      manager_review,
      meal_approval,
      pending_approval,
      approved,
      returned,
    ] = await Promise.all([
      countFor("draft"),
      countFor("incomplete"),
      countFor("submitted"),
      countFor("investigation"),
      countFor("manager_review"),
      countFor("meal_approval"),
      countFor("pending_approval"),
      countFor("approved"),
      countFor("returned"),
    ]);

    return {
      draft,
      incomplete,
      submitted,
      investigation,
      manager_review,
      meal_approval,
      pending_approval,
      approved,
      returned,
    };
  }

  /**
   * Family Head ≠ Beneficiary. Prefer household head, then kinship edge
   * marked "Family head", then applicant/writer (when not self), else beneficiary.
   */
  private pickListFamilyHead(
    app: AidApplication,
    kinshipHeadByBeneficiary?: Map<number, AidPerson>,
  ): AidPerson | null {
    const b = (app as any).beneficiary as AidPerson | null;
    const hhHead = (app as any).household?.head_person as AidPerson | null;
    if (hhHead?.full_name) return hhHead;

    const bid = app.beneficiary_person_id;
    if (bid && kinshipHeadByBeneficiary?.has(bid)) {
      return kinshipHeadByBeneficiary.get(bid) || null;
    }

    const writer = (app as any).writer as AidPerson | null;
    const rel = String(app.writer_relation || "").toLowerCase();
    if (
      writer?.full_name &&
      rel &&
      rel !== "self" &&
      writer.id !== bid
    ) {
      return writer;
    }
    return b || null;
  }

  private async loadKinshipFamilyHeads(
    beneficiaryIds: number[],
  ): Promise<Map<number, AidPerson>> {
    const map = new Map<number, AidPerson>();
    const ids = [...new Set(beneficiaryIds.filter((id) => id > 0))];
    if (!ids.length) return map;

    const edges = await this.personRepo.manager
      .getRepository(AidKinshipEdge)
      .createQueryBuilder("e")
      .leftJoinAndSelect("e.to_person", "to_person")
      .leftJoinAndSelect("e.from_person", "from_person")
      .where("e.is_archived = :arch", { arch: false })
      .andWhere(
        "(e.from_person_id IN (:...ids) OR e.to_person_id IN (:...ids))",
        { ids },
      )
      .andWhere("e.notes ILIKE :q", { q: "%family head%" })
      .getMany();

    for (const edge of edges) {
      for (const bid of ids) {
        if (edge.from_person_id !== bid && edge.to_person_id !== bid) continue;
        const other =
          edge.from_person_id === bid ? edge.to_person : edge.from_person;
        if (other?.full_name) map.set(bid, other);
      }
    }
    return map;
  }

  private summarizeListRow(
    app: AidApplication,
    members: number,
    kinshipHeadByBeneficiary?: Map<number, AidPerson>,
  ): Record<string, unknown> {
    const b = (app as any).beneficiary;
    const head = this.pickListFamilyHead(app, kinshipHeadByBeneficiary);
    const assigned = (app as any).assigned_to;
    const location = [b?.tehsil || b?.city, b?.district]
      .filter(Boolean)
      .join(", ");
    const currentAddress = String(
      b?.current_address || b?.address || "",
    ).trim();
    const vul = computeVulnerabilityScore({
      monthly_household_income: Number(b?.monthly_income) || null,
      household_members: members > 0 ? members : 1,
      earners: Number(b?.monthly_income) > 0 || b?.occupation ? 1 : 0,
      vulnerability_categories: b?.vulnerability ? [b.vulnerability] : [],
      resident_type: b?.resident_type || null,
      has_land: !!b?.has_land,
      property_type: b?.property_type || null,
      house_area_marla: Number(b?.house_area_marla) || null,
      has_livestock: !!b?.has_livestock,
      livestock_entries: b?.livestock_entries || null,
      has_vehicle: !!b?.has_vehicle,
      vehicle_type: b?.vehicle_type || null,
      disability_count: b?.has_disability ? 1 : 0,
      bisp_status: b?.bisp_status || null,
      requested_aid_type: app.requested_aid_type,
    });
    const assignedName = assigned
      ? [assigned.first_name, assigned.last_name].filter(Boolean).join(" ").trim() ||
        assigned.email ||
        null
      : null;

    return {
      ...app,
      created_by: this.pickAuditActor((app as any).created_by),
      stage: this.mapStatusToStage(app.status),
      members_count: members > 0 ? members : 1,
      location: location || null,
      current_address: currentAddress || null,
      vulnerability_pct: vul.total,
      assigned_to_label: assignedName,
      family_head_name: head?.full_name || b?.full_name || null,
      family_head_cnic: head?.cnic || b?.cnic || null,
    };
  }

  async findAll(
    params: {
      search?: string;
      status?: string;
      /** Pipeline stage for data-entry board cards */
      stage?: string;
      requested_aid_type?: string;
      district?: string;
      assigned_to_user_id?: number | string;
      interacted_by_user_id?: number | string;
      date?: string;
      start_date?: string;
      end_date?: string;
      /**
       * approvals = verified & not rejected (CEO queue + decided non-rejects)
       * entry = Beneficiary Registration board (excludes drafts)
       * drafts = Drafts board (status = draft or incomplete_docs)
       * audit = Aid Audit Logs (all statuses; optional status/stage)
       */
      queue?: string;
      page?: number;
      pageSize?: number;
      sortField?: string;
      sortOrder?: string;
    },
    user?: User | null,
  ) {
    const page = Math.max(1, Number(params.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(params.pageSize) || 20));
    const qb = this.appRepo
      .createQueryBuilder("a")
      .leftJoinAndSelect("a.beneficiary", "beneficiary")
      .leftJoinAndSelect("a.writer", "writer")
      .leftJoinAndSelect("a.household", "household")
      .leftJoinAndSelect("household.head_person", "hh_head")
      .leftJoinAndSelect("a.assigned_to", "assigned_to")
      .leftJoinAndSelect("a.created_by", "created_by")
      .where("a.is_archived = :archived", { archived: false });

    const sortField = String(params.sortField || "created_at");
    const sortOrder =
      String(params.sortOrder || "DESC").toUpperCase() === "ASC" ? "ASC" : "DESC";
    const allowedSort = new Set([
      "created_at",
      "updated_at",
      "status",
      "application_no",
      "id",
      "verified_at",
    ]);
    const orderCol = allowedSort.has(sortField) ? sortField : "created_at";
    qb.orderBy(`a.${orderCol}`, sortOrder as "ASC" | "DESC")
      .skip((page - 1) * pageSize)
      .take(pageSize);

    this.applyListFilters(qb, params);
    const hideHealth = await this.programDepartmentHidesHealth(user);
    excludeHealthAidApplications(qb, "a", hideHealth);

    const isEntryBoard = params.queue === "entry";
    const isDraftsBoard = params.queue === "drafts";
    // Verification Process screen (no queue) — enforce aid_verification assignee scope
    const isVerificationBoard = !params.queue;
    const verificationScope = isVerificationBoard
      ? await this.resolveVerificationDataScope(user)
      : null;
    const includeHealthDoctorReview = isVerificationBoard
      ? await this.canReviewHealthDoctorCases(user)
      : false;
    if (isVerificationBoard) {
      this.applyVerificationAssigneeScope(
        qb,
        verificationScope,
        "aidVerifyScopeUserIds",
        includeHealthDoctorReview,
      );
      if (!includeHealthDoctorReview) {
        this.excludeHealthAssignmentSkipped(qb);
      }
    }

    if (params.queue === "approvals") {
      qb.andWhere("a.verified_at IS NOT NULL");
      qb.andWhere("a.status != :rejected", {
        rejected: AidApplicationStatus.REJECTED,
      });
      qb.andWhere("a.status NOT IN (:...hideDraftLike)", {
        hideDraftLike: [
          AidApplicationStatus.DRAFT,
          AidApplicationStatus.INCOMPLETE_DOCS,
        ],
      });
      if (params.status) {
        qb.andWhere("a.status = :status", { status: params.status });
      }
    } else if (params.queue === "audit") {
      if (params.stage) {
        this.applyStageFilter(qb, params.stage);
      } else if (params.status) {
        qb.andWhere("a.status = :status", { status: params.status });
      }
    } else if (isDraftsBoard) {
      // Drafts + Incomplete Docs. Health applications skip this board once submitted.
      qb.andWhere("a.status IN (:...draftLike)", {
        draftLike: [
          AidApplicationStatus.DRAFT,
          AidApplicationStatus.INCOMPLETE_DOCS,
        ],
      });
      qb.andWhere(
        "NOT (a.requested_aid_type = :healthDraftSkip AND a.submitted_at IS NOT NULL)",
        { healthDraftSkip: AidRequestType.HEALTH },
      );
    } else if (isEntryBoard) {
      // Registration board: live applications. Health incomplete docs stay here after direct intake.
      qb.andWhere(
        `(a.status NOT IN (:...hideDraftLike) OR (a.requested_aid_type = :healthEntry AND a.submitted_at IS NOT NULL AND a.status = :healthIncompleteDocs))`,
        {
          hideDraftLike: [
            AidApplicationStatus.DRAFT,
            AidApplicationStatus.INCOMPLETE_DOCS,
          ],
          healthEntry: AidRequestType.HEALTH,
          healthIncompleteDocs: AidApplicationStatus.INCOMPLETE_DOCS,
        },
      );
      if (params.stage) {
        this.applyStageFilter(qb, params.stage);
      } else if (params.status) {
        qb.andWhere("a.status = :status", { status: params.status });
      }
    } else if (params.stage) {
      this.applyStageFilter(qb, params.stage);
    } else if (params.status) {
      qb.andWhere("a.status = :status", { status: params.status });
    } else {
      // Verification Process default: hide registration drafts / incomplete docs
      qb.andWhere("a.status NOT IN (:...hideDraftLike)", {
        hideDraftLike: [
          AidApplicationStatus.DRAFT,
          AidApplicationStatus.INCOMPLETE_DOCS,
        ],
      });
    }

    const [rows, total] = await qb.getManyAndCount();

    const householdIds = [
      ...new Set(
        rows
          .map((r) => r.household_id)
          .filter((id): id is number => id != null && id > 0),
      ),
    ];
    const memberByHousehold = new Map<number, number>();
    if (householdIds.length) {
      const raw = await this.memberRepo
        .createQueryBuilder("m")
        .select("m.household_id", "household_id")
        .addSelect("COUNT(*)", "cnt")
        .where("m.household_id IN (:...ids)", { ids: householdIds })
        .andWhere("m.is_archived = :arch", { arch: false })
        .groupBy("m.household_id")
        .getRawMany();
      for (const row of raw) {
        memberByHousehold.set(
          Number(row.household_id),
          Number(row.cnt) || 0,
        );
      }
    }

    const kinshipHeads = await this.loadKinshipFamilyHeads(
      rows.map((r) => r.beneficiary_person_id).filter(Boolean),
    );

    const data = rows.map((app) => {
      const members =
        (app.household_id && memberByHousehold.get(app.household_id)) || 1;
      return this.summarizeListRow(app, members, kinshipHeads);
    });

    const stage_counts = await this.buildStageCounts(
      params,
      isVerificationBoard ? verificationScope : null,
      hideHealth,
      includeHealthDoctorReview,
    );

    const districtRows = await this.appRepo
      .createQueryBuilder("a")
      .innerJoin("a.beneficiary", "beneficiary")
      .select("DISTINCT beneficiary.district", "district")
      .where("a.is_archived = :archived", { archived: false })
      .andWhere("beneficiary.district IS NOT NULL")
      .andWhere("TRIM(beneficiary.district) != ''")
      .orderBy("beneficiary.district", "ASC")
      .getRawMany();
    const districts = districtRows
      .map((r) => String(r.district || "").trim())
      .filter(Boolean);

    return {
      data,
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      stage_counts,
      filter_options: { districts },
    };
  }

  async findOne(id: number, user?: User | null) {
    const app = await this.appRepo.findOne({
      where: { id, is_archived: false },
      relations: [
        "beneficiary",
        "writer",
        "household",
        "household.head_person",
        "assigned_to",
        "verified_by",
        "ceo_decided_by",
        "delivered_by",
        "leakage_override_by",
        "created_by",
      ],
    });
    if (!app) throw new NotFoundException(`Application #${id} not found`);
    if (
      (await this.programDepartmentHidesHealth(user)) &&
      isHealthAidApplication(app.requested_aid_type) &&
      !(await this.healthAppAssignedToProgramUser(app))
    ) {
      throw new NotFoundException(`Application #${id} not found`);
    }

    // Heal: MEAL Preview already locked but status not advanced to CEO.
    if (await this.advanceLockedMealToCeoIfNeeded(app, undefined, { via: "findOne_heal" })) {
      await this.appRepo.save(app);
    }
    // Heal: Preview CEO Recommendation still shows an older locked decision.
    if (this.syncPreviewApprovalWithCeoOutcome(app)) {
      await this.appRepo.save(app);
    }

    const attachments = await this.attachmentRepo.find({
      where: { application_id: id, is_archived: false },
      relations: ["uploaded_by"],
      order: { created_at: "DESC" },
    });
    const duplicate_flags = await this.buildDuplicateFlags(app);
    const aid_history = await this.buildAidHistory(app);

    let personDetail: Awaited<
      ReturnType<AidPeopleService["findOneDetailed"]>
    > | null = null;
    try {
      personDetail = await this.peopleService.findOneDetailed(
        app.beneficiary_person_id,
      );
    } catch {
      personDetail = null;
    }

    const investigation_items = buildInvestigationItems({
      beneficiary: personDetail?.person || app.beneficiary,
      writer: app.writer,
      writer_relation: app.writer_relation,
      family_tree: personDetail?.family_tree || null,
      family_counts: personDetail?.family_counts || null,
      households: personDetail?.households || null,
      request_summary: app.request_summary,
      requested_aid_type: app.requested_aid_type,
    });

    const vulnerability = this.buildVulnerabilityBundle(
      app,
      personDetail,
      (app.verification_checklist as Record<string, unknown>) || null,
      (app.investigation_recommendation as Record<string, unknown>) || null,
    );

    const beneficiary = await this.withResolvedPhoto(
      (personDetail?.person || (app as any).beneficiary) as AidPerson | null,
      attachments,
    );
    const writer = await this.withResolvedPhoto(
      (app as any).writer as AidPerson | null,
      attachments,
    );
    const journeyActors = await this.resolveJourneyActors(app);

    return {
      ...app,
      beneficiary,
      writer,
      created_by: this.pickAuditActor((app as any).created_by),
      verified_by: this.pickAuditActor((app as any).verified_by),
      manager_forwarded_by: journeyActors.manager_forwarded_by,
      meal_forwarded_by: journeyActors.meal_forwarded_by,
      ceo_decided_by: journeyActors.ceo_decided_by,
      attachments,
      duplicate_flags,
      aid_history,
      investigation_items,
      vulnerability,
      /** Embedded for edit hydrate — avoids a second people call that can empty the tree. */
      family_tree: personDetail?.family_tree || null,
      family_counts: personDetail?.family_counts || null,
      kinship: personDetail?.kinship || null,
      /** @deprecated use investigation_items */
      verification_checklist_items: investigation_items,
    };
  }

  /** Prefer person.photo_url; else latest PROFILE attachment (person or app). */
  private async withResolvedPhoto(
    person: AidPerson | null | undefined,
    appAttachments: AidAttachment[] = [],
  ): Promise<AidPerson | null | undefined> {
    if (!person?.id) return person;
    if (person.photo_url) return person;

    const fromApp = appAttachments.find(
      (a) =>
        a.context === AidAttachmentContext.PROFILE &&
        !!a.file_url &&
        (!a.person_id || Number(a.person_id) === Number(person.id)),
    );
    if (fromApp?.file_url) {
      return Object.assign(person, {
        photo_url: fromApp.file_url,
        photo_name: person.photo_name || fromApp.file_name,
      });
    }

    const fromPerson = await this.attachmentRepo.findOne({
      where: {
        person_id: person.id,
        context: AidAttachmentContext.PROFILE,
        is_archived: false,
      },
      order: { created_at: "DESC" },
    });
    if (fromPerson?.file_url) {
      return Object.assign(person, {
        photo_url: fromPerson.file_url,
        photo_name: person.photo_name || fromPerson.file_name,
      });
    }
    return person;
  }

  private buildVulnerabilityInputs(
    app: AidApplication,
    personDetail: Awaited<ReturnType<AidPeopleService["findOneDetailed"]>> | null,
  ): VulnerabilityInputs {
    const beneficiary = personDetail?.person || (app as any).beneficiary;
    const writer = (app as any).writer;
    const households = personDetail?.households || [];
    const familyTree = personDetail?.family_tree || {};
    const familyCounts = (personDetail?.family_counts || {}) as Record<
      string,
      number
    >;

    let head =
      households
        .flatMap((h: any) => h.members || [])
        .find(
          (m: any) =>
            String(m.role_in_household || "").toLowerCase() === "head" &&
            m.person,
        )?.person || null;
    if (!head) {
      head = households.find((h: any) => h.head_person)?.head_person || null;
    }
    if (!head) {
      head = (familyTree as any)?.parents?.[0]?.person || null;
    }
    if (
      !head &&
      writer &&
      String(app.writer_relation || "").toLowerCase() !== "self"
    ) {
      head = writer;
    }
    const scorePerson = head || beneficiary;

    let members = 0;
    const memberIds = new Set<number>();
    for (const hh of households as any[]) {
      for (const m of hh.members || []) {
        if (m.person?.id) memberIds.add(m.person.id);
      }
    }
    if (memberIds.size) members = memberIds.size;
    else {
      members = Number(familyCounts.total_linked || 0) + (beneficiary ? 1 : 0);
    }
    if (members < 1) members = 1;

    let earners = 0;
    const peoplePool: any[] = [];
    if (scorePerson) peoplePool.push(scorePerson);
    if (beneficiary && beneficiary.id !== scorePerson?.id) {
      peoplePool.push(beneficiary);
    }
    for (const hh of households as any[]) {
      for (const m of hh.members || []) {
        if (m.person) peoplePool.push(m.person);
      }
    }
    const seen = new Set<number>();
    for (const p of peoplePool) {
      if (!p?.id || seen.has(p.id)) continue;
      seen.add(p.id);
      const income = Number(p.monthly_income);
      if ((Number.isFinite(income) && income > 0) || p.occupation) {
        earners += 1;
      }
    }
    if (earners === 0 && Number(scorePerson?.monthly_income) > 0) earners = 1;

    let disability_count = 0;
    for (const p of peoplePool) {
      if (!p?.id || !p.has_disability) continue;
      disability_count += 1;
    }
    if (!disability_count && beneficiary?.has_disability) disability_count = 1;

    const cats = [
      scorePerson?.vulnerability,
      beneficiary?.vulnerability,
    ].filter(Boolean) as string[];

    return {
      monthly_household_income: Number(scorePerson?.monthly_income) || null,
      household_members: members,
      earners,
      vulnerability_categories: cats,
      resident_type: scorePerson?.resident_type || beneficiary?.resident_type,
      house_structure: null,
      has_land: !!(scorePerson?.has_land || beneficiary?.has_land),
      property_type:
        scorePerson?.property_type || beneficiary?.property_type || null,
      house_area_marla:
        Number(scorePerson?.house_area_marla ?? beneficiary?.house_area_marla) ||
        null,
      has_livestock: !!(
        scorePerson?.has_livestock || beneficiary?.has_livestock
      ),
      livestock_entries:
        (scorePerson?.livestock_entries as any) ||
        (beneficiary?.livestock_entries as any) ||
        null,
      has_vehicle: !!(scorePerson?.has_vehicle || beneficiary?.has_vehicle),
      vehicle_type:
        scorePerson?.vehicle_type || beneficiary?.vehicle_type || null,
      disability_count,
      bisp_status: beneficiary?.bisp_status || scorePerson?.bisp_status || null,
      requested_aid_type: app.requested_aid_type,
    };
  }

  private buildVulnerabilityBundle(
    app: AidApplication,
    personDetail: Awaited<ReturnType<AidPeopleService["findOneDetailed"]>> | null,
    checklist: Record<string, unknown> | null,
    recommendation: Record<string, unknown> | null,
  ) {
    const declaredInputs = this.buildVulnerabilityInputs(app, personDetail);
    const declared = computeVulnerabilityScore(declaredInputs);

    const afterInputs: VulnerabilityInputs = { ...declaredInputs };
    const incomeEntry = checklist
      ? normalizeInvestigationEntry(checklist.monthly_household_income)
      : null;
    if (incomeEntry?.status === "mismatch") {
      const fromNote = extractAmountFromNote(incomeEntry.note);
      const fromRec = Number(recommendation?.found_monthly_income);
      const bump =
        (Number.isFinite(fromRec) && fromRec > 0 ? fromRec : null) ?? fromNote;
      if (bump != null && afterInputs.monthly_household_income != null) {
        // If note looks like "extra" earnings, add; else treat as found total when larger
        const note = String(incomeEntry.note || "").toLowerCase();
        if (note.includes("more") || note.includes("extra") || note.includes("also")) {
          afterInputs.monthly_household_income += bump;
        } else {
          afterInputs.monthly_household_income = Math.max(
            afterInputs.monthly_household_income,
            bump,
          );
        }
      }
    }

    const vehicleEntry = checklist
      ? normalizeInvestigationEntry(checklist.vehicle)
      : null;
    if (
      vehicleEntry &&
      (vehicleEntry.status === "verified" || vehicleEntry.status === "mismatch")
    ) {
      const note = String(vehicleEntry.note || "").toLowerCase();
      if (
        note.includes("motorcycle") ||
        note.includes("bike") ||
        note.includes("rickshaw") ||
        afterInputs.has_vehicle
      ) {
        afterInputs.has_vehicle = true;
        if (!afterInputs.vehicle_type) {
          afterInputs.vehicle_type = note.includes("rickshaw")
            ? "rickshaw"
            : "motorcycle";
        }
      }
    }

    if (
      recommendation?.found_monthly_income != null &&
      Number(recommendation.found_monthly_income) > 0
    ) {
      afterInputs.monthly_household_income = Number(
        recommendation.found_monthly_income,
      );
    }

    const after_visit = computeVulnerabilityScore(afterInputs);
    const deltas = vulnerabilityDeltas(declared, after_visit);

    return {
      declared,
      after_visit,
      deltas,
    };
  }

  private normalizePhone(phone?: string | null): string | null {
    if (!phone) return null;
    const digits = String(phone).replace(/\D/g, "");
    return digits.length >= 7 ? digits : null;
  }

  private normalizeAddress(address?: string | null): string | null {
    if (!address) return null;
    const cleaned = String(address).trim().toLowerCase().replace(/\s+/g, " ");
    return cleaned.length >= 8 ? cleaned : null;
  }

  private async buildDuplicateFlags(app: AidApplication) {
    const beneficiary =
      app.beneficiary ||
      (await this.peopleService.findOne(app.beneficiary_person_id));

    const phone = this.normalizePhone(beneficiary.phone);
    const address = this.normalizeAddress(beneficiary.address);
    const cnic = beneficiary.cnic ? String(beneficiary.cnic).replace(/\D/g, "") : null;

    const phone_matches: AidPerson[] = [];
    const address_matches: AidPerson[] = [];
    const cnic_matches: AidPerson[] = [];

    if (phone) {
      const rows = await this.personRepo
        .createQueryBuilder("p")
        .where("p.is_archived = false")
        .andWhere("p.id != :id", { id: beneficiary.id })
        .andWhere(
          "regexp_replace(COALESCE(p.phone, ''), '[^0-9]', '', 'g') = :phone",
          { phone },
        )
        .take(20)
        .getMany();
      phone_matches.push(...rows);
    }

    if (cnic) {
      const rows = await this.personRepo
        .createQueryBuilder("p")
        .where("p.is_archived = false")
        .andWhere("p.id != :id", { id: beneficiary.id })
        .andWhere(
          "REPLACE(REPLACE(COALESCE(p.cnic, ''), '-', ''), ' ', '') = :cnic",
          { cnic },
        )
        .take(20)
        .getMany();
      cnic_matches.push(...rows);
    }

    if (address) {
      const rows = await this.personRepo
        .createQueryBuilder("p")
        .where("p.is_archived = false")
        .andWhere("p.id != :id", { id: beneficiary.id })
        .andWhere("p.address IS NOT NULL")
        .andWhere(
          "LOWER(REGEXP_REPLACE(p.address, '\\s+', ' ', 'g')) LIKE :addr",
          { addr: `%${address.slice(0, 40)}%` },
        )
        .take(20)
        .getMany();
      address_matches.push(...rows);
    }

    const relatedPersonIds = new Set<number>([
      beneficiary.id,
      ...phone_matches.map((p) => p.id),
      ...address_matches.map((p) => p.id),
      ...cnic_matches.map((p) => p.id),
    ]);

    const prior_applications = await this.appRepo
      .createQueryBuilder("a")
      .leftJoinAndSelect("a.beneficiary", "beneficiary")
      .where("a.is_archived = false")
      .andWhere("a.id != :appId", { appId: app.id })
      .andWhere("a.beneficiary_person_id IN (:...pids)", {
        pids: [...relatedPersonIds],
      })
      .orderBy("a.created_at", "DESC")
      .take(30)
      .getMany();

    const has_flags =
      phone_matches.length > 0 ||
      address_matches.length > 0 ||
      cnic_matches.length > 0 ||
      prior_applications.length > 0;

    return {
      has_flags,
      phone_matches: phone_matches.map((p) => ({
        id: p.id,
        full_name: p.full_name,
        cnic: p.cnic,
        phone: p.phone,
        address: p.address,
        city: p.city,
        match_on: "phone",
      })),
      cnic_matches: cnic_matches.map((p) => ({
        id: p.id,
        full_name: p.full_name,
        cnic: p.cnic,
        phone: p.phone,
        address: p.address,
        city: p.city,
        match_on: "cnic",
      })),
      address_matches: address_matches.map((p) => ({
        id: p.id,
        full_name: p.full_name,
        cnic: p.cnic,
        phone: p.phone,
        address: p.address,
        city: p.city,
        match_on: "address",
      })),
      prior_applications: prior_applications.map((a) => ({
        id: a.id,
        application_no: a.application_no,
        status: a.status,
        requested_aid_type: a.requested_aid_type,
        beneficiary_person_id: a.beneficiary_person_id,
        beneficiary_name: a.beneficiary?.full_name || null,
        submitted_at: a.submitted_at,
      })),
    };
  }

  private successReferenceDate(a: AidApplication): Date {
    if (a.delivered_at) return new Date(a.delivered_at);
    if (a.ceo_decided_at) return new Date(a.ceo_decided_at);
    if (a.verified_at) return new Date(a.verified_at);
    if (a.submitted_at) return new Date(a.submitted_at);
    return a.created_at ? new Date(a.created_at) : new Date();
  }

  private mapHistoryRow(a: AidApplication, scope: "person" | "household") {
    return {
      id: a.id,
      application_no: a.application_no,
      status: a.status,
      requested_aid_type: a.requested_aid_type,
      beneficiary_person_id: a.beneficiary_person_id,
      beneficiary_name: a.beneficiary?.full_name || null,
      household_id: a.household_id,
      reference_at: this.successReferenceDate(a).toISOString(),
      scope,
    };
  }

  private async resolveHouseholdPersonIds(
    beneficiaryId: number,
    householdId?: number | null,
  ): Promise<number[]> {
    const ids = new Set<number>([beneficiaryId]);
    const memberships = await this.memberRepo.find({
      where: { person_id: beneficiaryId, is_archived: false },
    });
    const householdIds = new Set<number>(
      memberships.map((m) => m.household_id).filter(Boolean),
    );
    if (householdId) householdIds.add(householdId);

    for (const hid of householdIds) {
      const mates = await this.memberRepo.find({
        where: { household_id: hid, is_archived: false },
      });
      for (const m of mates) ids.add(m.person_id);
    }
    return [...ids];
  }

  private async buildAidHistory(app: AidApplication) {
    const beneficiaryId = app.beneficiary_person_id;
    const householdPersonIds = await this.resolveHouseholdPersonIds(
      beneficiaryId,
      app.household_id,
    );

    const successApps = await this.appRepo
      .createQueryBuilder("a")
      .leftJoinAndSelect("a.beneficiary", "beneficiary")
      .where("a.is_archived = false")
      .andWhere("a.id != :appId", { appId: app.id })
      .andWhere("a.status IN (:...statuses)", { statuses: AID_SUCCESS_STATUSES })
      .andWhere("a.beneficiary_person_id IN (:...pids)", {
        pids: householdPersonIds,
      })
      .orderBy("a.created_at", "DESC")
      .take(50)
      .getMany();

    const person_successful = successApps
      .filter((a) => a.beneficiary_person_id === beneficiaryId)
      .map((a) => this.mapHistoryRow(a, "person"));

    const household_successful = successApps
      .filter((a) => a.beneficiary_person_id !== beneficiaryId)
      .map((a) => this.mapHistoryRow(a, "household"));

    const year = new Date().getFullYear();
    const yearStart = new Date(`${year}-01-01T00:00:00.000Z`);

    const thisYearHits = successApps.filter(
      (a) => this.successReferenceDate(a) >= yearStart,
    );

    const already_received_this_year_person = thisYearHits.some(
      (a) => a.beneficiary_person_id === beneficiaryId,
    );
    const already_received_this_year_household = thisYearHits.length > 0;

    let lastSuccess: AidApplication | null = null;
    for (const a of successApps) {
      if (!lastSuccess) {
        lastSuccess = a;
        continue;
      }
      if (this.successReferenceDate(a) > this.successReferenceDate(lastSuccess)) {
        lastSuccess = a;
      }
    }

    let days_since_last_success: number | null = null;
    let cooldown_ends_at: string | null = null;
    let within_cooldown = false;
    if (lastSuccess) {
      const ref = this.successReferenceDate(lastSuccess);
      const ms = Date.now() - ref.getTime();
      days_since_last_success = Math.floor(ms / (24 * 60 * 60 * 1000));
      const ends = new Date(ref);
      ends.setDate(ends.getDate() + AID_COOLDOWN_DAYS);
      cooldown_ends_at = ends.toISOString();
      within_cooldown = days_since_last_success < AID_COOLDOWN_DAYS;
    }

    const already_received_this_year = already_received_this_year_household;
    const requires_override =
      already_received_this_year || within_cooldown;
    const override_recorded = !!(
      app.leakage_override_reason &&
      String(app.leakage_override_reason).trim().length >= 5
    );

    const reasons: string[] = [];
    if (already_received_this_year_person) {
      reasons.push("Beneficiary already received successful aid this calendar year");
    } else if (already_received_this_year_household) {
      reasons.push(
        "A household member already received successful aid this calendar year",
      );
    }
    if (within_cooldown && lastSuccess) {
      reasons.push(
        `Within ${AID_COOLDOWN_DAYS}-day cooldown since ${lastSuccess.application_no} (${days_since_last_success} days ago)`,
      );
    }

    return {
      cooldown_days: AID_COOLDOWN_DAYS,
      calendar_year: year,
      already_received_this_year,
      already_received_this_year_person,
      already_received_this_year_household,
      within_cooldown,
      days_since_last_success,
      cooldown_ends_at,
      requires_override,
      override_recorded,
      reasons,
      person_successful,
      household_successful,
      household_person_ids: householdPersonIds,
    };
  }

  private async assertLeakageOverrideAllowed(
    app: AidApplication,
    overrideReason?: string | null,
    user?: User,
  ) {
    const history = await this.buildAidHistory(app);
    if (!history.requires_override) {
      return history;
    }
    if (history.override_recorded) {
      return history;
    }
    const reason = String(overrideReason || "").trim();
    if (reason.length < 5) {
      throw new BadRequestException(
        `Leakage override required: ${history.reasons.join("; ")}. Provide leakage_override_reason (min 5 chars).`,
      );
    }
    app.leakage_override_reason = reason;
    app.leakage_override_at = new Date();
    app.leakage_override_by_id = user?.id ?? null;
    return history;
  }

  private async buildInvestigationForApp(app: AidApplication) {
    let personDetail: Awaited<
      ReturnType<AidPeopleService["findOneDetailed"]>
    > | null = null;
    try {
      personDetail = await this.peopleService.findOneDetailed(
        app.beneficiary_person_id,
      );
    } catch {
      personDetail = null;
    }
    return buildInvestigationItems({
      beneficiary: personDetail?.person || (app as any).beneficiary,
      writer: (app as any).writer,
      writer_relation: app.writer_relation,
      family_tree: personDetail?.family_tree || null,
      family_counts: personDetail?.family_counts || null,
      households: personDetail?.households || null,
      request_summary: app.request_summary,
      requested_aid_type: app.requested_aid_type,
    });
  }

  async update(id: number, dto: UpdateAidApplicationDto, user?: User) {
    const app = await this.appRepo.findOne({ where: { id, is_archived: false } });
    if (!app) throw new NotFoundException(`Application #${id} not found`);
    if (app.ceo_approval_status === AidCeoApprovalStatus.REJECTED) {
      throw new BadRequestException(
        "Application was rejected by CEO and recommendation is locked",
      );
    }
    const programManagerReopeningRejected =
      app.status === AidApplicationStatus.REJECTED &&
      dto.investigation_recommendation !== undefined &&
      (await this.isProgramDepartmentManager(user));
    if (app.status === AidApplicationStatus.DELIVERED) {
      throw new BadRequestException("Cannot edit a closed application");
    }
    if (
      app.status === AidApplicationStatus.REJECTED &&
      !programManagerReopeningRejected
    ) {
      throw new BadRequestException("Cannot edit a closed application");
    }

    const beforeSnapshot: Record<string, unknown> = {
      status: app.status,
      title: app.title,
      request_summary: app.request_summary,
      case_source: app.case_source,
      requested_aid_type: app.requested_aid_type,
      aid_program: app.aid_program,
      expected_amount: app.expected_amount,
      expected_amount_max: app.expected_amount_max,
      assigned_to_user_id: app.assigned_to_user_id,
      writer_person_id: app.writer_person_id,
      writer_relation: app.writer_relation,
      verification_notes: app.verification_notes,
      rejection_reason: app.rejection_reason,
      leakage_override_reason: app.leakage_override_reason,
      household_id: app.household_id,
      verification_checklist: app.verification_checklist
        ? JSON.parse(JSON.stringify(app.verification_checklist))
        : null,
      investigation_recommendation: app.investigation_recommendation
        ? JSON.parse(JSON.stringify(app.investigation_recommendation))
        : null,
      meal_review: app.meal_review
        ? JSON.parse(JSON.stringify(app.meal_review))
        : null,
    };

    if (dto.verification_checklist !== undefined) {
      if (programManagerReopeningRejected) {
        // Checklist edits not allowed while reopening a rejected case — recommendation only.
        throw new BadRequestException(
          "Reopen rejected applications by updating recommendation only",
        );
      }
      await this.assertCanPerformInvestigation(app, user);
    } else if (dto.investigation_recommendation !== undefined) {
      // Manager / CEO may edit recommendation from listing popup without being assignee
      if (programManagerReopeningRejected) {
        /* Program manager overrides investigator reject (old flow) */
      } else if (
        app.status === AidApplicationStatus.MANAGER_REVIEW ||
        app.status === AidApplicationStatus.VERIFICATION_COMPLETED ||
        app.status === AidApplicationStatus.DOCTOR_REVIEW_REQUIRED ||
        (app.status === AidApplicationStatus.SUBMITTED &&
          isHealthAssignmentSkipped(app.verification_checklist))
      ) {
        if (await this.isProgramDepartmentManager(user)) {
          /* Program manager recommendation after field process */
        } else if (
          isHealthAssignmentSkipped(app.verification_checklist) &&
          (await this.isHealthDepartmentManager(user))
        ) {
          /* Health manager recommendation when verification was skipped */
        } else {
          await this.assertCanAssignApplication(user);
        }
      } else if (app.status === AidApplicationStatus.CEO_APPROVAL_REQUIRED) {
        await this.assertCanCeoEditRecommendation(user);
      } else {
        await this.assertCanPerformInvestigation(app, user);
      }
    }

    if (dto.beneficiary && app.beneficiary_person_id) {
      await this.peopleService.update(
        app.beneficiary_person_id,
        dto.beneficiary as any,
        user,
      );
    }

    if (dto.writer_person_id !== undefined) {
      const wid = Number(dto.writer_person_id);
      if (!Number.isFinite(wid) || wid <= 0) {
        throw new BadRequestException("writer_person_id is invalid");
      }
      await this.peopleService.findOne(wid);
      app.writer_person_id = wid;
    }

    if (dto.writer) {
      const writerId = app.writer_person_id || app.beneficiary_person_id;
      if (writerId) {
        await this.peopleService.update(writerId, dto.writer as any, user);
      }
    }

    if (dto.household_id !== undefined) app.household_id = dto.household_id;
    if (dto.writer_relation !== undefined) app.writer_relation = dto.writer_relation;
    if (dto.title !== undefined) app.title = dto.title?.trim() || null;
    if (dto.request_summary !== undefined) {
      app.request_summary = dto.request_summary?.trim() || null;
    }
    if (dto.case_source !== undefined) {
      app.case_source = dto.case_source || null;
    }
    if (dto.requested_aid_type !== undefined) {
      const prevType = app.requested_aid_type;
      app.requested_aid_type = dto.requested_aid_type;
      // Only clear other program JSON when the type actually changes
      if (prevType !== dto.requested_aid_type) {
        if (dto.requested_aid_type !== AidRequestType.EDUCATION) {
          app.education_details = null;
        }
        if (dto.requested_aid_type !== AidRequestType.HEALTH) {
          app.health_details = null;
        }
        if (dto.requested_aid_type !== AidRequestType.RATION) {
          app.ration_details = null;
        }
        const nextProgram =
          dto.aid_program !== undefined
            ? dto.aid_program?.trim() || null
            : app.aid_program;
        if (!isMarriageGiftApp(dto.requested_aid_type, nextProgram)) {
          app.marriage_gift_details = null;
        }
        if (!isFinancialAssistanceApp(dto.requested_aid_type, nextProgram)) {
          app.financial_assistance_details = null;
        }
        if (dto.requested_aid_type !== AidRequestType.CLEAN_WATER) {
          app.clean_water_details = null;
        }
      }
    }
    if (dto.aid_program !== undefined) {
      const nextProgram = dto.aid_program?.trim() || null;
      const nextType = dto.requested_aid_type ?? app.requested_aid_type;
      app.aid_program = nextProgram;
      if (
        app.marriage_gift_details &&
        !isMarriageGiftApp(nextType, nextProgram)
      ) {
        app.marriage_gift_details = null;
      }
      if (
        app.financial_assistance_details &&
        !isFinancialAssistanceApp(nextType, nextProgram)
      ) {
        app.financial_assistance_details = null;
      }
    }
    if (dto.expected_amount !== undefined) {
      app.expected_amount =
        dto.expected_amount != null &&
        Number.isFinite(Number(dto.expected_amount))
          ? String(dto.expected_amount)
          : null;
    }
    if (dto.expected_amount_max !== undefined) {
      app.expected_amount_max =
        dto.expected_amount_max != null &&
        Number.isFinite(Number(dto.expected_amount_max))
          ? String(dto.expected_amount_max)
          : null;
    }
    if (dto.education_details !== undefined) {
      app.education_details =
        (dto.requested_aid_type ?? app.requested_aid_type) ===
        AidRequestType.EDUCATION
          ? dto.education_details
          : null;
    }
    if (dto.health_details !== undefined) {
      app.health_details =
        (dto.requested_aid_type ?? app.requested_aid_type) ===
        AidRequestType.HEALTH
          ? dto.health_details
          : null;
    }
    if (dto.ration_details !== undefined) {
      app.ration_details =
        (dto.requested_aid_type ?? app.requested_aid_type) ===
        AidRequestType.RATION
          ? dto.ration_details
          : null;
    }
    if (dto.marriage_gift_details !== undefined) {
      const nextType = dto.requested_aid_type ?? app.requested_aid_type;
      const nextProgram =
        dto.aid_program !== undefined
          ? dto.aid_program?.trim() || null
          : app.aid_program;
      app.marriage_gift_details = isMarriageGiftApp(nextType, nextProgram)
        ? dto.marriage_gift_details
        : null;
    }
    if (dto.financial_assistance_details !== undefined) {
      const nextType = dto.requested_aid_type ?? app.requested_aid_type;
      const nextProgram =
        dto.aid_program !== undefined
          ? dto.aid_program?.trim() || null
          : app.aid_program;
      app.financial_assistance_details = isFinancialAssistanceApp(
        nextType,
        nextProgram,
      )
        ? dto.financial_assistance_details
        : null;
    }
    if (dto.clean_water_details !== undefined) {
      app.clean_water_details =
        (dto.requested_aid_type ?? app.requested_aid_type) ===
        AidRequestType.CLEAN_WATER
          ? dto.clean_water_details
          : null;
    }
    if (dto.zakat_permission !== undefined) {
      app.zakat_permission = dto.zakat_permission;
    }
    if (dto.consent_form !== undefined) {
      app.consent_form = dto.consent_form;
    }
    if (dto.missing_documents !== undefined) {
      this.applyMissingDocumentsToApp(app, dto.missing_documents);
    }
    if (
      dto.assigned_to_user_id !== undefined &&
      app.status !== AidApplicationStatus.DRAFT
    ) {
      const prev = Number(app.assigned_to_user_id) || 0;
      const next = Number(dto.assigned_to_user_id) || 0;
      if (prev !== next) {
        await this.assertCanAssignApplication(user);
      }
      // Draft assignment is only set via approve-draft
      app.assigned_to_user_id = dto.assigned_to_user_id;
    }
    if (dto.verification_notes !== undefined) {
      app.verification_notes = dto.verification_notes?.trim() || null;
    }
    if (dto.verification_checklist !== undefined) {
      app.verification_checklist =
        dto.verification_checklist &&
        typeof dto.verification_checklist === "object"
          ? dto.verification_checklist
          : null;
    }
    if (dto.meal_review !== undefined) {
      await this.assertCanEditMeal(user);
    app.meal_review = this.stampMealReviewActor(
      this.normalizeMealReview(
        dto.meal_review as Record<string, unknown> | null,
        (app.meal_review as Record<string, unknown> | null) || null,
        { allowUnlock: await this.userIsSuperAdmin(user) },
      ),
      (app.meal_review as Record<string, unknown> | null) || null,
      user,
    );
    }

    if (dto.investigation_recommendation !== undefined) {
      if (
        dto.investigation_recommendation &&
        typeof dto.investigation_recommendation === "object"
      ) {
        const prev = (app.investigation_recommendation ||
          {}) as Record<string, unknown>;
        const incoming = dto.investigation_recommendation as Record<
          string,
          unknown
        >;
        const recNorm = this.assertRecommendationValid(
          dto.investigation_recommendation as unknown as InvestigationRecommendationDto,
          "Recommendation",
        );
        // Progress saves often omit ration_options — never wipe prior manager/CEO picks
        const prevRation = Array.isArray(prev.ration_options)
          ? prev.ration_options
          : [];
        const ration_options = Object.prototype.hasOwnProperty.call(
          incoming,
          "ration_options",
        )
          ? recNorm.ration_options
          : prevRation.length
            ? prevRation
            : recNorm.ration_options;
        const nextCore: Record<string, unknown> = {
          decision: recNorm.decision,
          amount: recNorm.amount,
          period_months: recNorm.period_months,
          remarks: recNorm.remarks,
          found_monthly_income: recNorm.found_monthly_income,
          ration_options,
          updated_at: new Date().toISOString(),
          updated_by_id: user?.id ?? null,
          ...(programManagerReopeningRejected
            ? {
                manager_override: true,
                reopened_from_rejected_at: new Date().toISOString(),
                reopened_from_rejected_by_id: user?.id ?? null,
              }
            : {}),
        };
        // At CEO queue: keep manager snapshot. Otherwise refresh manager recommendation.
        if (app.status === AidApplicationStatus.CEO_APPROVAL_REQUIRED) {
          app.investigation_recommendation =
            this.withPreservedManagerRecommendation(prev, {
              ...nextCore,
              ceo_edited_at: new Date().toISOString(),
              ceo_edited_by_id: user?.id ?? null,
            });
        } else {
          app.investigation_recommendation = {
            ...prev,
            ...nextCore,
            manager_recommendation: {
              decision: recNorm.decision,
              amount: recNorm.amount,
              period_months: recNorm.period_months,
              remarks: recNorm.remarks,
              found_monthly_income: recNorm.found_monthly_income,
              ration_options,
            },
          };
        }
      } else {
        app.investigation_recommendation = null;
      }
      // Old-flow investigator Reject closed the case — manager edit reopens pipeline.
      if (programManagerReopeningRejected) {
        app.status = AidApplicationStatus.MANAGER_REVIEW;
        app.rejection_reason = null;
      }
    }
    if (app.status === AidApplicationStatus.SUBMITTED) {
      app.status = AidApplicationStatus.UNDER_REVIEW;
    }
    app.updated_by = user || null;
    await this.appRepo.save(app);

    const beneficiaryId = app.beneficiary_person_id;
    for (const fm of dto.family_members || []) {
      if (!fm?.relation_type || !beneficiaryId) continue;
      const hasPerson =
        fm.existing_person_id ||
        (fm.person && String(fm.person.full_name || "").trim());
      if (!hasPerson) continue;
      try {
        if (fm.existing_person_id && fm.person) {
          await this.peopleService.update(
            Number(fm.existing_person_id),
            fm.person as any,
            user,
          );
        }
        await this.peopleService.addFamilyMember(beneficiaryId, fm, user);
      } catch (err) {
        if (err instanceof ConflictException) continue;
        throw err;
      }
    }

    const afterSnapshot: Record<string, unknown> = {
      status: app.status,
      title: app.title,
      request_summary: app.request_summary,
      case_source: app.case_source,
      requested_aid_type: app.requested_aid_type,
      aid_program: app.aid_program,
      expected_amount: app.expected_amount,
      expected_amount_max: app.expected_amount_max,
      assigned_to_user_id: app.assigned_to_user_id,
      writer_person_id: app.writer_person_id,
      writer_relation: app.writer_relation,
      verification_notes: app.verification_notes,
      rejection_reason: app.rejection_reason,
      leakage_override_reason: app.leakage_override_reason,
      household_id: app.household_id,
    };
    const fieldChanges = buildAidFieldChanges(beforeSnapshot, afterSnapshot);
    const checklistChanges = buildChecklistStatusChanges(
      beforeSnapshot.verification_checklist as Record<string, unknown> | null,
      (app.verification_checklist as Record<string, unknown> | null) || null,
    );
    const recChanges = buildJsonObjectChanges(
      "recommendation",
      beforeSnapshot.investigation_recommendation as
        | Record<string, unknown>
        | null,
      (app.investigation_recommendation as Record<string, unknown> | null) ||
        null,
      ["decision", "amount", "period_months", "remarks", "ration_options"],
    );
    const mealChanges = buildJsonObjectChanges(
      "meal_review",
      beforeSnapshot.meal_review as Record<string, unknown> | null,
      (app.meal_review as Record<string, unknown> | null) || null,
      [
        "verification_status",
        "recommendation_status",
        "remarks",
        "locked",
      ],
    );
    const allChanges = [
      ...fieldChanges,
      ...checklistChanges,
      ...recChanges,
      ...mealChanges,
    ];
    if (allChanges.length) {
      const statusOnly =
        allChanges.length === 1 && allChanges[0].field === "status";
      const assigneeOnly =
        allChanges.length === 1 &&
        allChanges[0].field === "assigned_to_user_id";
      await this.safeAudit({
        app,
        action: statusOnly
          ? AID_AUDIT_ACTIONS.STATUS_CHANGED
          : assigneeOnly
            ? AID_AUDIT_ACTIONS.ASSIGNEE_CHANGED
            : AID_AUDIT_ACTIONS.UPDATED,
        user,
        changes: allChanges,
      });
    }

    return this.findOne(id);
  }

  /**
   * When MEAL Preview is locked but status is still meal_approval_required,
   * advance to CEO (heals stuck apps and completes Preview lock flow).
   */
  private async advanceLockedMealToCeoIfNeeded(
    app: AidApplication,
    user?: User,
    opts: { via?: string; audit?: boolean } = {},
  ): Promise<boolean> {
    const meal = (app.meal_review as Record<string, unknown> | null) || null;
    if (
      meal?.locked !== true ||
      app.status !== AidApplicationStatus.MEAL_APPROVAL_REQUIRED
    ) {
      return false;
    }
    const prevStatus = app.status;
    app.status = AidApplicationStatus.CEO_APPROVAL_REQUIRED;
    app.ceo_approval_status = AidCeoApprovalStatus.PENDING;
    const prevRec =
      (app.investigation_recommendation || {}) as Record<string, unknown>;
    app.investigation_recommendation = {
      ...prevRec,
      meal_forwarded_at:
        prevRec.meal_forwarded_at || new Date().toISOString(),
      meal_forwarded_by_id:
        prevRec.meal_forwarded_by_id ??
        meal.locked_by_id ??
        meal.updated_by_id ??
        user?.id ??
        null,
      submitted_by_role: "meal",
    };
    if (opts.audit !== false) {
      await this.safeAudit({
        app,
        action: AID_AUDIT_ACTIONS.MEAL_FORWARDED,
        user,
        changes: buildAidStatusChange(prevStatus, app.status),
        metadata: {
          meal_forwarded: true,
          via: opts.via || "meal_locked",
        },
      });
    }
    return true;
  }

  /** Save MEAL review from Preview tab (requires meal_edit). */
  async updateMealReview(
    id: number,
    dto: UpdateMealReviewDto,
    user?: User,
  ) {
    const app = await this.appRepo.findOne({
      where: { id, is_archived: false },
    });
    if (!app) throw new NotFoundException(`Application #${id} not found`);
    await this.assertCanEditMeal(user);
    const before = (app.meal_review as Record<string, unknown> | null) || null;
    const allowUnlock = await this.userIsSuperAdmin(user);
    app.meal_review = this.stampMealReviewActor(
      this.normalizeMealReview(
        dto as unknown as Record<string, unknown>,
        before,
        { allowUnlock },
      ),
      before,
      user,
    );
    app.updated_by = user || null;

    const prevStatus = app.status;
    const advancedToCeo = await this.advanceLockedMealToCeoIfNeeded(app, user, {
      via: "preview_lock",
      audit: false,
    });

    await this.appRepo.save(app);
    const mealChanges = buildJsonObjectChanges(
      "meal_review",
      before,
      (app.meal_review as Record<string, unknown> | null) || null,
      [
        "verification_status",
        "recommendation_status",
        "remarks",
        "locked",
        "locked_at",
      ],
    );
    await this.safeAudit({
      app,
      action: advancedToCeo
        ? AID_AUDIT_ACTIONS.MEAL_FORWARDED
        : AID_AUDIT_ACTIONS.MEAL_UPDATED,
      user,
      changes: [
        ...(mealChanges.length
          ? mealChanges
          : [
              {
                field: "meal_review",
                old_value: serializeAidAuditValue(before),
                new_value: serializeAidAuditValue(app.meal_review),
              },
            ]),
        ...(advancedToCeo
          ? buildAidStatusChange(prevStatus, app.status)
          : []),
      ],
      metadata: advancedToCeo
        ? { meal_forwarded: true, via: "preview_lock" }
        : undefined,
    });
    return this.findOne(id);
  }

  /** Save Approval block on Preview tab (requires ceo_approve). */
  async updatePreviewApproval(
    id: number,
    dto: UpdatePreviewApprovalDto,
    user?: User,
  ) {
    const app = await this.appRepo.findOne({
      where: { id, is_archived: false },
    });
    if (!app) throw new NotFoundException(`Application #${id} not found`);
    await this.assertCanCeoEditRecommendation(user);
    const before =
      (app.preview_approval as Record<string, unknown> | null) || null;
    const allowUnlock = await this.userIsSuperAdmin(user);
    app.preview_approval = this.normalizePreviewApproval(
      dto as unknown as Record<string, unknown>,
      before,
      { allowUnlock },
    );
    app.updated_by = user || null;
    await this.appRepo.save(app);
    const approvalChanges = buildJsonObjectChanges(
      "preview_approval",
      before,
      (app.preview_approval as Record<string, unknown> | null) || null,
      [
        "decision",
        "remarks",
        "approved_support",
        "approved_amount",
        "amount",
        "period_months",
        "ration_options",
        "locked",
      ],
    );
    await this.safeAudit({
      app,
      action: AID_AUDIT_ACTIONS.PREVIEW_APPROVAL_UPDATED,
      user,
      changes: approvalChanges.length
        ? approvalChanges
        : [
            {
              field: "preview_approval",
              old_value: serializeAidAuditValue(before),
              new_value: serializeAidAuditValue(app.preview_approval),
            },
          ],
    });
    return this.findOne(id);
  }

  /**
   * Registration approval: draft/incomplete → submitted (enters Verification Process).
   * Requires assigning a Program or Health department user as case owner.
   */
  async approveDraft(
    id: number,
    dto: ApproveDraftAidApplicationDto,
    user?: User,
  ) {
    const app = await this.appRepo.findOne({
      where: { id, is_archived: false },
    });
    if (!app) throw new NotFoundException(`Application #${id} not found`);
    if (
      app.status !== AidApplicationStatus.DRAFT &&
      app.status !== AidApplicationStatus.INCOMPLETE &&
      app.status !== AidApplicationStatus.INCOMPLETE_DOCS
    ) {
      throw new BadRequestException(
        "Only draft or incomplete applications can be approved for verification",
      );
    }

    const assigneeId = Number(dto?.assigned_to_user_id);
    const hasAssignee = Number.isFinite(assigneeId) && assigneeId > 0;
    if (!hasAssignee) {
      if (!canSkipHealthVerificationAssignment(user, app.requested_aid_type)) {
        throw new BadRequestException(
          "assigned_to_user_id is required (program or health department user)",
        );
      }
      return this.considerHealthWithoutVerification(app, user);
    }
    const assignee = await this.usersService.findOne(assigneeId);
    const assigneeDept = String(assignee.department || "").toLowerCase();
    const allowedAssigneeDepts = new Set([
      Department.PROGRAM,
      Department.HEALTH,
    ]);
    if (!allowedAssigneeDepts.has(assigneeDept as Department)) {
      throw new BadRequestException(
        "Assignee must be a user in the program or health department",
      );
    }

    const prevStatus = app.status;
    const prevAssignee = app.assigned_to_user_id;
    const prevAppNo = app.application_no;
    const prevConsideredAt = app.considered_at;
    const considerationDate = new Date();
    app.assigned_to_user_id = assigneeId;
    app.status = AidApplicationStatus.SUBMITTED;
    // Keep original application date (created_at). Record consideration separately.
    app.considered_at = considerationDate;
    if (!app.submitted_at) {
      app.submitted_at = considerationDate;
    }
    app.updated_by = user || null;
    const assignedNo = await this.ensureProgramApplicationNo(app);
    await this.appRepo.save(app);
    await this.safeAudit({
      app,
      action: AID_AUDIT_ACTIONS.DRAFT_APPROVED,
      user,
      changes: [
        ...buildAidStatusChange(prevStatus, app.status),
        {
          field: "assigned_to_user_id",
          old_value: serializeAidAuditValue(prevAssignee),
          new_value: serializeAidAuditValue(assigneeId),
        },
        {
          field: "considered_at",
          old_value: serializeAidAuditValue(prevConsideredAt),
          new_value: serializeAidAuditValue(app.considered_at),
        },
        ...(assignedNo
          ? [
              {
                field: "application_no",
                old_value: serializeAidAuditValue(prevAppNo),
                new_value: serializeAidAuditValue(app.application_no),
              },
            ]
          : []),
      ],
      metadata: {
        requested_aid_type: app.requested_aid_type,
        application_no: app.application_no,
        considered_at: app.considered_at,
      },
    });
    return this.findOne(id);
  }

  /**
   * Health-only: consider a draft with no investigator.
   * Issues the application number and leaves verification unstarted.
   */
  private async considerHealthWithoutVerification(
    app: AidApplication,
    user?: User,
  ) {
    const prevStatus = app.status;
    const prevAssignee = app.assigned_to_user_id;
    const prevAppNo = app.application_no;
    const prevConsideredAt = app.considered_at;
    const considerationDate = new Date();

    app.assigned_to_user_id = null;
    app.status = AidApplicationStatus.DOCTOR_REVIEW_REQUIRED;
    app.ceo_approval_status = AidCeoApprovalStatus.NOT_REQUIRED;
    app.considered_at = considerationDate;
    if (!app.submitted_at) {
      app.submitted_at = considerationDate;
    }
    app.investigation_recommendation = {
      decision: null,
      amount: null,
      period_months: null,
      remarks: "Awaiting doctor recommendation",
      found_monthly_income: null,
      ration_options: [],
      submitted_by_role: "health_consider_skip",
    };
    app.verification_checklist = {
      ...(app.verification_checklist &&
      typeof app.verification_checklist === "object"
        ? app.verification_checklist
        : {}),
      [HEALTH_ASSIGNMENT_SKIPPED_FLAG]: true,
      _assignment_skipped_at: considerationDate.toISOString(),
      _assignment_skipped_by_id: user?.id ?? null,
    };
    app.updated_by = user || null;
    const assignedNo = await this.ensureProgramApplicationNo(app);
    await this.appRepo.save(app);
    await this.safeAudit({
      app,
      action: AID_AUDIT_ACTIONS.DRAFT_APPROVED,
      user,
      changes: [
        ...buildAidStatusChange(prevStatus, app.status),
        {
          field: "assigned_to_user_id",
          old_value: serializeAidAuditValue(prevAssignee),
          new_value: null,
        },
        {
          field: "considered_at",
          old_value: serializeAidAuditValue(prevConsideredAt),
          new_value: serializeAidAuditValue(app.considered_at),
        },
        {
          field: "assignment_skipped_at_consideration",
          old_value: null,
          new_value: true,
        },
        ...(assignedNo
          ? [
              {
                field: "application_no",
                old_value: serializeAidAuditValue(prevAppNo),
                new_value: serializeAidAuditValue(app.application_no),
              },
            ]
          : []),
      ],
      metadata: {
        requested_aid_type: app.requested_aid_type,
        application_no: app.application_no,
        considered_at: app.considered_at,
        assignment_skipped_at_consideration: true,
      },
    });
    return this.findOne(app.id);
  }

  /**
   * Consider draft/incomplete while skipping Verification + Field Process.
   * Lands in Approvals: CEO queue or MEAL/manager queue based on forward_to.
   */
  async considerSkipVerification(
    id: number,
    dto: ConsiderSkipVerificationDto,
    user?: User,
  ) {
    const app = await this.appRepo.findOne({
      where: { id, is_archived: false },
    });
    if (!app) throw new NotFoundException(`Application #${id} not found`);
    if (
      app.status !== AidApplicationStatus.DRAFT &&
      app.status !== AidApplicationStatus.INCOMPLETE &&
      app.status !== AidApplicationStatus.INCOMPLETE_DOCS
    ) {
      throw new BadRequestException(
        "Only draft or incomplete applications can be considered with skip verification",
      );
    }

    const forwardTo = String(dto?.forward_to || "").toLowerCase();
    if (forwardTo !== "ceo" && forwardTo !== "manager") {
      throw new BadRequestException('forward_to must be "ceo" or "manager"');
    }

    /** Fixed production CEO user — FE never picks a CEO person. */
    const CEO_USER_ID = 43;
    let assigneeId = Number(dto?.assigned_to_user_id);
    if (forwardTo === "ceo") {
      assigneeId = CEO_USER_ID;
    } else if (!Number.isFinite(assigneeId) || assigneeId <= 0) {
      throw new BadRequestException(
        "assigned_to_user_id is required (manager to forward to)",
      );
    }

    if (forwardTo !== "ceo") {
      const assignee = await this.usersService.findOne(assigneeId);
      const assigneeRole = String(assignee.role || "").toLowerCase();
      const assigneeDept = String(assignee.department || "").toLowerCase();
      const managerRoles = new Set([
        "manager",
        "assistant_manager",
        "ceo",
        "pa",
        "super_admin",
        "admin",
      ]);
      const managerDepts = new Set([
        Department.PROGRAM,
        Department.HEALTH,
        Department.MEAL,
        Department.ADMIN,
        Department.EXECUTIVE_OFFICE,
        Department.CEO,
      ]);
      const looksManager =
        managerRoles.has(assigneeRole) ||
        managerDepts.has(assigneeDept as Department);
      if (!looksManager) {
        throw new BadRequestException(
          "Forward to manager requires selecting a manager (program / health / MEAL / admin)",
        );
      }
    } else {
      // Ensure fixed CEO exists
      await this.usersService.findOne(CEO_USER_ID);
    }

    const prevStatus = app.status;
    const prevAssignee = app.assigned_to_user_id;
    const prevAppNo = app.application_no;
    const prevConsideredAt = app.considered_at;
    const considerationDate = new Date();
    const notes =
      String(dto.verification_notes || "").trim() ||
      "Verification not required — field process skipped at consideration";

    app.assigned_to_user_id = assigneeId;
    app.considered_at = considerationDate;
    if (!app.submitted_at) {
      app.submitted_at = considerationDate;
    }
    app.verified_at = considerationDate;
    app.verified_by_id = user?.id ?? null;
    app.verification_notes = notes;
    app.verification_checklist = {
      _verification_not_required: true,
      _field_process_skipped: true,
      _skipped_at_consideration: true,
      _verification_not_required_at: considerationDate.toISOString(),
      _verification_not_required_by_id: user?.id ?? null,
      _forward_to: forwardTo,
    };
    app.investigation_recommendation = {
      ...(typeof app.investigation_recommendation === "object" &&
      app.investigation_recommendation
        ? (app.investigation_recommendation as Record<string, unknown>)
        : {}),
      verification_not_required: true,
      field_process_skipped: true,
      skipped_at_consideration: true,
      forward_to: forwardTo,
      submitted_at: considerationDate.toISOString(),
      submitted_by_role: "consider_skip",
      submitted_by_id: user?.id ?? null,
    };

    if (forwardTo === "ceo") {
      app.status = AidApplicationStatus.CEO_APPROVAL_REQUIRED;
      app.ceo_approval_status = AidCeoApprovalStatus.PENDING;
    } else {
      app.status = AidApplicationStatus.MEAL_APPROVAL_REQUIRED;
      app.ceo_approval_status = AidCeoApprovalStatus.NOT_REQUIRED;
    }

    app.updated_by = user || null;
    const assignedNo = await this.ensureProgramApplicationNo(app);
    await this.appRepo.save(app);

    await this.safeAudit({
      app,
      action: AID_AUDIT_ACTIONS.VERIFICATION_NOT_REQUIRED,
      user,
      changes: [
        ...buildAidStatusChange(prevStatus, app.status),
        {
          field: "assigned_to_user_id",
          old_value: serializeAidAuditValue(prevAssignee),
          new_value: serializeAidAuditValue(assigneeId),
        },
        {
          field: "considered_at",
          old_value: serializeAidAuditValue(prevConsideredAt),
          new_value: serializeAidAuditValue(app.considered_at),
        },
        {
          field: "verification_not_required",
          old_value: null,
          new_value: true,
        },
        {
          field: "field_process_skipped",
          old_value: null,
          new_value: true,
        },
        {
          field: "forward_to",
          old_value: null,
          new_value: forwardTo,
        },
        ...(assignedNo
          ? [
              {
                field: "application_no",
                old_value: serializeAidAuditValue(prevAppNo),
                new_value: serializeAidAuditValue(app.application_no),
              },
            ]
          : []),
      ],
      metadata: {
        skipped_at_consideration: true,
        field_process_skipped: true,
        forward_to: forwardTo,
        assigned_to_user_id: assigneeId,
        application_no: app.application_no,
      },
    });
    return this.findOne(id);
  }

  /**
   * Mark application incomplete (missing details / needs completion).
   * Allowed from active pipeline statuses (not draft/successful/delivered/rejected).
   */
  async markIncomplete(
    id: number,
    dto: { reason?: string | null },
    user?: User,
  ) {
    const app = await this.appRepo.findOne({
      where: { id, is_archived: false },
    });
    if (!app) throw new NotFoundException(`Application #${id} not found`);
    if (
      [
        AidApplicationStatus.DRAFT,
        AidApplicationStatus.INCOMPLETE,
        AidApplicationStatus.INCOMPLETE_DOCS,
        AidApplicationStatus.SUCCESSFUL,
        AidApplicationStatus.DELIVERED,
        AidApplicationStatus.REJECTED,
        AidApplicationStatus.OUT_OF_AREA,
      ].includes(app.status)
    ) {
      throw new BadRequestException(
        "This application cannot be marked incomplete in its current status",
      );
    }
    const reason = String(dto?.reason || "").trim();
    const prevStatus = app.status;
    app.status = AidApplicationStatus.INCOMPLETE;
    if (reason) {
      app.verification_notes = reason;
    }
    app.updated_by = user || null;
    await this.appRepo.save(app);
    await this.safeAudit({
      app,
      action: AID_AUDIT_ACTIONS.MARKED_INCOMPLETE,
      user,
      changes: [
        ...buildAidStatusChange(prevStatus, app.status),
        ...(reason
          ? [
              {
                field: "verification_notes",
                old_value: null,
                new_value: reason,
              } as AidAuditChange,
            ]
          : []),
      ],
    });
    return this.findOne(id);
  }

  /**
   * Resume incomplete / incomplete_docs → submitted (keeps assignee when present).
   * Without assignee, stays incomplete until Consider & assign.
   */
  async resumeIncomplete(id: number, user?: User) {
    const app = await this.appRepo.findOne({
      where: { id, is_archived: false },
    });
    if (!app) throw new NotFoundException(`Application #${id} not found`);
    if (
      app.status !== AidApplicationStatus.INCOMPLETE &&
      app.status !== AidApplicationStatus.INCOMPLETE_DOCS
    ) {
      throw new BadRequestException(
        "Only incomplete applications can be resumed",
      );
    }
    if (!app.assigned_to_user_id) {
      throw new BadRequestException(
        "Assign a program user via Consider before resuming to verification",
      );
    }
    const prevStatus = app.status;
    const prevAppNo = app.application_no;
    app.status = AidApplicationStatus.SUBMITTED;
    if (!app.submitted_at) app.submitted_at = new Date();
    app.updated_by = user || null;
    const assignedNo = await this.ensureProgramApplicationNo(app);
    await this.appRepo.save(app);
    await this.safeAudit({
      app,
      action: AID_AUDIT_ACTIONS.RESUMED,
      user,
      changes: [
        ...buildAidStatusChange(prevStatus, app.status),
        ...(assignedNo
          ? [
              {
                field: "application_no",
                old_value: serializeAidAuditValue(prevAppNo),
                new_value: serializeAidAuditValue(app.application_no),
              },
            ]
          : []),
      ],
    });
    return this.findOne(id);
  }

  /**
   * Skip verification — mark Out of Area and leave the active pipeline.
   * Allowed from verification / review statuses (same window as Mark Incomplete).
   */
  async markOutOfArea(
    id: number,
    dto: { reason?: string | null },
    user?: User,
  ) {
    const app = await this.appRepo.findOne({
      where: { id, is_archived: false },
    });
    if (!app) throw new NotFoundException(`Application #${id} not found`);
    if (
      [
        AidApplicationStatus.DRAFT,
        AidApplicationStatus.INCOMPLETE,
        AidApplicationStatus.INCOMPLETE_DOCS,
        AidApplicationStatus.SUCCESSFUL,
        AidApplicationStatus.DELIVERED,
        AidApplicationStatus.REJECTED,
        AidApplicationStatus.OUT_OF_AREA,
      ].includes(app.status)
    ) {
      throw new BadRequestException(
        "This application cannot be marked Out of Area in its current status",
      );
    }
    const reason = String(dto?.reason || "").trim();
    const prevStatus = app.status;
    app.status = AidApplicationStatus.OUT_OF_AREA;
    if (reason) {
      app.verification_notes = reason;
    }
    app.updated_by = user || null;
    await this.appRepo.save(app);
    await this.safeAudit({
      app,
      action: AID_AUDIT_ACTIONS.MARKED_OUT_OF_AREA,
      user,
      changes: [
        ...buildAidStatusChange(prevStatus, app.status),
        ...(reason
          ? [
              {
                field: "verification_notes",
                old_value: null,
                new_value: reason,
              } as AidAuditChange,
            ]
          : []),
      ],
    });
    return this.findOne(id);
  }

  async reject(id: number, dto: RejectAidApplicationDto, user?: User) {
    const app = await this.appRepo.findOne({ where: { id, is_archived: false } });
    if (!app) throw new NotFoundException(`Application #${id} not found`);
    if (app.status === AidApplicationStatus.DRAFT) {
      throw new BadRequestException(
        "Approve or edit the draft instead of rejecting it from verification",
      );
    }
    if (
      app.status === AidApplicationStatus.SUCCESSFUL ||
      app.status === AidApplicationStatus.DELIVERED
    ) {
      throw new BadRequestException("Cannot reject after success");
    }
    if (app.status === AidApplicationStatus.OUT_OF_AREA) {
      throw new BadRequestException(
        "Application is already marked Out of Area",
      );
    }
    const reason = String(dto.rejection_reason || "").trim();
    if (reason.length < 2) {
      throw new BadRequestException("rejection_reason is required");
    }
    const prevStatus = app.status;
    app.status = AidApplicationStatus.REJECTED;
    app.rejection_reason = reason;
    app.updated_by = user || null;
    await this.appRepo.save(app);
    await this.safeAudit({
      app,
      action: AID_AUDIT_ACTIONS.REJECTED,
      user,
      changes: [
        ...buildAidStatusChange(prevStatus, app.status),
        {
          field: "rejection_reason",
          old_value: null,
          new_value: reason,
        },
      ],
    });
    return this.findOne(id);
  }

  /**
   * Field Process done — status → verification_completed (awaiting Program manager).
   * Does not require recommendation (manager fills that next).
   */
  async markVerificationCompleted(
    id: number,
    dto: CompleteVerificationAidApplicationDto = {},
    user?: User,
  ) {
    const app = await this.appRepo.findOne({
      where: { id, is_archived: false },
    });
    if (!app) throw new NotFoundException(`Application #${id} not found`);
    if (
      ![
        AidApplicationStatus.SUBMITTED,
        AidApplicationStatus.UNDER_REVIEW,
      ].includes(app.status)
    ) {
      throw new BadRequestException(
        "Only submitted/under_review applications can be marked verification completed",
      );
    }
    await this.assertCanPerformInvestigation(app, user);
    const investigationItems = await this.buildInvestigationForApp(app);
    const checklistSource =
      (dto.verification_checklist as Record<string, unknown> | undefined) ||
      (app.verification_checklist as Record<string, unknown> | null) ||
      {};
    let checklistPayload: Record<string, unknown>;
    try {
      checklistPayload = assertInvestigationComplete(
        investigationItems,
        checklistSource,
      );
    } catch (err: any) {
      throw new BadRequestException(
        err?.message ||
          "Complete field process / investigation checklist before marking verification completed",
      );
    }

    const prevStatus = app.status;
    const prevChecklist =
      (app.verification_checklist as Record<string, unknown> | null) || null;
    app.verification_checklist = checklistPayload;
    if (dto.verification_notes !== undefined) {
      const notes = String(dto.verification_notes || "").trim();
      app.verification_notes = notes || app.verification_notes;
    }
    app.status = AidApplicationStatus.VERIFICATION_COMPLETED;
    app.verified_at = app.verified_at || new Date();
    app.verified_by_id = app.verified_by_id ?? user?.id ?? null;
    app.updated_by = user || null;
    await this.appRepo.save(app);
    await this.safeAudit({
      app,
      action: AID_AUDIT_ACTIONS.VERIFICATION_COMPLETED,
      user,
      changes: [
        ...buildAidStatusChange(prevStatus, app.status),
        ...buildChecklistStatusChanges(prevChecklist, checklistPayload),
      ],
    });
    return this.findOne(id);
  }

  async markVerified(id: number, dto: VerifyAidApplicationDto, user?: User) {
    const app = await this.appRepo.findOne({
      where: { id, is_archived: false },
      relations: ["beneficiary", "writer"],
    });
    if (!app) throw new NotFoundException(`Application #${id} not found`);
    if (
      ![
        AidApplicationStatus.SUBMITTED,
        AidApplicationStatus.UNDER_REVIEW,
        AidApplicationStatus.VERIFICATION_COMPLETED,
      ].includes(app.status)
    ) {
      throw new BadRequestException(
        "Only submitted/under_review/verification_completed applications can be verified",
      );
    }
    await this.assertCanPerformInvestigation(app, user);
    const prevStatus = app.status;
    const prevChecklist =
      (app.verification_checklist as Record<string, unknown> | null) || null;
    const investigationItems = await this.buildInvestigationForApp(app);
    let checklistPayload: Record<string, unknown>;
    try {
      checklistPayload = assertInvestigationComplete(
        investigationItems,
        dto.verification_checklist as Record<string, unknown>,
      );
    } catch (err: any) {
      throw new BadRequestException(
        err?.message || "Complete investigation before verify",
      );
    }

    const skipToCeo = await this.isProgramDepartmentManager(user);
    // Recommendation is Program-dept manager only (same rule as Consider & assign).
    // Investigators may verify checklist without filling recommendation.
    const hasIncomingRec =
      !!dto.recommendation &&
      (!!dto.recommendation.decision ||
        (Array.isArray(dto.recommendation.ration_options) &&
          dto.recommendation.ration_options.length > 0) ||
        String(dto.recommendation.remarks || "").trim().length >= 3);
    const recNorm = skipToCeo
      ? this.assertRecommendationValid(
          dto.recommendation,
          "Investigation recommendation",
        )
      : hasIncomingRec
        ? this.assertRecommendationValid(
            dto.recommendation,
            "Investigation recommendation",
          )
        : {
            decision: "recommend" as const,
            amount: null,
            period_months: null,
            remarks: "Awaiting program manager recommendation",
            found_monthly_income: null,
            ration_options: [] as Array<
              "full" | "half" | "monthly" | "alternate"
            >,
          };

    await this.assertLeakageOverrideAllowed(app, dto.leakage_override_reason, user);

    let personDetail: Awaited<
      ReturnType<AidPeopleService["findOneDetailed"]>
    > | null = null;
    try {
      personDetail = await this.peopleService.findOneDetailed(
        app.beneficiary_person_id,
      );
    } catch {
      personDetail = null;
    }
    const vulnerability = this.buildVulnerabilityBundle(
      app,
      personDetail,
      checklistPayload,
      recNorm as unknown as Record<string, unknown>,
    );
    if (skipToCeo) {
      // Program manager verify still goes through MEAL before CEO.
      app.status = AidApplicationStatus.MEAL_APPROVAL_REQUIRED;
      app.ceo_approval_status = AidCeoApprovalStatus.NOT_REQUIRED;
    } else {
      app.status = AidApplicationStatus.MANAGER_REVIEW;
      app.ceo_approval_status = AidCeoApprovalStatus.NOT_REQUIRED;
    }
    app.verification_notes =
      dto.verification_notes?.trim() ||
      recNorm.remarks ||
      app.verification_notes;
    app.verification_checklist = checklistPayload;
    app.investigation_recommendation = {
      decision: recNorm.decision,
      amount: recNorm.amount,
      period_months: recNorm.period_months,
      remarks: recNorm.remarks,
      found_monthly_income: recNorm.found_monthly_income,
      ration_options: recNorm.ration_options,
      vulnerability_score_declared: vulnerability.declared.total,
      vulnerability_score_after_visit: vulnerability.after_visit.total,
      vulnerability_deltas: vulnerability.deltas,
      vulnerability_declared: vulnerability.declared,
      vulnerability_after_visit: vulnerability.after_visit,
      submitted_at: new Date().toISOString(),
      submitted_by_role: skipToCeo ? "program_manager" : "investigator",
      submitted_by_id: user?.id ?? null,
    };
    app.verified_at = new Date();
    app.verified_by_id = user?.id ?? null;
    app.updated_by = user || null;
    await this.appRepo.save(app);
    const verifyChanges = [
      ...buildAidStatusChange(prevStatus, app.status),
      ...buildChecklistStatusChanges(prevChecklist, checklistPayload),
      {
        field: "recommendation.decision",
        old_value: null,
        new_value: serializeAidAuditValue(recNorm.decision),
      },
    ];
    if (dto.leakage_override_reason) {
      verifyChanges.push({
        field: "leakage_override_reason",
        old_value: null,
        new_value: String(dto.leakage_override_reason).trim(),
      });
    }
    await this.safeAudit({
      app,
      action: AID_AUDIT_ACTIONS.VERIFIED,
      user,
      changes: verifyChanges,
      metadata: {
        skip_to_ceo: skipToCeo,
        vulnerability_after_visit: vulnerability.after_visit?.total ?? null,
      },
    });
    return this.findOne(id);
  }

  /**
   * Program manager: mark field verification as not required and send to MEAL.
   * Skips investigation checklist / site-visit GPS requirements.
   */
  async markVerificationNotRequired(
    id: number,
    dto: VerificationNotRequiredAidApplicationDto,
    user?: User,
  ) {
    if (!(await this.isProgramDepartmentManager(user))) {
      throw new ForbiddenException(
        "Only a Program department manager can mark verification as not required",
      );
    }
    const app = await this.appRepo.findOne({
      where: { id, is_archived: false },
      relations: ["beneficiary", "writer"],
    });
    if (!app) throw new NotFoundException(`Application #${id} not found`);
    if (app.ceo_approval_status === AidCeoApprovalStatus.REJECTED) {
      throw new BadRequestException(
        "Application was rejected by CEO and cannot be forwarded",
      );
    }
    if (
      ![
        AidApplicationStatus.SUBMITTED,
        AidApplicationStatus.UNDER_REVIEW,
        AidApplicationStatus.VERIFICATION_COMPLETED,
        AidApplicationStatus.MANAGER_REVIEW,
      ].includes(app.status)
    ) {
      throw new BadRequestException(
        "Verification Not Required is only available before MEAL / CEO stages",
      );
    }

    const prev = (app.investigation_recommendation ||
      {}) as Record<string, unknown>;
    const incoming = dto.recommendation;
    const hasIncoming =
      !!incoming &&
      (!!incoming.decision ||
        (Array.isArray(incoming.ration_options) &&
          incoming.ration_options.length > 0) ||
        String(incoming.remarks || "").trim().length > 0);
    const recSource: InvestigationRecommendationDto = hasIncoming
      ? incoming!
      : {
          decision: prev.decision as InvestigationRecommendationDto["decision"],
          amount: (prev.amount as number | null) ?? null,
          period_months: (prev.period_months as number | null) ?? null,
          remarks: (prev.remarks as string | null) ?? null,
          found_monthly_income:
            (prev.found_monthly_income as number | null) ?? null,
          ration_options: Array.isArray(prev.ration_options)
            ? (prev.ration_options as InvestigationRecommendationDto["ration_options"])
            : undefined,
        };
    const recNorm = this.assertRecommendationValid(
      recSource,
      "Recommendation",
    );

    await this.assertLeakageOverrideAllowed(
      app,
      dto.leakage_override_reason,
      user,
    );

    const notes =
      String(dto.verification_notes || "").trim() ||
      String(recNorm.remarks || "").trim() ||
      "Verification not required — field investigation skipped by Program manager";

    const prevStatus = app.status;
    const prevChecklist =
      (app.verification_checklist as Record<string, unknown> | null) || null;

    app.status = AidApplicationStatus.MEAL_APPROVAL_REQUIRED;
    app.ceo_approval_status = AidCeoApprovalStatus.NOT_REQUIRED;
    app.verification_notes = notes;
    app.verification_checklist = {
      ...(prevChecklist || {}),
      _verification_not_required: true,
      _verification_not_required_at: new Date().toISOString(),
      _verification_not_required_by_id: user?.id ?? null,
    };
    app.investigation_recommendation = {
      ...prev,
      decision: recNorm.decision,
      amount: recNorm.amount,
      period_months: recNorm.period_months,
      remarks: recNorm.remarks,
      found_monthly_income: recNorm.found_monthly_income,
      ration_options: recNorm.ration_options,
      verification_not_required: true,
      submitted_at: new Date().toISOString(),
      submitted_by_role: "program_manager",
      submitted_by_id: user?.id ?? null,
      manager_forwarded_at: new Date().toISOString(),
      manager_forwarded_by_id: user?.id ?? null,
    };
    app.verified_at = new Date();
    app.verified_by_id = user?.id ?? null;
    app.updated_by = user || null;
    await this.appRepo.save(app);

    await this.safeAudit({
      app,
      action: AID_AUDIT_ACTIONS.VERIFICATION_NOT_REQUIRED,
      user,
      changes: [
        ...buildAidStatusChange(prevStatus, app.status),
        {
          field: "verification_not_required",
          old_value: null,
          new_value: true,
        },
        {
          field: "recommendation.decision",
          old_value: serializeAidAuditValue(prev.decision ?? null),
          new_value: serializeAidAuditValue(recNorm.decision),
        },
      ],
      metadata: {
        verification_not_required: true,
        note: notes,
      },
    });
    return this.findOne(id);
  }

  /**
   * Program manager (Program dept): manager_review → CEO, with optional recommendation override.
   */
  async managerForward(
    id: number,
    dto: ManagerForwardAidApplicationDto,
    user?: User,
  ) {
    const app = await this.appRepo.findOne({
      where: { id, is_archived: false },
      relations: ["beneficiary"],
    });
    if (!app) throw new NotFoundException(`Application #${id} not found`);
    if (isHealthAssignmentSkipped(app.verification_checklist)) {
      return this.healthManagerCloseSkippedCase(app, dto, user);
    }
    if (!(await this.isProgramDepartmentManager(user))) {
      throw new ForbiddenException(
        "Only a Program department manager can forward to MEAL",
      );
    }
    if (app.ceo_approval_status === AidCeoApprovalStatus.REJECTED) {
      throw new BadRequestException(
        "Application was rejected by CEO and cannot be forwarded",
      );
    }
    if (
      app.status !== AidApplicationStatus.MANAGER_REVIEW &&
      app.status !== AidApplicationStatus.VERIFICATION_COMPLETED
    ) {
      throw new BadRequestException(
        "Only applications in Verification Completed or Manager Review can be forwarded to MEAL",
      );
    }

    const prev = (app.investigation_recommendation ||
      {}) as Record<string, unknown>;
    const incoming = dto.recommendation;
    const hasIncoming =
      !!incoming &&
      (!!incoming.decision ||
        (Array.isArray(incoming.ration_options) &&
          incoming.ration_options.length > 0) ||
        String(incoming.remarks || "").trim().length > 0);
    const recSource: InvestigationRecommendationDto = hasIncoming
      ? incoming!
      : {
          decision: prev.decision as InvestigationRecommendationDto["decision"],
          amount: (prev.amount as number | null) ?? null,
          period_months: (prev.period_months as number | null) ?? null,
          remarks: (prev.remarks as string | null) ?? null,
          found_monthly_income:
            (prev.found_monthly_income as number | null) ?? null,
          ration_options: Array.isArray(prev.ration_options)
            ? (prev.ration_options as InvestigationRecommendationDto["ration_options"])
            : undefined,
        };
    const recNorm = this.assertRecommendationValid(
      recSource,
      "Recommendation",
    );

    await this.assertLeakageOverrideAllowed(app, dto.leakage_override_reason, user);

    const prevRation = Array.isArray(prev.ration_options)
      ? [...(prev.ration_options as string[])].map(String).sort().join(",")
      : "";
    const nextRation = [...recNorm.ration_options].sort().join(",");
    const overridden =
      hasIncoming &&
      (String(incoming?.decision || "") !== String(prev.decision || "") ||
        Number(incoming?.amount ?? 0) !== Number(prev.amount ?? 0) ||
        Number(incoming?.period_months ?? 0) !==
          Number(prev.period_months ?? 0) ||
        String(incoming?.remarks || "").trim() !==
          String(prev.remarks || "").trim() ||
        nextRation !== prevRation);

    const prevStatus = app.status;
    app.status = AidApplicationStatus.MEAL_APPROVAL_REQUIRED;
    app.ceo_approval_status = AidCeoApprovalStatus.NOT_REQUIRED;
    const managerSnapshot = {
      decision: recNorm.decision,
      amount: recNorm.amount,
      period_months: recNorm.period_months,
      remarks: recNorm.remarks,
      found_monthly_income: recNorm.found_monthly_income,
      ration_options: recNorm.ration_options,
    };
    app.investigation_recommendation = {
      ...prev,
      ...managerSnapshot,
      investigator_snapshot: {
        decision: prev.decision ?? null,
        amount: prev.amount ?? null,
        period_months: prev.period_months ?? null,
        remarks: prev.remarks ?? null,
        ration_options: prev.ration_options ?? null,
      },
      manager_recommendation: managerSnapshot,
      manager_override: overridden,
      manager_forwarded_at: new Date().toISOString(),
      manager_forwarded_by_id: user?.id ?? null,
      submitted_by_role: "program_manager",
    };
    app.updated_by = user || null;
    await this.appRepo.save(app);
    await this.safeAudit({
      app,
      action: AID_AUDIT_ACTIONS.MANAGER_FORWARDED,
      user,
      changes: [
        ...buildAidStatusChange(prevStatus, app.status),
        {
          field: "recommendation.decision",
          old_value: serializeAidAuditValue(prev.decision ?? null),
          new_value: serializeAidAuditValue(recNorm.decision),
        },
      ],
      metadata: { manager_override: overridden },
    });
    return this.findOne(id);
  }

  /**
   * Health skip path: manager recommendation closes the case.
   * Recommend → successful + disbursed. Not recommend → rejected. No CEO.
   */
  private async healthManagerCloseSkippedCase(
    app: AidApplication,
    dto: ManagerForwardAidApplicationDto,
    user?: User,
  ) {
    if (!(await this.isHealthDepartmentManager(user))) {
      throw new ForbiddenException(
        "Only a Health department manager can close this Health application",
      );
    }
    if (
      app.status !== AidApplicationStatus.DOCTOR_REVIEW_REQUIRED &&
      app.status !== AidApplicationStatus.MANAGER_REVIEW &&
      app.status !== AidApplicationStatus.SUBMITTED
    ) {
      throw new BadRequestException(
        "Only skipped Health applications awaiting doctor review can be closed",
      );
    }

    const prev = (app.investigation_recommendation ||
      {}) as Record<string, unknown>;
    const incoming = dto.recommendation;
    const recNorm = this.assertRecommendationValid(
      incoming || {
        decision: prev.decision as InvestigationRecommendationDto["decision"],
        amount: (prev.amount as number | null) ?? null,
        period_months: (prev.period_months as number | null) ?? null,
        remarks: (prev.remarks as string | null) ?? null,
        found_monthly_income:
          (prev.found_monthly_income as number | null) ?? null,
        ration_options: Array.isArray(prev.ration_options)
          ? (prev.ration_options as InvestigationRecommendationDto["ration_options"])
          : undefined,
      },
      "Recommendation",
    );

    const prevStatus = app.status;
    const managerSnapshot = {
      decision: recNorm.decision,
      amount: recNorm.amount,
      period_months: recNorm.period_months,
      remarks: recNorm.remarks,
      found_monthly_income: recNorm.found_monthly_income,
      ration_options: recNorm.ration_options,
    };
    app.investigation_recommendation = {
      ...prev,
      ...managerSnapshot,
      manager_recommendation: managerSnapshot,
      manager_forwarded_at: new Date().toISOString(),
      manager_forwarded_by_id: user?.id ?? null,
      submitted_by_role: "health_manager",
      health_skip_closed: true,
    };
    app.updated_by = user || null;

    if (recNorm.decision === "not_recommend") {
      app.status = AidApplicationStatus.REJECTED;
      app.rejection_reason =
        recNorm.remarks || "Not recommended by Health manager";
      app.ceo_approval_status = AidCeoApprovalStatus.NOT_REQUIRED;
    } else {
      app.status = AidApplicationStatus.SUCCESSFUL;
      app.ceo_approval_status = AidCeoApprovalStatus.APPROVED;
      app.ceo_decided_at = new Date();
      app.ceo_decided_by_id = user?.id ?? null;
      app.delivery_status = AidDeliveryStatus.PENDING;
    }

    await this.appRepo.save(app);
    if (app.status === AidApplicationStatus.SUCCESSFUL) {
      await this.disbursementsService.closeSkippedHealthAsDisbursed(
        app.id,
        user,
      );
      const closed = await this.appRepo.findOne({
        where: { id: app.id, is_archived: false },
      });
      if (closed) {
        app.status = closed.status;
        app.delivery_status = closed.delivery_status;
      }
    }
    await this.safeAudit({
      app,
      action:
        app.status === AidApplicationStatus.REJECTED
          ? AID_AUDIT_ACTIONS.REJECTED
          : AID_AUDIT_ACTIONS.CEO_DECIDED,
      user,
      changes: [
        ...buildAidStatusChange(prevStatus, app.status),
        {
          field: "recommendation.decision",
          old_value: serializeAidAuditValue(prev.decision ?? null),
          new_value: serializeAidAuditValue(recNorm.decision),
        },
      ],
      metadata: {
        health_skip_closed: true,
        ceo_skipped: true,
      },
    });
    return this.findOne(app.id);
  }

  /**
   * MEAL approval: meal_approval_required → ceo_approval_required.
   */
  async mealForward(
    id: number,
    dto: MealForwardAidApplicationDto,
    user?: User,
  ) {
    await this.assertCanEditMeal(user);
    const app = await this.appRepo.findOne({
      where: { id, is_archived: false },
      relations: ["beneficiary"],
    });
    if (!app) throw new NotFoundException(`Application #${id} not found`);
    if (app.ceo_approval_status === AidCeoApprovalStatus.REJECTED) {
      throw new BadRequestException(
        "Application was rejected by CEO and cannot be forwarded",
      );
    }
    if (app.status !== AidApplicationStatus.MEAL_APPROVAL_REQUIRED) {
      throw new BadRequestException(
        "Only applications awaiting MEAL approval can be submitted to CEO",
      );
    }

    const prev = (app.investigation_recommendation ||
      {}) as Record<string, unknown>;
    const incoming = dto.recommendation;
    const hasIncoming =
      !!incoming &&
      (!!incoming.decision ||
        (Array.isArray(incoming.ration_options) &&
          incoming.ration_options.length > 0) ||
        String(incoming.remarks || "").trim().length > 0);

    let recNorm: ReturnType<AidApplicationsService["assertRecommendationValid"]> | null =
      null;
    if (hasIncoming) {
      recNorm = this.assertRecommendationValid(
        incoming!,
        "MEAL recommendation",
      );
    } else if (prev.decision) {
      recNorm = this.assertRecommendationValid(
        {
          decision: prev.decision as InvestigationRecommendationDto["decision"],
          amount: (prev.amount as number | null) ?? null,
          period_months: (prev.period_months as number | null) ?? null,
          remarks: (prev.remarks as string | null) ?? null,
          found_monthly_income:
            (prev.found_monthly_income as number | null) ?? null,
          ration_options: Array.isArray(prev.ration_options)
            ? (prev.ration_options as InvestigationRecommendationDto["ration_options"])
            : undefined,
        },
        "MEAL recommendation",
      );
    }

    await this.assertLeakageOverrideAllowed(
      app,
      dto.leakage_override_reason,
      user,
    );

    const prevStatus = app.status;
    app.status = AidApplicationStatus.CEO_APPROVAL_REQUIRED;
    app.ceo_approval_status = AidCeoApprovalStatus.PENDING;
    if (recNorm) {
      const mealSnapshot = {
        decision: recNorm.decision,
        amount: recNorm.amount,
        period_months: recNorm.period_months,
        remarks: recNorm.remarks,
        found_monthly_income: recNorm.found_monthly_income,
        ration_options: recNorm.ration_options,
      };
      app.investigation_recommendation = this.withPreservedManagerRecommendation(
        {
          ...prev,
          ...mealSnapshot,
          meal_recommendation: mealSnapshot,
          meal_forwarded_at: new Date().toISOString(),
          meal_forwarded_by_id: user?.id ?? null,
          submitted_by_role: "meal",
        },
        mealSnapshot,
      );
    } else {
      app.investigation_recommendation = {
        ...prev,
        meal_forwarded_at: new Date().toISOString(),
        meal_forwarded_by_id: user?.id ?? null,
        submitted_by_role: "meal",
      };
    }
    app.updated_by = user || null;
    await this.appRepo.save(app);
    await this.safeAudit({
      app,
      action: AID_AUDIT_ACTIONS.MEAL_FORWARDED,
      user,
      changes: buildAidStatusChange(prevStatus, app.status),
      metadata: {
        meal_forwarded: true,
        recommendation_decision: recNorm?.decision ?? prev.decision ?? null,
      },
    });
    return this.findOne(id);
  }

  async ceoDecide(id: number, dto: CeoDecideAidApplicationDto, user?: User) {
    const app = await this.appRepo.findOne({ where: { id, is_archived: false } });
    if (!app) throw new NotFoundException(`Application #${id} not found`);
    if (app.status !== AidApplicationStatus.CEO_APPROVAL_REQUIRED) {
      throw new BadRequestException("Application is not awaiting CEO approval");
    }
    if (
      dto.decision !== AidCeoApprovalStatus.APPROVED &&
      dto.decision !== AidCeoApprovalStatus.REJECTED
    ) {
      throw new BadRequestException("decision must be approved or rejected");
    }

    if (dto.decision === AidCeoApprovalStatus.APPROVED) {
      await this.assertLeakageOverrideAllowed(app, dto.leakage_override_reason, user);
    }

    const prevStatus = app.status;

    if (
      dto.recommendation &&
      (dto.recommendation.decision ||
        (Array.isArray(dto.recommendation.ration_options) &&
          dto.recommendation.ration_options.length > 0) ||
        String(dto.recommendation.remarks || "").trim().length >= 3)
    ) {
      const prev = (app.investigation_recommendation ||
        {}) as Record<string, unknown>;
      const recNorm = this.assertRecommendationValid(
        dto.recommendation,
        "CEO recommendation",
      );
      app.investigation_recommendation =
        this.withPreservedManagerRecommendation(prev, {
          decision: recNorm.decision,
          amount: recNorm.amount,
          period_months: recNorm.period_months,
          remarks: recNorm.remarks,
          found_monthly_income: recNorm.found_monthly_income,
          ration_options: recNorm.ration_options,
          ceo_edited_at: new Date().toISOString(),
          ceo_edited_by_id: user?.id ?? null,
        });
    }

    app.ceo_decided_at = new Date();
    app.ceo_decided_by_id = user?.id ?? null;
    app.updated_by = user || null;

    if (dto.decision === AidCeoApprovalStatus.APPROVED) {
      app.ceo_approval_status = AidCeoApprovalStatus.APPROVED;
      app.status = AidApplicationStatus.SUCCESSFUL;
      app.delivery_status = AidDeliveryStatus.PENDING;
    } else {
      const reason = String(dto.ceo_rejection_reason || "").trim();
      if (reason.length < 2) {
        throw new BadRequestException("ceo_rejection_reason is required");
      }
      app.ceo_approval_status = AidCeoApprovalStatus.REJECTED;
      app.ceo_rejection_reason = reason;
      app.status = AidApplicationStatus.REJECTED;
      app.rejection_reason = reason;
    }
    this.syncPreviewApprovalWithCeoOutcome(app);
    await this.appRepo.save(app);
    await this.safeAudit({
      app,
      action: AID_AUDIT_ACTIONS.CEO_DECIDED,
      user,
      changes: [
        ...buildAidStatusChange(prevStatus, app.status),
        {
          field: "ceo_approval_status",
          old_value: null,
          new_value: serializeAidAuditValue(app.ceo_approval_status),
        },
      ],
      metadata: {
        decision: dto.decision,
        ceo_rejection_reason: app.ceo_rejection_reason ?? null,
      },
    });
    return this.findOne(id);
  }

  async markDelivery(id: number, dto: DeliverAidApplicationDto, user?: User) {
    const app = await this.appRepo.findOne({ where: { id, is_archived: false } });
    if (!app) throw new NotFoundException(`Application #${id} not found`);
    if (
      app.status !== AidApplicationStatus.SUCCESSFUL &&
      app.status !== AidApplicationStatus.DELIVERED
    ) {
      throw new BadRequestException(
        "Delivery can only be updated after CEO approval (successful)",
      );
    }
    const prevStatus = app.status;
    const prevDelivery = app.delivery_status;
    app.delivery_status = dto.delivery_status;
    app.delivery_notes = dto.delivery_notes?.trim() || app.delivery_notes;
    app.updated_by = user || null;
    if (
      dto.delivery_status === AidDeliveryStatus.DELIVERED ||
      dto.delivery_status === AidDeliveryStatus.PARTIAL
    ) {
      app.delivered_at = new Date();
      app.delivered_by_id = user?.id ?? null;
    }
    if (dto.delivery_status === AidDeliveryStatus.DELIVERED) {
      app.status = AidApplicationStatus.DELIVERED;
    }
    await this.appRepo.save(app);
    await this.safeAudit({
      app,
      action: AID_AUDIT_ACTIONS.DELIVERY_UPDATED,
      user,
      changes: [
        ...buildAidStatusChange(prevStatus, app.status),
        {
          field: "delivery_status",
          old_value: serializeAidAuditValue(prevDelivery),
          new_value: serializeAidAuditValue(app.delivery_status),
        },
      ],
    });
    return this.findOne(id);
  }

  async softDelete(id: number, user?: User) {
    const app = await this.appRepo.findOne({ where: { id, is_archived: false } });
    if (!app) throw new NotFoundException(`Application #${id} not found`);
    app.is_archived = true;
    app.updated_by = user || null;
    const saved = await this.appRepo.save(app);
    await this.safeAudit({
      app: saved,
      action: AID_AUDIT_ACTIONS.ARCHIVED,
      user,
      changes: [
        {
          field: "is_archived",
          old_value: false,
          new_value: true,
        },
      ],
    });
    return saved;
  }

  async addAttachment(params: {
    applicationId?: number | null;
    personId?: number | null;
    context: AidAttachmentContext;
    file: Express.Multer.File;
    description?: string | null;
    user?: User;
  }) {
    if (!params.applicationId && !params.personId) {
      throw new BadRequestException("application_id or person_id is required");
    }
    if (params.applicationId) {
      const exists = await this.appRepo.findOne({
        where: { id: params.applicationId, is_archived: false },
      });
      if (!exists) {
        throw new NotFoundException(
          `Application #${params.applicationId} not found`,
        );
      }
      const desc = String(params.description || "").trim();
      const investigationAttach =
        params.context === AidAttachmentContext.SITE_VISIT ||
        [
          "site_visit",
          "need_verified",
          "duplicates_reviewed",
          "eligible_recommended",
          "home_visited",
        ].includes(desc);
      if (
        investigationAttach &&
        [
          AidApplicationStatus.SUBMITTED,
          AidApplicationStatus.UNDER_REVIEW,
        ].includes(exists.status)
      ) {
        await this.assertCanPerformInvestigation(exists, params.user);
      }
    }
    if (params.personId) {
      await this.peopleService.findOne(params.personId);
    }

    const uploaded = await this.s3.uploadAidAttachment(
      params.file,
      params.context,
    );
    let personId = params.personId ?? null;
    if (
      !personId &&
      params.applicationId &&
      params.context === AidAttachmentContext.PROFILE
    ) {
      const appRow = await this.appRepo.findOne({
        where: { id: params.applicationId, is_archived: false },
        select: ["id", "beneficiary_person_id"],
      });
      personId = appRow?.beneficiary_person_id ?? null;
    }

    const row = this.attachmentRepo.create({
      application_id: params.applicationId ?? null,
      person_id: personId,
      context: params.context,
      file_name: params.file.originalname,
      file_url: uploaded.url,
      file_type: params.file.mimetype || null,
      description: params.description?.trim() || null,
      uploaded_by: params.user || null,
      created_by: params.user || null,
      updated_by: params.user || null,
    });
    const saved = await this.attachmentRepo.save(row);

    if (
      personId &&
      params.context === AidAttachmentContext.PROFILE &&
      uploaded.url
    ) {
      try {
        await this.peopleService.update(
          personId,
          {
            photo_url: uploaded.url,
            photo_name: params.file.originalname,
          } as any,
          params.user,
        );
      } catch {
        /* attachment saved; photo sync is best-effort */
      }
    }

    if (params.applicationId) {
      const appRef = await this.appRepo.findOne({
        where: { id: params.applicationId },
        select: ["id", "application_no"],
      });
      if (appRef) {
        await this.safeAudit({
          app: appRef,
          action: AID_AUDIT_ACTIONS.ATTACHMENT_UPLOADED,
          user: params.user,
          changes: [
            {
              field: "attachment",
              old_value: null,
              new_value: serializeAidAuditValue(params.file.originalname),
            },
          ],
          metadata: {
            attachment_id: saved.id,
            context: params.context,
            description: params.description?.trim() || null,
          },
        });
      }
    }

    return saved;
  }

  /** Upload a document to S3 and return URL (no person/app link yet — e.g. NECTA on create). */
  async uploadLooseDocument(file: Express.Multer.File, context = "necta") {
    if (!file) throw new BadRequestException("file is required");
    const uploaded = await this.s3.uploadAidAttachment(file, context);
    return {
      url: uploaded.url,
      file_name: file.originalname,
      file_type: file.mimetype || null,
    };
  }

  async deleteAttachment(attachmentId: number, user?: User) {
    const row = await this.attachmentRepo.findOne({
      where: { id: attachmentId, is_archived: false },
    });
    if (!row) throw new NotFoundException(`Attachment #${attachmentId} not found`);
    row.is_archived = true;
    row.updated_by = user || null;
    const saved = await this.attachmentRepo.save(row);
    if (row.application_id) {
      const appRef = await this.appRepo.findOne({
        where: { id: row.application_id },
        select: ["id", "application_no"],
      });
      if (appRef) {
        await this.safeAudit({
          app: appRef,
          action: AID_AUDIT_ACTIONS.ATTACHMENT_DELETED,
          user,
          changes: [
            {
              field: "attachment",
              old_value: serializeAidAuditValue(row.file_name),
              new_value: "archived",
            },
          ],
          metadata: {
            attachment_id: row.id,
            context: row.context,
          },
        });
      }
    }
    return saved;
  }

  async setOutcomeCallMade(
    id: number,
    outcomeCallMade: boolean,
    user?: User,
  ) {
    const app = await this.appRepo.findOne({
      where: { id, is_archived: false },
    });
    if (!app) throw new NotFoundException(`Application #${id} not found`);
    const status = String(app.status || "").toLowerCase();
    if (
      ![
        AidApplicationStatus.SUCCESSFUL,
        AidApplicationStatus.DELIVERED,
        AidApplicationStatus.REJECTED,
      ].includes(app.status)
    ) {
      throw new BadRequestException(
        "Outcome call can be recorded only after the application is approved or not approved",
      );
    }
    const next = !!outcomeCallMade;
    const prev = !!app.outcome_call_made;
    app.outcome_call_made = next;
    app.outcome_call_made_at = next ? new Date() : null;
    app.outcome_call_made_by_id = next ? user?.id ?? null : null;
    app.updated_by = user || null;
    await this.appRepo.save(app);
    await this.safeAudit({
      app,
      action: AID_AUDIT_ACTIONS.OUTCOME_CALL_SET,
      user,
      changes: [
        {
          field: "outcome_call_made",
          old_value: serializeAidAuditValue(prev),
          new_value: serializeAidAuditValue(next),
        },
      ],
      metadata: { status },
    });
    return this.findOne(id, user);
  }

  private normalizeMissingDocuments(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      const key = String(item || "")
        .trim()
        .toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(key);
    }
    return out;
  }

  private applyMissingDocumentsToApp(
    app: AidApplication,
    raw: unknown,
  ) {
    const keys = this.normalizeMissingDocuments(raw);
    app.missing_documents = keys.length ? keys : null;
    if (
      keys.length &&
      ![
        AidApplicationStatus.SUCCESSFUL,
        AidApplicationStatus.DELIVERED,
        AidApplicationStatus.REJECTED,
      ].includes(app.status)
    ) {
      app.status = AidApplicationStatus.INCOMPLETE_DOCS;
      const note = `Missing documents: ${keys.join(", ")}`;
      const existing = String(app.verification_notes || "").trim();
      if (!existing.includes("Missing documents:")) {
        app.verification_notes = existing ? `${existing}\n${note}` : note;
      } else {
        app.verification_notes = existing.replace(
          /Missing documents:.*$/m,
          note,
        );
      }
    } else if (
      !keys.length &&
      app.status === AidApplicationStatus.INCOMPLETE_DOCS
    ) {
      // All missing keys cleared — restore pipeline status (do not leave stuck Incomplete Docs)
      if (
        isHealthAidApplication(app.requested_aid_type) &&
        isHealthAssignmentSkipped(app.verification_checklist)
      ) {
        app.status = AidApplicationStatus.DOCTOR_REVIEW_REQUIRED;
      } else {
        app.status = app.submitted_at
          ? AidApplicationStatus.UNDER_REVIEW
          : AidApplicationStatus.DRAFT;
      }
    }
  }

  /** Replace missing document keys; sets Incomplete Docs when any remain. */
  async setMissingDocuments(
    id: number,
    missingDocuments: string[],
    user?: User,
  ) {
    const app = await this.appRepo.findOne({
      where: { id, is_archived: false },
    });
    if (!app) throw new NotFoundException(`Application #${id} not found`);
    if (
      [
        AidApplicationStatus.SUCCESSFUL,
        AidApplicationStatus.DELIVERED,
        AidApplicationStatus.REJECTED,
      ].includes(app.status)
    ) {
      throw new BadRequestException(
        "Cannot update missing documents on a closed application",
      );
    }
    this.applyMissingDocumentsToApp(app, missingDocuments);
    app.updated_by = user || null;
    await this.appRepo.save(app);
    return this.findOne(id);
  }

  /**
   * Flag (or clear) an attachment as missing.
   * When marked missing, application status becomes Incomplete Docs
   * (unless already successful / delivered / rejected).
   */
  async setAttachmentMissing(
    attachmentId: number,
    isMissing: boolean,
    user?: User,
  ) {
    const row = await this.attachmentRepo.findOne({
      where: { id: attachmentId, is_archived: false },
    });
    if (!row) {
      throw new NotFoundException(`Attachment #${attachmentId} not found`);
    }
    row.is_missing = !!isMissing;
    row.updated_by = user || null;
    await this.attachmentRepo.save(row);

    if (!row.application_id) {
      return { attachment: row, application: null };
    }

    const app = await this.appRepo.findOne({
      where: { id: row.application_id, is_archived: false },
    });
    if (!app) {
      return { attachment: row, application: null };
    }

    if (isMissing) {
      if (
        ![
          AidApplicationStatus.SUCCESSFUL,
          AidApplicationStatus.DELIVERED,
          AidApplicationStatus.REJECTED,
        ].includes(app.status)
      ) {
        app.status = AidApplicationStatus.INCOMPLETE_DOCS;
        const note = `Missing document: ${row.file_name || row.context || `#${row.id}`}`;
        const existing = String(app.verification_notes || "").trim();
        if (!existing.includes(note)) {
          app.verification_notes = existing ? `${existing}\n${note}` : note;
        }
        app.updated_by = user || null;
        await this.appRepo.save(app);
      }
      return {
        attachment: row,
        application: await this.findOne(app.id),
      };
    }

    return {
      attachment: row,
      application: await this.findOne(app.id),
    };
  }

  async listPersonAttachments(personId: number) {
    await this.peopleService.findOne(personId);
    return this.attachmentRepo.find({
      where: { person_id: personId, is_archived: false },
      relations: ["uploaded_by"],
      order: { created_at: "DESC" },
    });
  }

  async listForLookup(params?: EntityLookupParams): Promise<LookupOption[]> {
    return listEntityLookup(
      this.appRepo,
      {
        profile: LOOKUP_PROFILES.aid_applications,
        searchFields: ["application_no", "title"],
        labelFallback: (row) => `#${row.id}`,
      },
      params,
    );
  }
}
