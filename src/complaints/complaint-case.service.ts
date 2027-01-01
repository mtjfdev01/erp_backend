import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  Logger,
  OnModuleInit,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository, Brackets, SelectQueryBuilder } from "typeorm";
import {
  Complaint,
  ComplaintKind,
  ComplaintScope,
  ComplaintStatus,
  ComplaintType,
  ComplaintWorkflowStatus,
  ComplaintCategory,
} from "./entities/complaint.entity";
import {
  ComplaintMeeting,
  ComplaintMeetingStatus,
} from "./entities/complaint-meeting.entity";
import {
  ComplaintInvestigationLog,
  ComplaintInvestigationAction,
} from "./entities/complaint-investigation-log.entity";
import { ComplaintActivity } from "./entities/complaint-activity.entity";
import { ComplaintComment } from "./entities/complaint-comment.entity";
import { AddComplaintCaseCommentDto } from "./dto/add-complaint-case-comment.dto";
import { CreateGeneralComplaintDto } from "./dto/create-general-complaint.dto";
import { UpdateComplaintCaseDto } from "./dto/update-complaint-case.dto";
import { ManageComplaintNomineesDto } from "./dto/manage-complaint-nominees.dto";
import { UpdateComplaintWorkflowStatusDto } from "./dto/update-complaint-workflow-status.dto";
import { UpdateComplaintNarrativesDto } from "./dto/update-complaint-narratives.dto";
import { CreateComplaintMeetingDto } from "./dto/create-complaint-meeting.dto";
import { UpdateComplaintMeetingDto } from "./dto/update-complaint-meeting.dto";
import { AddInvestigationLogDto } from "./dto/add-investigation-log.dto";
import {
  COMPLAINT_WORKFLOW_STATUS_OPTIONS,
  LEGACY_COMPLAINT_WORKFLOW_STATUS_MAP,
} from "./complaint-case.constants";
import { User, UserRole } from "../users/user.entity";
import { PermissionsService } from "../permissions/permissions.service";
import { DataScopeService } from "../permissions/data-scope/data-scope.service";
import { NotificationsService } from "../notifications/notifications.service";
import { ComplaintsService } from "./complaints.service";
import { NotificationType } from "../notifications/entities/notification.entity";
import { generateComplaintReferenceCode } from "./utils/complaint-reference-code.util";
import {
  LOOKUP_PROFILES,
  listEntityLookup,
  type EntityLookupParams,
  type LookupOption,
} from "../utils/lookup";

type ComplaintCaseDataScope = "org" | "department" | "team" | "self";

interface ComplaintCaseVisibilityContext {
  scope: ComplaintCaseDataScope;
  userIds: number[];
}

@Injectable()
export class ComplaintCaseService implements OnModuleInit {
  private readonly logger = new Logger(ComplaintCaseService.name);

  constructor(
    @InjectRepository(Complaint)
    private readonly complaintRepo: Repository<Complaint>,
    @InjectRepository(ComplaintComment)
    private readonly commentRepo: Repository<ComplaintComment>,
    @InjectRepository(ComplaintMeeting)
    private readonly meetingRepo: Repository<ComplaintMeeting>,
    @InjectRepository(ComplaintInvestigationLog)
    private readonly investigationLogRepo: Repository<ComplaintInvestigationLog>,
    @InjectRepository(ComplaintActivity)
    private readonly activityRepo: Repository<ComplaintActivity>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly permissionsService: PermissionsService,
    private readonly notificationsService: NotificationsService,
    private readonly dataScopeService: DataScopeService,
    private readonly complaintsService: ComplaintsService,
  ) {}

  /** Remap legacy workflow values so old rows keep working after status rename. */
  async onModuleInit() {
    try {
      for (const [from, to] of Object.entries(LEGACY_COMPLAINT_WORKFLOW_STATUS_MAP)) {
        const result = await this.complaintRepo
          .createQueryBuilder()
          .update(Complaint)
          .set({ complaint_workflow_status: to })
          .where("complaint_workflow_status = :from", { from })
          .execute();
        if (result.affected) {
          this.logger.log(
            `Remapped complaint_workflow_status ${from} → ${to} (${result.affected} row(s))`,
          );
        }
      }
    } catch (err) {
      this.logger.warn(
        `Could not remap legacy complaint_workflow_status values: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }
  }

  private normalizeIds(ids?: number[] | null): number[] {
    return [
      ...new Set(
        (ids || [])
          .map((id) => Number(id))
          .filter((id) => Number.isFinite(id) && id > 0),
      ),
    ];
  }

  private isAdmin(user: User): boolean {
    const role = String(user?.role || "").toLowerCase();
    return role === UserRole.SUPER_ADMIN || role === UserRole.ADMIN;
  }

  private isComplaintManager(user: User): boolean {
    const role = String(user?.role || "").toLowerCase();
    return (
      this.isAdmin(user) || role === UserRole.CEO || role === "ceo"
    );
  }

  private normalizePersonName(value?: string | null): string {
    return value?.trim().replace(/\s+/g, " ").toLowerCase() || "";
  }

  private accusedPersonNameExpression(alias: string): string {
    return `LOWER(REGEXP_REPLACE(BTRIM(${alias}.accused_person_name), '\\s+', ' ', 'g'))`;
  }

  private async getAccusedPersonNameForUser(user: User): Promise<string> {
    const person = await this.userRepo.findOne({
      where: { id: Number(user.id) },
      select: ["id", "first_name", "last_name"],
    });
    if (!person) {
      throw new NotFoundException("User profile not found");
    }
    return this.normalizePersonName(
      [person.first_name, person.last_name].filter(Boolean).join(" "),
    );
  }

  private async isAccusedPerson(
    complaint: Complaint,
    user: User,
  ): Promise<boolean> {
    const person = await this.userRepo.findOne({
      where: { id: Number(user.id) },
      select: ["id", "email", "first_name", "last_name"],
    });
    if (!person || !complaint.accused_person_name?.trim()) return false;

    const involvedName = this.normalizePersonName(complaint.accused_person_name);
    return [
      this.normalizePersonName(
        [person.first_name, person.last_name].filter(Boolean).join(" "),
      ),
      this.normalizePersonName(person.email),
    ].includes(involvedName);
  }

  private checkAction(
    permissions: Record<string, any>,
    path: string,
  ): boolean {
    const parts = path.split(".");
    let current: any = permissions;
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (!current || typeof current !== "object") return false;
      current = current[parts[i]];
    }
    const action = parts[parts.length - 1];
    return current?.[action] === true;
  }

  private hasAnyAction(
    permissions: Record<string, any>,
    paths: string[],
  ): boolean {
    return paths.some((path) => this.checkAction(permissions, path));
  }

  private async getCasePermissions(user: User) {
    if (this.isComplaintManager(user)) {
      return {
        canList: true,
        canView: true,
        canCreate: true,
        canInvestigate: true,
        canUpdateStatus: true,
        canManageNominees: true,
        canViewNominees: true,
        canScheduleMeetings: true,
        canAddNarrative: true,
        dataScope: "org" as ComplaintCaseDataScope,
      };
    }

    const permissions = await this.permissionsService.getUserPermissions(
      Number(user.id),
    );
    if (permissions?.super_admin === true) {
      return {
        canList: true,
        canView: true,
        canCreate: true,
        canInvestigate: true,
        canUpdateStatus: true,
        canManageNominees: true,
        canViewNominees: true,
        canScheduleMeetings: true,
        canAddNarrative: true,
        dataScope: "org" as ComplaintCaseDataScope,
      };
    }

    const deptKey =
      user.department &&
      (permissions?.[user.department]?.tickets ||
        permissions?.[user.department]?.complaints)
        ? user.department
        : null;
    const moduleRoot =
      (deptKey ? permissions?.[deptKey]?.tickets : null) ||
      permissions?.admin?.tickets ||
      permissions?.admin?.complaints ||
      permissions?.tickets ||
      permissions?.complaints ||
      {};
    const casePerms =
      moduleRoot?.complaints_case ||
      permissions?.tickets?.complaints_case ||
      permissions?.complaints?.complaints_case ||
      permissions?.complaints_case ||
      {};
    const reports = casePerms.reports || moduleRoot.reports || {};
    const declaredScope = casePerms.scope || moduleRoot.scope;
    let dataScope: ComplaintCaseDataScope = "self";
    if (reports.view_all === true || casePerms.view_all === true) {
      dataScope = "org";
    } else if (reports.view_dept === true) {
      dataScope = "department";
    } else if (reports.view_team === true) {
      dataScope = "team";
    } else if (reports.view_own === true || declaredScope === "self") {
      dataScope = "self";
    } else if (declaredScope === "org") {
      dataScope = "org";
    } else if (declaredScope === "department") {
      dataScope = "department";
    } else if (
      declaredScope === "team" ||
      declaredScope === "team_all" ||
      declaredScope === "team_direct"
    ) {
      dataScope = "team";
    } else if (
      [
        UserRole.DEPT_HEAD,
        UserRole.MANAGER,
        UserRole.ASSISTANT_MANAGER,
        UserRole.SYSTEM_ADMIN,
      ].includes(user.role) &&
      user.department
    ) {
      dataScope = "department";
    } else if (
      user.role === UserRole.TEAM_LEAD ||
      user.role === UserRole.COORDINATOR
    ) {
      dataScope = "team";
    }

    const has = (action: string, fallbacks: string[] = []) =>
      casePerms[action] === true ||
      this.hasAnyAction(permissions, fallbacks);

    return {
      canList: has("list_view", [
        "tickets.complaints_case.list_view",
        "tickets.complaints_case.view",
      ]),
      canView: has("view", ["tickets.complaints_case.view"]),
      canCreate: has("create", ["tickets.complaints_case.create"]),
      canInvestigate: has("investigate", [
        "tickets.complaints_case.investigate",
      ]),
      canUpdateStatus: has("update_status", [
        "tickets.complaints_case.update_status",
        "tickets.complaints_case.investigate",
      ]),
      canManageNominees: has("manage_nominees", [
        "tickets.complaints_case.manage_nominees",
        "tickets.complaints_case.investigate",
      ]),
      canViewNominees: has("view_nominees", [
        "tickets.complaints_case.view_nominees",
        "tickets.complaints_case.view",
      ]),
      canScheduleMeetings: has("schedule_meetings", [
        "tickets.complaints_case.schedule_meetings",
        "tickets.complaints_case.investigate",
      ]),
      canAddNarrative: has("add_narrative", [
        "tickets.complaints_case.add_narrative",
        "tickets.complaints_case.investigate",
      ]),
      dataScope,
    };
  }

  private assertCaseRecord(complaint: Complaint | null): Complaint {
    if (!complaint) {
      throw new NotFoundException("Complaint not found");
    }
    if (complaint.type !== ComplaintKind.COMPLAINT) {
      throw new BadRequestException("This record is not a grievance complaint");
    }
    if (!complaint.complaint_workflow_status) {
      throw new BadRequestException(
        "This record does not use the grievance workflow",
      );
    }
    return complaint;
  }

  private async getCaseVisibilityContext(
    user: User,
    perms: { dataScope: ComplaintCaseDataScope },
  ): Promise<ComplaintCaseVisibilityContext> {
    const userId = Number(user.id);
    const userIds =
      perms.dataScope === "team"
        ? Array.from(
            new Set([
              userId,
              ...(await this.dataScopeService.getAllReportIds(userId)),
            ]),
          )
        : [userId];
    return { scope: perms.dataScope, userIds };
  }

  private applyCaseVisibilityFilter(
    qb: SelectQueryBuilder<Complaint>,
    alias: string,
    user: User,
    perms: { canInvestigate: boolean; dataScope: ComplaintCaseDataScope },
    context: ComplaintCaseVisibilityContext,
    accusedPersonName?: string,
  ): void {
    if (context.scope !== "org") {
      const userIdArrayParam = "caseVisibilityUserIdArray";
      qb.andWhere(
        new Brackets((scopeQb) => {
          scopeQb
            .where(`${alias}.created_by_id IN (:...caseVisibilityUserIds)`, {
              caseVisibilityUserIds: context.userIds,
            })
            .orWhere(`${alias}.reported_by_id IN (:...caseVisibilityUserIds)`, {
              caseVisibilityUserIds: context.userIds,
            })
            .orWhere(
              `${alias}.nominated_user_ids && :${userIdArrayParam}::int[]`,
              { [userIdArrayParam]: context.userIds },
            )
            .orWhere(
              `${alias}.investigator_ids && :${userIdArrayParam}::int[]`,
              { [userIdArrayParam]: context.userIds },
            );

          if (accusedPersonName) {
            scopeQb.orWhere(
              `(
                ${this.accusedPersonNameExpression(alias)} = :caseVisibilityAccusedPersonName
                AND COALESCE(${alias}.hide_complainer_identity, false) = false
              )`,
              { caseVisibilityAccusedPersonName: accusedPersonName },
            );
          }

          if (context.scope === "department" && user.department) {
            scopeQb
              .orWhere(
                `${alias}.department::text = :caseVisibilityDepartmentText`,
                {
                  caseVisibilityDepartmentText: String(user.department),
                },
              )
              .orWhere(
                `EXISTS (
                  SELECT 1
                  FROM unnest(${alias}.nominated_departments)
                    AS case_nominated_department(department)
                  WHERE case_nominated_department.department::text = :caseVisibilityDepartmentText
                )`,
                {
                  caseVisibilityDepartmentText: String(user.department),
                },
              );
          }
        }),
      );
    }

    if (!perms.canInvestigate && !this.isComplaintManager(user)) {
      qb.andWhere(
        new Brackets((privacyQb) => {
          privacyQb
            .where(`COALESCE(${alias}.hide_complainer_identity, false) = false`)
            .orWhere(`${alias}.created_by_id = :caseVisibilityPrivacyUserId`, {
              caseVisibilityPrivacyUserId: Number(user.id),
            });
        }),
      );
    }
  }

  private isStakeholder(
    user: User,
    complaint: Complaint,
    userIds: number[] = [Number(user.id)],
  ): boolean {
    const allowedIds = new Set(userIds.map(Number));
    return [
      complaint.created_by_id,
      complaint.reported_by_id,
      ...this.normalizeIds(complaint.nominated_user_ids),
      ...this.normalizeIds(complaint.investigator_ids),
    ].some((id) => id != null && allowedIds.has(Number(id)));
  }

  private applyComplaintListViewFilter(
    qb: SelectQueryBuilder<Complaint>,
    listView: string,
    user: User,
    accusedPersonName: string,
  ): void {
    if (listView === "created_by_me") {
      qb.andWhere("c.created_by_id = :complaintListCreatorId", {
        complaintListCreatorId: Number(user.id),
      });
    } else if (listView === "assigned_to_me") {
      qb.andWhere(
        ":complaintListInvestigatorId = ANY(c.investigator_ids)",
        { complaintListInvestigatorId: Number(user.id) },
      );
    } else if (listView === "against_me") {
      if (accusedPersonName) {
        qb.andWhere(
          `${this.accusedPersonNameExpression("c")} = :complaintListAccusedPersonName`,
          { complaintListAccusedPersonName: accusedPersonName },
        );
        qb.andWhere("COALESCE(c.hide_complainer_identity, false) = false");
      } else {
        qb.andWhere("1 = 0");
      }
    }
  }

  private canSeeComplainerIdentity(
    user: User,
    complaint: Complaint,
    perms: { canInvestigate: boolean },
  ): boolean {
    return (
      !complaint.hide_complainer_identity ||
      complaint.created_by_id === Number(user.id) ||
      this.isAdmin(user) ||
      perms.canInvestigate
    );
  }

  private async assertCanView(user: User, complaint: Complaint): Promise<void> {
    const perms = await this.getCasePermissions(user);
    if (
      complaint.hide_complainer_identity &&
      !this.canSeeComplainerIdentity(user, complaint, perms)
    ) {
      throw new ForbiddenException(
        "This complaint is confidential to its submitter and complaint officers",
      );
    }
    const context = await this.getCaseVisibilityContext(user, perms);
    const isDepartmentRecord =
      context.scope === "department" &&
      !!user.department &&
      (String(complaint.department).toLowerCase() ===
        String(user.department).toLowerCase() ||
        (complaint.nominated_departments || []).some(
          (department) =>
            String(department).toLowerCase() ===
            String(user.department).toLowerCase(),
        ));
    const isAccusedPerson =
      !complaint.hide_complainer_identity &&
      (await this.isAccusedPerson(complaint, user));
    if (
      context.scope === "org" ||
      isDepartmentRecord ||
      this.isStakeholder(user, complaint, context.userIds) ||
      isAccusedPerson
    ) {
      return;
    }
    throw new ForbiddenException("You do not have permission to view this complaint");
  }

  private async logInvestigation(
    complaintId: number,
    user: User | null,
    action: ComplaintInvestigationAction,
    remarks: string,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    await this.investigationLogRepo.save(
      this.investigationLogRepo.create({
        complaint_id: complaintId,
        action,
        remarks,
        metadata: metadata || null,
        performed_by_id: user?.id ?? null,
      }),
    );
  }

  private async logActivity(
    complaint: Complaint,
    user: User | null,
    action: string,
    details?: Record<string, unknown>,
  ): Promise<void> {
    await this.activityRepo.save(
      this.activityRepo.create({
        complaint,
        action,
        title: complaint.title,
        details: details || {},
        performed_by: user || null,
      }),
    );
  }

  private async notifyUsers(
    complaint: Complaint,
    userIds: number[],
    title: string,
    message: string,
    event: string,
    actor?: User,
  ): Promise<void> {
    let recipients = this.normalizeIds(userIds);
    if (complaint.hide_complainer_identity) {
      recipients = recipients.filter(
        (id) => id === Number(complaint.created_by_id),
      );
    }
    if (!recipients.length) return;
    try {
      await this.notificationsService.create(
        {
          title,
          message,
          type: NotificationType.TASK,
          link: `/complaints/view/${complaint.id}`,
          metadata: {
            complaint_id: complaint.id,
            complaint_code: complaint.complaint_code,
            event,
          },
        },
        recipients,
        actor,
      );
    } catch (err: any) {
      this.logger.warn(`Notification failed (${event}): ${err?.message}`);
    }
  }

  async create(dto: CreateGeneralComplaintDto, user: User): Promise<Complaint> {
    const perms = await this.getCasePermissions(user);
    if (!perms.canCreate) {
      throw new ForbiddenException("You do not have permission to create complaints");
    }

    if (!dto.accused_person_name?.trim()) {
      throw new BadRequestException("Person involved is required");
    }

    if (
      dto.complaint_category === ComplaintCategory.OTHER &&
      !dto.complaint_category_custom?.trim()
    ) {
      throw new BadRequestException(
        "Custom category is required when category is Other",
      );
    }

    if (!dto.nominated_departments?.length) {
      throw new BadRequestException("At least one nominated department is required");
    }

    if (dto.related_issue_id) {
      const related = await this.complaintsService.findIssueSummaryIfAccessible(
        dto.related_issue_id,
        user,
      );
      if (!related) {
        throw new BadRequestException(
          "Related issue not found or you do not have access to it",
        );
      }
    }

    const createdAt = new Date();
    const code = await generateComplaintReferenceCode(
      this.complaintRepo,
      "CMP",
      dto.department,
      createdAt,
    );
    const nominatedUsers = this.normalizeIds(dto.nominated_user_ids);

    const complaint = this.complaintRepo.create({
      title: dto.title.trim(),
      description: dto.description?.trim() || "",
      complainer_narrative:
        dto.complainer_narrative?.trim() || dto.description?.trim() || "",
      department: dto.department,
      type: ComplaintKind.COMPLAINT,
      scope: dto.scope || ComplaintScope.INTERNAL,
      complaint_type: ComplaintType.ONE_TIME,
      status: ComplaintStatus.OPEN,
      complaint_workflow_status: ComplaintWorkflowStatus.SUBMITTED,
      complaint_code: code,
      complaint_category: dto.complaint_category,
      complaint_category_custom:
        dto.complaint_category === ComplaintCategory.OTHER
          ? dto.complaint_category_custom?.trim() || null
          : null,
      accused_person_name: dto.accused_person_name?.trim() || null,
      hide_complainer_identity: dto.hide_complainer_identity ?? false,
      nominated_departments: dto.nominated_departments,
      nominated_user_ids: nominatedUsers.length ? nominatedUsers : null,
      related_issue_id: dto.related_issue_id || null,
      project_name: dto.project_name?.trim() || null,
      submission_channel: dto.submission_channel || "internal",
      created_by_id: user.id,
      reported_by_id: user.id,
      created_at: createdAt,
    });

    const saved = await this.complaintRepo.save(complaint);
    await this.logActivity(saved, user, "complaint_submitted", {
      complaint_code: code,
      category: dto.complaint_category,
    });
    await this.logInvestigation(
      saved.id,
      user,
      ComplaintInvestigationAction.STATUS_CHANGE,
      "Complaint submitted",
      { status: ComplaintWorkflowStatus.SUBMITTED },
    );

    if (nominatedUsers.length && !saved.hide_complainer_identity) {
      await this.notifyUsers(
        saved,
        nominatedUsers,
        "Complaint nomination",
        `You have been nominated in complaint ${code}: ${saved.title}`,
        "nominee_added",
        user,
      );
    }

    return this.findOne(saved.id, user);
  }

  async findAll(payload: any, user: User) {
    const perms = await this.getCasePermissions(user);
    const visibility = await this.getCaseVisibilityContext(user, perms);

    const page = Number(payload?.pagination?.page) || 1;
    const pageSize = Number(payload?.pagination?.pageSize) || 10;
    const sortField = payload?.pagination?.sortField || "created_at";
    const sortOrder =
      String(payload?.pagination?.sortOrder || "DESC").toUpperCase() === "ASC"
        ? "ASC"
        : "DESC";
    const filters = payload?.filters || {};
    const listView = [
      "created_by_me",
      "against_me",
      "assigned_to_me",
    ].includes(filters.complaint_list_view)
      ? filters.complaint_list_view
      : "all";
    const accusedPersonName =
      listView === "against_me"
        ? await this.getAccusedPersonNameForUser(user)
        : "";

    const qb = this.complaintRepo
      .createQueryBuilder("c")
      .where("c.type = :kind", { kind: ComplaintKind.COMPLAINT })
      .andWhere("c.complaint_workflow_status IS NOT NULL");
    this.applyCaseVisibilityFilter(
      qb,
      "c",
      user,
      perms,
      visibility,
      accusedPersonName || undefined,
    );
    this.applyComplaintListViewFilter(qb, listView, user, accusedPersonName);

    if (filters.complaint_workflow_status) {
      qb.andWhere("c.complaint_workflow_status = :ws", {
        ws: filters.complaint_workflow_status,
      });
    }
    if (filters.complaint_category) {
      qb.andWhere("c.complaint_category = :cat", {
        cat: filters.complaint_category,
      });
    }
    if (filters.department) {
      qb.andWhere(":dept = ANY(c.nominated_departments)", {
        dept: filters.department,
      });
    }
    if (filters.search?.trim()) {
      const term = `%${filters.search.trim()}%`;
      qb.andWhere(
        new Brackets((sub) => {
          sub
            .where("c.title ILIKE :term", { term })
            .orWhere("c.description ILIKE :term", { term })
            .orWhere("c.complaint_code ILIKE :term", { term });
        }),
      );
    }

    const allowedSort = new Set([
      "created_at",
      "updated_at",
      "title",
      "complaint_workflow_status",
      "complaint_category",
    ]);
    const orderField = allowedSort.has(sortField) ? sortField : "created_at";
    qb.orderBy(`c.${orderField}`, sortOrder as "ASC" | "DESC");

    const total = await qb.getCount();
    const data = await qb
      .skip((page - 1) * pageSize)
      .take(pageSize)
      .getMany();

    const visibleData = data.map((complaint) =>
      this.canSeeComplainerIdentity(user, complaint, perms)
        ? complaint
        : {
            ...complaint,
            created_by_id: null,
            reported_by_id: null,
          },
    );

    const statusCounts: Record<string, number> = {};
    for (const status of Object.values(ComplaintWorkflowStatus)) {
      const countQb = this.complaintRepo
        .createQueryBuilder("c")
        .where("c.type = :kind", { kind: ComplaintKind.COMPLAINT })
        .andWhere("c.complaint_workflow_status = :status", { status });
      this.applyCaseVisibilityFilter(
        countQb,
        "c",
        user,
        perms,
        visibility,
        accusedPersonName || undefined,
      );
      this.applyComplaintListViewFilter(
        countQb,
        listView,
        user,
        accusedPersonName,
      );
      statusCounts[status] = await countQb.getCount();
    }

    return {
      data: visibleData,
      pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
      statusCounts,
    };
  }

  async findOne(id: number, user: User): Promise<Complaint> {
    const complaint = await this.complaintRepo.findOne({
      where: { id, type: ComplaintKind.COMPLAINT },
      relations: [
        "attachments",
        "comments",
        "comments.author",
        "created_by",
        "activities",
      ],
    });
    this.assertCaseRecord(complaint);
    await this.assertCanView(user, complaint!);

    const meetings = await this.meetingRepo.find({
      where: { complaint_id: id },
      order: { scheduled_at: "DESC" },
    });
    const investigationLogs = await this.investigationLogRepo.find({
      where: { complaint_id: id },
      relations: ["performed_by"],
      order: { created_at: "DESC" },
    });

    let relatedIssue = null;
    if (complaint!.related_issue_id) {
      relatedIssue =
        await this.complaintsService.findIssueSummaryIfAccessible(
          complaint!.related_issue_id,
          user,
        );
    }

    const perms = await this.getCasePermissions(user);
    const isComplainant =
      Number(complaint!.created_by_id) === Number(user.id) ||
      Number(complaint!.reported_by_id) === Number(user.id);
    const isAccusedPerson = await this.isAccusedPerson(complaint!, user);
    const result: any = {
      ...complaint,
      meetings,
      investigation_logs: investigationLogs,
      related_issue: relatedIssue,
      is_accused_person: isAccusedPerson,
      is_complainant: isComplainant,
      permissions: {
        ...perms,
        isStakeholder: this.isStakeholder(user, complaint!),
      },
    };

    const canIdentify = this.canSeeComplainerIdentity(user, complaint!, perms);
    const canSeeInternalComments =
      (perms.canInvestigate || this.isAdmin(user)) &&
      !isComplainant &&
      !isAccusedPerson;
    result.comments = (complaint!.comments || [])
      .filter((comment) => canSeeInternalComments || !comment.is_internal)
      .map((comment) => {
        if (
          !canIdentify &&
          Number(comment.author?.id) === Number(complaint!.created_by_id)
        ) {
          return { ...comment, author: null };
        }
        return comment;
      });
    result.activities = (complaint!.activities || []).filter(
      (activity) =>
        canSeeInternalComments ||
        activity.action !== "complaint_comment_added" ||
        !activity.details?.is_internal,
    );
    if (!canSeeInternalComments) {
      result.investigation_logs = investigationLogs
        .filter((log) => log.action === ComplaintInvestigationAction.STATUS_CHANGE)
        .map((log) => ({
          id: log.id,
          action: log.action,
          created_at: log.created_at,
          metadata: {
            status: log.metadata?.status,
            to: log.metadata?.to,
          },
        }));
    }
    if (!canIdentify) {
      result.created_by_id = null;
      result.reported_by_id = null;
      result.created_by = null;
      result.reported_by = null;
    }

    if (!perms.canViewNominees && !this.isStakeholder(user, complaint!)) {
      result.nominated_departments = [];
      result.nominated_user_ids = [];
      if (!perms.canManageNominees) {
        result.investigator_ids = [];
      }
    }

    return result;
  }

  async updateCase(
    id: number,
    dto: UpdateComplaintCaseDto,
    user: User,
  ): Promise<Complaint> {
    const complaint = await this.complaintRepo.findOne({
      where: { id, type: ComplaintKind.COMPLAINT },
    });
    this.assertCaseRecord(complaint);
    await this.assertCanView(user, complaint!);

    const perms = await this.getCasePermissions(user);
    if (
      !perms.canInvestigate &&
      complaint!.created_by_id !== user.id &&
      !this.isAdmin(user)
    ) {
      throw new ForbiddenException("You cannot update this complaint");
    }
    if (
      dto.hide_complainer_identity != null &&
      Number(complaint!.created_by_id) !== Number(user.id)
    ) {
      throw new ForbiddenException(
        "Only the complainant can change the identity confidentiality setting",
      );
    }
    if (
      dto.department != null &&
      Number(complaint!.created_by_id) !== Number(user.id)
    ) {
      throw new ForbiddenException(
        "Only the complainant can change the submitting department",
      );
    }
    if (
      dto.accused_person_name != null &&
      !dto.accused_person_name.trim()
    ) {
      throw new BadRequestException("Person involved is required");
    }
    if (
      dto.nominated_departments != null &&
      dto.nominated_departments.length === 0
    ) {
      throw new BadRequestException("At least one nominated department is required");
    }
    const nextCategory = dto.complaint_category ?? complaint!.complaint_category;
    const nextCustomCategory =
      dto.complaint_category_custom ?? complaint!.complaint_category_custom;
    if (
      nextCategory === ComplaintCategory.OTHER &&
      !nextCustomCategory?.trim()
    ) {
      throw new BadRequestException(
        "Custom category is required when category is Other",
      );
    }
    if (dto.complainer_narrative != null) {
      if (
        Number(complaint!.created_by_id) !== Number(user.id) &&
        !perms.canAddNarrative &&
        !this.isAdmin(user)
      ) {
        throw new ForbiddenException("You cannot update complainer narrative");
      }
    }
    if (dto.related_issue_id != null) {
      const related = await this.complaintsService.findIssueSummaryIfAccessible(
        dto.related_issue_id,
        user,
      );
      if (!related) {
        throw new BadRequestException(
          "Related issue not found or you do not have access to it",
        );
      }
    }

    const previousNominatedUsers = this.normalizeIds(
      complaint!.nominated_user_ids,
    );
    const nextNominatedUsers =
      dto.nominated_user_ids != null
        ? this.normalizeIds(dto.nominated_user_ids)
        : previousNominatedUsers;

    Object.assign(complaint!, {
      ...(dto.title != null ? { title: dto.title.trim() } : {}),
      ...(dto.description != null ? { description: dto.description.trim() } : {}),
      ...(dto.complainer_narrative != null
        ? { complainer_narrative: dto.complainer_narrative.trim() }
        : {}),
      ...(dto.department != null ? { department: dto.department } : {}),
      ...(dto.complaint_category != null
        ? { complaint_category: dto.complaint_category }
        : {}),
      ...(dto.complaint_category != null ||
      dto.complaint_category_custom != null
        ? {
            complaint_category_custom:
              nextCategory === ComplaintCategory.OTHER
                ? nextCustomCategory?.trim() || null
                : null,
          }
        : {}),
      ...(dto.project_name != null ? { project_name: dto.project_name.trim() } : {}),
      ...(dto.accused_person_name != null
        ? { accused_person_name: dto.accused_person_name.trim() || null }
        : {}),
      ...(dto.hide_complainer_identity != null
        ? { hide_complainer_identity: dto.hide_complainer_identity }
        : {}),
      ...(dto.related_issue_id !== undefined
        ? { related_issue_id: dto.related_issue_id }
        : {}),
      ...(dto.nominated_departments != null
        ? { nominated_departments: [...new Set(dto.nominated_departments)] }
        : {}),
      ...(dto.nominated_user_ids != null
        ? { nominated_user_ids: nextNominatedUsers.length ? nextNominatedUsers : null }
        : {}),
      updated_by_id: user.id,
    });

    await this.complaintRepo.save(complaint!);
    await this.logActivity(complaint!, user, "complaint_updated");
    if (dto.complainer_narrative != null) {
      await this.logInvestigation(
        id,
        user,
        ComplaintInvestigationAction.NARRATIVE_UPDATE,
        "Complainer narrative updated",
      );
    }
    if (dto.nominated_departments != null || dto.nominated_user_ids != null) {
      await this.logInvestigation(
        id,
        user,
        ComplaintInvestigationAction.NOMINEE_UPDATE,
        "Nominees updated",
        {
          nominated_departments: complaint!.nominated_departments,
          nominated_user_ids: complaint!.nominated_user_ids,
        },
      );
    }
    const newUsers = nextNominatedUsers.filter(
      (uid) => !previousNominatedUsers.includes(uid),
    );
    if (newUsers.length && !complaint!.hide_complainer_identity) {
      await this.notifyUsers(
        complaint!,
        newUsers,
        "Complaint nomination",
        `You have been nominated in complaint ${complaint!.complaint_code}`,
        "nominee_added",
        user,
      );
    }
    return this.findOne(id, user);
  }

  async updateWorkflowStatus(
    id: number,
    dto: UpdateComplaintWorkflowStatusDto,
    user: User,
  ): Promise<Complaint> {
    const complaint = await this.complaintRepo.findOne({
      where: { id, type: ComplaintKind.COMPLAINT },
    });
    this.assertCaseRecord(complaint);
    await this.assertCanView(user, complaint!);
    const isExcludedViewer =
      Number(complaint!.created_by_id) === Number(user.id) ||
      Number(complaint!.reported_by_id) === Number(user.id) ||
      (await this.isAccusedPerson(complaint!, user));
    if (isExcludedViewer) {
      throw new ForbiddenException(
        "Complainants and the person involved cannot update complaint status.",
      );
    }

    const isAssignedInvestigator = this.normalizeIds(
      complaint!.investigator_ids,
    ).includes(Number(user.id));
    if (!this.isComplaintManager(user) && !isAssignedInvestigator) {
      throw new ForbiddenException(
        "Only complaint managers and assigned investigators can update status.",
      );
    }

    const previous = complaint!.complaint_workflow_status;
    complaint!.complaint_workflow_status = dto.status;
    if (dto.resolution_summary) {
      complaint!.resolution_summary = dto.resolution_summary.trim();
    }
    complaint!.updated_by_id = user.id;

    if (
      dto.status === ComplaintWorkflowStatus.RESOLVED ||
      dto.status === ComplaintWorkflowStatus.CLOSED ||
      dto.status === ComplaintWorkflowStatus.CLOSED_REJECTED
    ) {
      complaint!.status = ComplaintStatus.CLOSED;
      complaint!.completed_date = new Date();
    } else if (dto.status === ComplaintWorkflowStatus.CANCELLED) {
      complaint!.status = ComplaintStatus.CANCELLED;
      complaint!.completed_date = new Date();
    } else if (
      dto.status === ComplaintWorkflowStatus.UNDER_REVIEW ||
      dto.status === ComplaintWorkflowStatus.INVESTIGATING ||
      dto.status === ComplaintWorkflowStatus.PENDING_INFORMATION ||
      dto.status === ComplaintWorkflowStatus.ESCALATED ||
      dto.status === ComplaintWorkflowStatus.DECISION_MADE
    ) {
      complaint!.status = ComplaintStatus.IN_PROGRESS;
    } else if (
      dto.status === ComplaintWorkflowStatus.ACKNOWLEDGED ||
      dto.status === ComplaintWorkflowStatus.SUBMITTED
    ) {
      complaint!.status = ComplaintStatus.OPEN;
    }

    await this.complaintRepo.save(complaint!);
    await this.logInvestigation(
      id,
      user,
      ComplaintInvestigationAction.STATUS_CHANGE,
      dto.remarks || `Status changed to ${dto.status}`,
      { from: previous, to: dto.status },
    );

    const notifyIds = this.normalizeIds([
      complaint!.created_by_id,
      ...(complaint!.nominated_user_ids || []),
      ...(complaint!.investigator_ids || []),
    ]);
    await this.notifyUsers(
      complaint!,
      notifyIds,
      "Complaint status updated",
      `Complaint ${complaint!.complaint_code} is now ${dto.status.replace(/_/g, " ")}`,
      "status_change",
      user,
    );

    return this.findOne(id, user);
  }

  async manageNominees(
    id: number,
    dto: ManageComplaintNomineesDto,
    user: User,
  ): Promise<Complaint> {
    const complaint = await this.complaintRepo.findOne({
      where: { id, type: ComplaintKind.COMPLAINT },
    });
    this.assertCaseRecord(complaint);
    await this.assertCanView(user, complaint!);
    if (
      Number(complaint!.created_by_id) === Number(user.id) ||
      Number(complaint!.reported_by_id) === Number(user.id) ||
      (await this.isAccusedPerson(complaint!, user))
    ) {
      throw new ForbiddenException(
        "Complainants and the person involved cannot manage complaint assignments.",
      );
    }
    if (!this.isComplaintManager(user)) {
      throw new ForbiddenException(
        "Only a CEO or admin can manage complaint assignments.",
      );
    }
    if (this.normalizeIds(complaint!.investigator_ids).includes(Number(user.id))) {
      throw new ForbiddenException(
        "Assigned investigators cannot change their own assignment.",
      );
    }

    const previousUsers = this.normalizeIds(complaint!.nominated_user_ids);
    if (dto.nominated_departments != null) {
      if (!dto.nominated_departments.length) {
        throw new BadRequestException("At least one nominated department is required");
      }
      complaint!.nominated_departments = dto.nominated_departments;
    }
    if (dto.nominated_user_ids != null) {
      complaint!.nominated_user_ids = this.normalizeIds(dto.nominated_user_ids);
    }
    if (dto.investigator_ids != null) {
      complaint!.investigator_ids = this.normalizeIds(dto.investigator_ids);
    }
    complaint!.updated_by_id = user.id;
    await this.complaintRepo.save(complaint!);

    const newUsers = this.normalizeIds(complaint!.nominated_user_ids).filter(
      (uid) => !previousUsers.includes(uid),
    );
    if (newUsers.length && !complaint!.hide_complainer_identity) {
      await this.notifyUsers(
        complaint!,
        newUsers,
        "Complaint nomination",
        `You have been nominated in complaint ${complaint!.complaint_code}`,
        "nominee_added",
        user,
      );
    }

    await this.logInvestigation(
      id,
      user,
      ComplaintInvestigationAction.NOMINEE_UPDATE,
      "Nominees updated",
      {
        nominated_departments: complaint!.nominated_departments,
        nominated_user_ids: complaint!.nominated_user_ids,
        investigator_ids: complaint!.investigator_ids,
      },
    );

    return this.findOne(id, user);
  }

  async updateNarratives(
    id: number,
    dto: UpdateComplaintNarrativesDto,
    user: User,
  ): Promise<Complaint> {
    const complaint = await this.complaintRepo.findOne({
      where: { id, type: ComplaintKind.COMPLAINT },
    });
    this.assertCaseRecord(complaint);
    await this.assertCanView(user, complaint!);

    const perms = await this.getCasePermissions(user);
    const isCreator = complaint!.created_by_id === user.id;

    if (dto.complainer_narrative != null) {
      if (!isCreator && !perms.canAddNarrative && !this.isAdmin(user)) {
        throw new ForbiddenException("You cannot update complainer narrative");
      }
      complaint!.complainer_narrative = dto.complainer_narrative.trim();
    }
    if (dto.accused_narrative != null) {
      if (!perms.canAddNarrative && !this.isAdmin(user)) {
        throw new ForbiddenException("You cannot update accused narrative");
      }
      complaint!.accused_narrative = dto.accused_narrative.trim();
    }
    complaint!.updated_by_id = user.id;
    await this.complaintRepo.save(complaint!);

    await this.logInvestigation(
      id,
      user,
      ComplaintInvestigationAction.NARRATIVE_UPDATE,
      "Narratives updated",
    );

    return this.findOne(id, user);
  }

  async addInvestigationLog(
    id: number,
    dto: AddInvestigationLogDto,
    user: User,
  ): Promise<ComplaintInvestigationLog> {
    const perms = await this.getCasePermissions(user);
    if (!perms.canInvestigate) {
      throw new ForbiddenException("You do not have permission to add investigation remarks");
    }

    const complaint = await this.complaintRepo.findOne({
      where: { id, type: ComplaintKind.COMPLAINT },
    });
    this.assertCaseRecord(complaint);
    await this.assertCanView(user, complaint!);

    const log = await this.investigationLogRepo.save(
      this.investigationLogRepo.create({
        complaint_id: id,
        action: dto.action || ComplaintInvestigationAction.REMARK,
        remarks: dto.remarks.trim(),
        performed_by_id: user.id,
      }),
    );

    return log;
  }

  async addCaseComment(
    id: number,
    dto: AddComplaintCaseCommentDto,
    user: User,
  ): Promise<ComplaintComment> {
    const complaint = await this.complaintRepo.findOne({
      where: { id, type: ComplaintKind.COMPLAINT },
    });
    this.assertCaseRecord(complaint);
    await this.assertCanView(user, complaint!);

    const perms = await this.getCasePermissions(user);
    const isComplainant =
      Number(complaint!.created_by_id) === Number(user.id) ||
      Number(complaint!.reported_by_id) === Number(user.id);
    const isAccusedPerson = await this.isAccusedPerson(complaint!, user);
    const isOfficer =
      (perms.canInvestigate || this.isAdmin(user)) &&
      !isComplainant &&
      !isAccusedPerson;
    const content = dto.content.trim();
    if (!content) {
      throw new BadRequestException("Message is required");
    }
    if (!isComplainant && !isOfficer) {
      throw new ForbiddenException(
        "Only the complainant or a complaint officer can reply",
      );
    }
    if (dto.is_internal && !isOfficer) {
      throw new ForbiddenException(
        "Only complaint officers can add internal notes",
      );
    }

    const saved = await this.commentRepo.save(
      this.commentRepo.create({
        complaint: complaint!,
        content,
        author: user,
        is_internal: dto.is_internal === true,
        mentioned_user_ids: null,
      }),
    );
    await this.logActivity(complaint!, user, "complaint_comment_added", {
      is_internal: saved.is_internal,
    });

    if (!saved.is_internal) {
      const recipients = isComplainant
        ? [
            ...(complaint!.nominated_user_ids || []),
            ...(complaint!.investigator_ids || []),
          ]
        : [complaint!.created_by_id];
      await this.notifyUsers(
        complaint!,
        recipients,
        "New complaint reply",
        `There is a new reply on complaint ${complaint!.complaint_code}`,
        "comment_added",
        user,
      );
    }

    const result = await this.commentRepo.findOne({
      where: { id: saved.id },
      relations: ["author"],
    });
    return result || saved;
  }

  async listMeetings(id: number, user: User): Promise<ComplaintMeeting[]> {
    await this.findOne(id, user);
    return this.meetingRepo.find({
      where: { complaint_id: id },
      order: { scheduled_at: "DESC" },
    });
  }

  async createMeeting(
    id: number,
    dto: CreateComplaintMeetingDto,
    user: User,
  ): Promise<ComplaintMeeting> {
    const perms = await this.getCasePermissions(user);
    if (!perms.canScheduleMeetings) {
      throw new ForbiddenException("You do not have permission to schedule meetings");
    }

    const complaint = await this.complaintRepo.findOne({
      where: { id, type: ComplaintKind.COMPLAINT },
    });
    this.assertCaseRecord(complaint);
    await this.assertCanView(user, complaint!);

    const attendeeUsers = this.normalizeIds(dto.attendee_user_ids);
    const meeting = await this.meetingRepo.save(
      this.meetingRepo.create({
        complaint_id: id,
        scheduled_at: new Date(dto.scheduled_at),
        duration_minutes: dto.duration_minutes || 60,
        location: dto.location?.trim() || null,
        agenda: dto.agenda?.trim() || null,
        attendee_user_ids: attendeeUsers.length ? attendeeUsers : null,
        attendee_departments: dto.attendee_departments?.length
          ? dto.attendee_departments
          : null,
        created_by_id: user.id,
      }),
    );

    await this.logInvestigation(
      id,
      user,
      ComplaintInvestigationAction.MEETING_SCHEDULED,
      `Meeting scheduled for ${dto.scheduled_at}`,
      { meeting_id: meeting.id },
    );

    const notifyIds = this.normalizeIds([
      ...attendeeUsers,
      ...(complaint!.nominated_user_ids || []),
    ]);
    await this.notifyUsers(
      complaint!,
      notifyIds,
      "Complaint meeting scheduled",
      `Meeting scheduled for complaint ${complaint!.complaint_code} at ${new Date(dto.scheduled_at).toLocaleString()}`,
      "meeting_scheduled",
      user,
    );

    return meeting;
  }

  async updateMeeting(
    complaintId: number,
    meetingId: number,
    dto: UpdateComplaintMeetingDto,
    user: User,
  ): Promise<ComplaintMeeting> {
    const perms = await this.getCasePermissions(user);
    if (!perms.canScheduleMeetings) {
      throw new ForbiddenException("You do not have permission to update meetings");
    }

    const complaint = await this.complaintRepo.findOne({
      where: { id: complaintId, type: ComplaintKind.COMPLAINT },
    });
    this.assertCaseRecord(complaint);
    await this.assertCanView(user, complaint!);

    const meeting = await this.meetingRepo.findOne({
      where: { id: meetingId, complaint_id: complaintId },
    });
    if (!meeting) throw new NotFoundException("Meeting not found");

    Object.assign(meeting, {
      ...(dto.scheduled_at != null ? { scheduled_at: new Date(dto.scheduled_at) } : {}),
      ...(dto.duration_minutes != null ? { duration_minutes: dto.duration_minutes } : {}),
      ...(dto.location != null ? { location: dto.location.trim() } : {}),
      ...(dto.agenda != null ? { agenda: dto.agenda.trim() } : {}),
      ...(dto.discussion_notes != null
        ? { discussion_notes: dto.discussion_notes.trim() }
        : {}),
      ...(dto.status != null ? { status: dto.status } : {}),
      ...(dto.attendee_user_ids != null
        ? { attendee_user_ids: this.normalizeIds(dto.attendee_user_ids) }
        : {}),
      ...(dto.attendee_departments != null
        ? { attendee_departments: dto.attendee_departments }
        : {}),
    });

    const saved = await this.meetingRepo.save(meeting);

    if (dto.status === ComplaintMeetingStatus.COMPLETED) {
      await this.logInvestigation(
        complaintId,
        user,
        ComplaintInvestigationAction.MEETING_COMPLETED,
        dto.discussion_notes || "Meeting completed",
        { meeting_id: meetingId },
      );
    }

    return saved;
  }

  async trackByCode(code: string) {
    const normalized = String(code || "").trim().toUpperCase();
    const complaint = await this.complaintRepo.findOne({
      where: { complaint_code: normalized, type: ComplaintKind.COMPLAINT },
      select: [
        "id",
        "complaint_code",
        "title",
        "complaint_workflow_status",
        "complaint_category",
        "created_at",
        "updated_at",
        "resolution_summary",
      ],
    });
    if (!complaint) {
      throw new NotFoundException("Complaint not found for this reference code");
    }

    const logs = await this.investigationLogRepo.find({
      where: {
        complaint_id: complaint.id,
        action: ComplaintInvestigationAction.STATUS_CHANGE,
      },
      order: { created_at: "ASC" },
      select: ["action", "remarks", "metadata", "created_at"],
    });

    const meetingsCount = await this.meetingRepo.count({
      where: { complaint_id: complaint.id },
    });

    return {
      complaint_code: complaint.complaint_code,
      title: complaint.title,
      status: complaint.complaint_workflow_status,
      category: complaint.complaint_category,
      created_at: complaint.created_at,
      updated_at: complaint.updated_at,
      resolution_summary: complaint.resolution_summary,
      status_history: logs,
      meetings_count: meetingsCount,
    };
  }

  getCategories() {
    return Object.values(ComplaintCategory).map((value) => ({
      value,
      label: value.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
    }));
  }

  getWorkflowStatuses() {
    return COMPLAINT_WORKFLOW_STATUS_OPTIONS;
  }

  async listForLookup(
    params: EntityLookupParams | undefined,
    user: User,
  ): Promise<LookupOption[]> {
    const perms = await this.getCasePermissions(user);
    const visibility = await this.getCaseVisibilityContext(user, perms);
    return listEntityLookup(
      this.complaintRepo,
      {
        profile: LOOKUP_PROFILES.complaint_cases,
        searchFields: ["title"],
        labelFallback: (row) => `#${row.id}`,
        extraWhere: (qb, alias) => {
          qb.andWhere(`${alias}.type = :lookupComplaintKind`, {
            lookupComplaintKind: ComplaintKind.COMPLAINT,
          });
          this.applyCaseVisibilityFilter(
            qb,
            alias,
            user,
            perms,
            visibility,
          );
        },
      },
      params,
    );
  }
}
