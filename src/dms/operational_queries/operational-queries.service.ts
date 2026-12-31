import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  forwardRef,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { OperationalQuery } from "./entities/operational-query.entity";
import { OperationalQueryActivity } from "./entities/operational-query-activity.entity";
import { CreateOperationalQueryDto } from "./dto/create-operational-query.dto";
import { DonationBoxService } from "../donation_box/donation-box.service";
import { NotificationsService } from "../../notifications/notifications.service";
import { NotificationType } from "../../notifications/entities/notification.entity";
import { User } from "../../users/user.entity";
import { BoxStatus } from "../donation_box/entities/donation-box.entity";
import { OperationalQueryRoutingService } from "./operational-query-routing.service";
import {
  OperationalQueryActivityType,
  OperationalQueryKind,
  OperationalQueryStatus,
  getWorkflow,
  isActionalKind,
  isInformativeKind,
  listQueryKindLegend,
  listWorkflowsForUi,
} from "./operational-query.constants";

export interface OperationalQueryListParams {
  status?: string;
  subject_type?: string;
  subject_id?: number;
  action?: string;
  /** actional | informative | all — warning skipped for now */
  query_kind?: string;
  scope?: "all" | "mine" | "for_me";
  page?: number;
  pageSize?: number;
  search?: string;
  include_notices?: boolean | string;
  initiative_id?: number;
}

@Injectable()
export class OperationalQueriesService {
  constructor(
    @InjectRepository(OperationalQuery)
    private readonly queryRepo: Repository<OperationalQuery>,
    @InjectRepository(OperationalQueryActivity)
    private readonly activityRepo: Repository<OperationalQueryActivity>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @Inject(forwardRef(() => DonationBoxService))
    private readonly donationBoxService: DonationBoxService,
    private readonly notificationsService: NotificationsService,
    private readonly routingService: OperationalQueryRoutingService,
  ) {}

  /** Read-only workflow registry for the Workflows & Operations page. */
  listWorkflows() {
    return {
      kinds: listQueryKindLegend(),
      workflows: listWorkflowsForUi(),
    };
  }

  private userId(user?: { id?: number } | null): number | null {
    const id = Number(user?.id);
    return Number.isFinite(id) && id > 0 ? id : null;
  }

  private optionalInitiativeId(value: unknown): number | null {
    const id = Number(value);
    return Number.isInteger(id) && id > 0 ? id : null;
  }

  private uniqueIds(ids: Array<number | null | undefined>): number[] {
    return Array.from(
      new Set(
        (ids || [])
          .map((id) => Number(id))
          .filter((id) => Number.isInteger(id) && id > 0),
      ),
    );
  }

  private async recordActivity(params: {
    operationalQueryId: number;
    activityType: OperationalQueryActivityType | string;
    actorId?: number | null;
    message?: string | null;
    meta?: Record<string, unknown> | null;
  }): Promise<OperationalQueryActivity> {
    const row = this.activityRepo.create({
      operational_query_id: params.operationalQueryId,
      activity_type: params.activityType,
      actor_id: params.actorId ?? null,
      message: params.message?.trim() || null,
      meta: params.meta || null,
      created_by: params.actorId
        ? ({ id: params.actorId } as any)
        : undefined,
    });
    return this.activityRepo.save(row);
  }

  private async notifyUsers(
    userIds: number[],
    payload: {
      title: string;
      message: string;
      type: NotificationType;
      link: string;
      metadata?: Record<string, unknown>;
    },
    actor?: { id?: number } | null,
  ): Promise<void> {
    const ids = this.uniqueIds(userIds);
    if (!ids.length) return;
    try {
      await this.notificationsService.create(
        {
          title: payload.title,
          message: payload.message,
          type: payload.type,
          link: payload.link,
          metadata: payload.metadata || {},
        },
        ids,
        actor,
      );
    } catch (err: any) {
      console.warn(
        "Operational query notification failed:",
        err?.message || err,
      );
    }
  }

  async create(
    dto: CreateOperationalQueryDto,
    currentUser?: { id?: number },
  ): Promise<OperationalQuery> {
    const requesterId = this.userId(currentUser);
    if (!requesterId) {
      throw new ForbiddenException("Authentication required");
    }
    const workflow = getWorkflow(dto.subject_type, dto.action);
    if (!workflow) {
      throw new BadRequestException(
        `Unsupported operational query: ${dto.subject_type}.${dto.action}`,
      );
    }

    // Staff-created informative notice (managers get FYI; no approve/reject).
    if (isInformativeKind(workflow.kind)) {
      if (workflow.key !== "general.manual_notice") {
        throw new BadRequestException(
          `Informative workflow ${workflow.key} is system-generated and cannot be submitted via this endpoint`,
        );
      }
      const title = String(dto.title || "").trim();
      const reason = String(dto.reason || "").trim();
      if (!title) {
        throw new BadRequestException("title is required for a manual notice");
      }
      if (!reason) {
        throw new BadRequestException("reason is required for a manual notice");
      }
      const subjectId =
        Number(dto.subject_id) > 0 ? Number(dto.subject_id) : requesterId;
      const notice = await this.createInformative({
        subjectType: "general",
        subjectId,
        action: "manual_notice",
        title,
        reason,
        payload: {
          ...(dto.payload || {}),
          manual: true,
        },
        subjectMeta: {
          label: title,
          manual: true,
          ...(dto.subject_meta || {}),
        },
        requestedById: requesterId,
        notificationLink: "/dms/operational-queries/view/{query_id}",
        managerNotificationLink: "/dms/operational-queries/view/{query_id}",
        initiativeId: dto.initiative_id,
        waitingOnVendor: dto.waiting_on_vendor,
      });
      if (!notice) {
        throw new BadRequestException(
          "Could not create notice — assign a manager or check routing",
        );
      }
      return notice;
    }

    const subjectId =
      Number(dto.subject_id) > 0
        ? Number(dto.subject_id)
        : dto.subject_type === "general"
          ? requesterId
          : 0;
    if (!Number.isFinite(subjectId) || subjectId <= 0) {
      throw new BadRequestException("subject_id is required");
    }

    let routing;
    try {
      routing = await this.routingService.resolve({
        subjectType: dto.subject_type,
        action: dto.action,
        requesterId,
        selectedApproverId: dto.approver_id,
      });
    } catch (err: any) {
      throw new BadRequestException(err?.message || "Routing failed");
    }

    const approver = await this.userRepo.findOne({
      where: { id: routing.approverId },
    });
    if (!approver) {
      throw new NotFoundException(`Approver #${routing.approverId} not found`);
    }

    const normalizedAction =
      dto.action === "reevaluate_existing_poc"
        ? "reallocate_existing_poc"
        : dto.action;

    const normalizedDto: CreateOperationalQueryDto = {
      ...dto,
      action: normalizedAction,
      subject_id: subjectId,
      approver_id: routing.approverId,
      payload: dto.payload || {},
    };

    const prepared = await this.prepareSubjectRequest(normalizedDto);

    // Duplicate pending check — skip for free-form general.manual_request
    if (normalizedDto.subject_type !== "general") {
      const blocker = await this.queryRepo
        .createQueryBuilder("q")
        .where("q.is_archived = false")
        .andWhere("q.subject_type = :subjectType", {
          subjectType: normalizedDto.subject_type,
        })
        .andWhere("q.subject_id = :subjectId", { subjectId })
        .andWhere("q.action = :action", { action: normalizedDto.action })
        .andWhere("q.query_kind IN (:...kinds)", {
          kinds: [OperationalQueryKind.ACTIONAL, "approval"],
        })
        .andWhere("q.status IN (:...statuses)", {
          statuses: [
            OperationalQueryStatus.PENDING,
            OperationalQueryStatus.AWAITING_RESPONSE,
          ],
        })
        .orderBy("q.id", "DESC")
        .getOne();
      if (blocker) {
        throw new BadRequestException(
          `A pending operational query (#${blocker.id}) already exists for this change. Wait for approval or cancel it first.`,
        );
      }
    }

    const row = this.queryRepo.create({
      query_kind: OperationalQueryKind.ACTIONAL,
      parent_id: null,
      subject_type: normalizedDto.subject_type,
      subject_id: subjectId,
      action: normalizedDto.action,
      title: (normalizedDto.title || prepared.title).trim(),
      reason: String(normalizedDto.reason || "").trim(),
      payload: prepared.payload,
      previous_payload: prepared.previous_payload,
      subject_meta: normalizedDto.subject_meta || prepared.subject_meta,
      requested_by_id: requesterId,
      approver_id: routing.approverId,
      notify_user_ids: routing.notifyUserIds,
      status: OperationalQueryStatus.PENDING,
      created_by: { id: requesterId } as any,
      initiative_id: this.optionalInitiativeId(normalizedDto.initiative_id),
      waiting_on_vendor: Boolean(normalizedDto.waiting_on_vendor),
    });

    const saved = await this.queryRepo.save(row);

    await this.recordActivity({
      operationalQueryId: saved.id,
      activityType: OperationalQueryActivityType.REQUESTED,
      actorId: requesterId,
      message: saved.reason,
      meta: {
        subject_type: saved.subject_type,
        subject_id: saved.subject_id,
        action: saved.action,
        approver_id: saved.approver_id,
        notify_user_ids: saved.notify_user_ids,
      },
    });

    await this.notifyUsers(
      routing.notifyUserIds,
      {
        title: "Operational query awaiting approval",
        message: `${saved.title} — ${saved.reason}`,
        type: NotificationType.WARNING,
        link: `/dms/operational-queries/view/${saved.id}`,
        metadata: {
          operational_query_id: saved.id,
          activity: OperationalQueryActivityType.REQUESTED,
        },
      },
      currentUser,
    );

    return this.findOne(saved.id);
  }

  private boxLabel(box: {
    id: number;
    name?: string | null;
    shop_name?: string | null;
    box_id_no?: string | null;
  }): string {
    return box.name || box.shop_name || box.box_id_no || `Box #${box.id}`;
  }

  private async prepareSubjectRequest(dto: CreateOperationalQueryDto): Promise<{
    title: string;
    payload: Record<string, unknown>;
    previous_payload: Record<string, unknown>;
    subject_meta: Record<string, unknown>;
  }> {
    if (dto.subject_type === "donation_box" && dto.action === "change_status") {
      const box = await this.donationBoxService.findOne(dto.subject_id);
      const nextStatus = String(dto.payload?.status || "").trim();
      if (!nextStatus) {
        throw new BadRequestException("payload.status is required");
      }
      const allowed = Object.values(BoxStatus) as string[];
      if (!allowed.includes(nextStatus)) {
        throw new BadRequestException(`Invalid status: ${nextStatus}`);
      }
      if (nextStatus === box.status) {
        throw new BadRequestException("Status is already set to this value");
      }

      const removalDate =
        nextStatus === BoxStatus.REMOVED
          ? dto.payload?.removal_date || null
          : null;
      if (nextStatus === BoxStatus.REMOVED && !removalDate) {
        throw new BadRequestException(
          "Removal date is required when status is Removed",
        );
      }

      const payload: Record<string, unknown> = {
        status: nextStatus,
        removal_date: removalDate,
      };

      return {
        title: `Change status: ${box.status} → ${nextStatus}`,
        payload,
        previous_payload: {
          status: box.status,
          removal_date: box.removal_date || null,
          shop_name: box.shop_name,
          name: box.name,
          box_id_no: box.box_id_no,
          key_no: box.key_no,
        },
        subject_meta: {
          label: this.boxLabel(box),
          box_id_no: box.box_id_no,
          shop_name: box.shop_name,
          current_status: box.status,
          requested_status: nextStatus,
        },
      };
    }

    if (dto.subject_type === "donation_box" && dto.action === "relocate") {
      const box = await this.donationBoxService.findOne(dto.subject_id);
      const shopName = String(dto.payload?.shop_name || "").trim();
      if (!shopName) {
        throw new BadRequestException("payload.shop_name is required");
      }
      const pocIdRaw = dto.payload?.poc_id;
      const pocId =
        pocIdRaw != null && String(pocIdRaw).trim() !== ""
          ? Number(pocIdRaw)
          : null;
      if (pocId != null && (!Number.isFinite(pocId) || pocId <= 0)) {
        throw new BadRequestException("Invalid payload.poc_id");
      }

      const payload: Record<string, unknown> = {
        ...dto.payload,
        shop_name: shopName,
        ...(pocId != null ? { poc_id: pocId } : {}),
      };

      return {
        title: pocId
          ? `Relocate ${this.boxLabel(box)} → POC #${pocId}`
          : `Relocate ${this.boxLabel(box)}`,
        payload,
        previous_payload: {
          shop_name: box.shop_name,
          shopkeeper: box.shopkeeper,
          cell_no: box.cell_no,
          landmark_marketplace: box.landmark_marketplace,
          city_id: box.city_id,
          route_id: box.route_id,
          poc_id: (box as any).poc?.id ?? null,
          active_since: box.active_since,
        },
        subject_meta: {
          label: this.boxLabel(box),
          box_id_no: box.box_id_no,
          shop_name: box.shop_name,
          requested_shop_name: shopName,
          requested_poc_id: pocId,
        },
      };
    }

    if (
      dto.subject_type === "donation_box" &&
      (dto.action === "reallocate_existing_poc" ||
        dto.action === "reevaluate_existing_poc")
    ) {
      const box = await this.donationBoxService.findOne(dto.subject_id);
      const pocId = Number(dto.payload?.poc_id);
      if (!Number.isFinite(pocId) || pocId <= 0) {
        throw new BadRequestException("payload.poc_id is required");
      }

      const payload: Record<string, unknown> = {
        poc_id: pocId,
        shop_name:
          String(dto.payload?.shop_name || "").trim() ||
          box.shop_name ||
          box.name ||
          this.boxLabel(box),
        shopkeeper: dto.payload?.shopkeeper ?? box.shopkeeper ?? undefined,
        cell_no: dto.payload?.cell_no ?? box.cell_no ?? undefined,
        city_id: dto.payload?.city_id ?? box.city_id ?? undefined,
        route_id: dto.payload?.route_id ?? box.route_id ?? undefined,
        active_since:
          dto.payload?.active_since ?? box.active_since ?? undefined,
        relocation_note:
          dto.payload?.relocation_note ||
          "Reallocate donation box to existing POC",
      };

      return {
        title: `Reallocate ${this.boxLabel(box)} → existing POC #${pocId}`,
        payload,
        previous_payload: {
          shop_name: box.shop_name,
          shopkeeper: box.shopkeeper,
          cell_no: box.cell_no,
          poc_id: (box as any).poc?.id ?? null,
          city_id: box.city_id,
          route_id: box.route_id,
        },
        subject_meta: {
          label: this.boxLabel(box),
          box_id_no: box.box_id_no,
          shop_name: box.shop_name,
          requested_poc_id: pocId,
        },
      };
    }

    if (dto.subject_type === "general" && dto.action === "manual_request") {
      const title =
        String(dto.title || "").trim() ||
        "Manual approval request";
      const reason = String(dto.reason || "").trim();
      if (!reason) {
        throw new BadRequestException(
          "reason is required for a manual approval request",
        );
      }
      return {
        title,
        payload: {
          ...(dto.payload || {}),
          manual: true,
          note: reason,
        },
        previous_payload: {},
        subject_meta: {
          label: title,
          manual: true,
          ...(dto.subject_meta || {}),
        },
      };
    }

    throw new BadRequestException(
      `Unsupported operational query: ${dto.subject_type}.${dto.action}`,
    );
  }

  async findAll(
    params: OperationalQueryListParams = {},
    currentUser?: { id?: number },
  ) {
    const page = Math.max(1, Number(params.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(params.pageSize) || 20));
    const userId = this.userId(currentUser);
    const kindRaw = String(params.query_kind || "")
      .trim()
      .toLowerCase();
    const includeNotices =
      params.include_notices === true ||
      params.include_notices === "true" ||
      params.include_notices === "1";

    const qb = this.queryRepo
      .createQueryBuilder("q")
      .leftJoinAndSelect("q.requested_by", "requested_by")
      .leftJoinAndSelect("q.approver", "approver")
      .leftJoinAndSelect("q.decided_by", "decided_by")
      .where("q.is_archived = false");

    // Warning alerts are reserved — never return them until enabled.
    qb.andWhere("q.query_kind NOT IN (:...skippedKinds)", {
      skippedKinds: [OperationalQueryKind.WARNING],
    });

    if (kindRaw === OperationalQueryKind.ACTIONAL || kindRaw === "approval") {
      qb.andWhere("q.query_kind IN (:...actionalKinds)", {
        actionalKinds: [OperationalQueryKind.ACTIONAL, "approval"],
      });
    } else if (
      kindRaw === OperationalQueryKind.INFORMATIVE ||
      kindRaw === "notice"
    ) {
      qb.andWhere("q.query_kind IN (:...informativeKinds)", {
        informativeKinds: [OperationalQueryKind.INFORMATIVE, "notice"],
      });
    } else if (kindRaw === "all" || includeNotices) {
      // actional + informative
    } else {
      // Default list: actional only (current approval work)
      qb.andWhere("q.query_kind IN (:...actionalKinds)", {
        actionalKinds: [OperationalQueryKind.ACTIONAL, "approval"],
      });
    }

    if (params.status && params.status !== "all") {
      qb.andWhere("q.status = :status", { status: params.status });
    }
    if (params.subject_type) {
      qb.andWhere("q.subject_type = :subjectType", {
        subjectType: params.subject_type,
      });
    }
    if (params.subject_id) {
      qb.andWhere("q.subject_id = :subjectId", {
        subjectId: params.subject_id,
      });
    }
    if (params.action) {
      qb.andWhere("q.action = :action", { action: params.action });
    }
    if (params.initiative_id) {
      qb.andWhere("q.initiative_id = :initiativeId", {
        initiativeId: Number(params.initiative_id),
      });
    }

    if (params.scope === "mine" && userId) {
      qb.andWhere("q.requested_by_id = :userId", { userId });
    } else if (params.scope === "for_me" && userId) {
      qb.andWhere(
        `(q.approver_id = :userId OR :userId = ANY(q.notify_user_ids))`,
        { userId },
      );
    }

    if (params.search?.trim()) {
      const term = `%${params.search.trim()}%`;
      qb.andWhere(
        `(LOWER(q.title) LIKE LOWER(:term)
          OR LOWER(q.reason) LIKE LOWER(:term)
          OR CAST(q.id AS TEXT) LIKE :term)`,
        { term },
      );
    }

    qb.orderBy("q.created_at", "DESC").addOrderBy("q.id", "DESC");

    const [data, total] = await qb
      .skip((page - 1) * pageSize)
      .take(pageSize)
      .getManyAndCount();

    return {
      data,
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize) || 1,
      },
    };
  }

  async findOne(id: number): Promise<OperationalQuery> {
    const row = await this.queryRepo.findOne({
      where: { id, is_archived: false },
      relations: [
        "requested_by",
        "approver",
        "decided_by",
        "activities",
        "activities.actor",
      ],
    });
    if (!row) {
      throw new NotFoundException(`Operational query #${id} not found`);
    }
    if (Array.isArray(row.activities)) {
      row.activities.sort(
        (a, b) =>
          new Date(a.created_at).getTime() - new Date(b.created_at).getTime() ||
          Number(a.id) - Number(b.id),
      );
    }
    return row;
  }

  async approve(
    id: number,
    reviewNote: string | undefined,
    currentUser?: { id?: number },
  ): Promise<OperationalQuery> {
    const row = await this.findOne(id);
    const actorId = this.userId(currentUser);
    if (!actorId) throw new ForbiddenException("Authentication required");
    if (!isActionalKind(row.query_kind)) {
      throw new BadRequestException("Only actional queries can be approved");
    }
    if (row.status !== OperationalQueryStatus.PENDING) {
      throw new BadRequestException(`Query is already ${row.status}`);
    }
    if (row.approver_id !== actorId) {
      throw new ForbiddenException(
        "Only the assigned approver can approve this query",
      );
    }

    try {
      await this.applyPayload(row, currentUser);
    } catch (err: any) {
      await this.recordActivity({
        operationalQueryId: row.id,
        activityType: OperationalQueryActivityType.APPLY_FAILED,
        actorId,
        message: err?.message || "Apply failed",
      });
      await this.notifyUsers(
        this.uniqueIds([row.approver_id, ...row.notify_user_ids]),
        {
          title: "Operational query apply failed",
          message: `${row.title} — apply failed: ${err?.message || "unknown error"}`,
          type: NotificationType.ERROR,
          link: `/dms/operational-queries/view/${row.id}`,
          metadata: {
            operational_query_id: row.id,
            activity: OperationalQueryActivityType.APPLY_FAILED,
          },
        },
        currentUser,
      );
      throw new BadRequestException(
        err?.message || "Failed to apply approved change",
      );
    }

    row.status = OperationalQueryStatus.APPROVED;
    row.review_note = reviewNote?.trim() || null;
    row.decided_by_id = actorId;
    row.decided_at = new Date();
    row.applied_at = new Date();
    row.updated_by = { id: actorId } as any;
    const saved = await this.queryRepo.save(row);

    await this.recordActivity({
      operationalQueryId: saved.id,
      activityType: OperationalQueryActivityType.APPROVED,
      actorId,
      message: saved.review_note,
    });
    await this.recordActivity({
      operationalQueryId: saved.id,
      activityType: OperationalQueryActivityType.APPLIED,
      actorId,
      message: "Change applied to subject",
    });

    await this.createRequesterNotice(saved, actorId, "approved", currentUser);

    await this.notifyUsers(
      this.uniqueIds([
        saved.requested_by_id,
        ...saved.notify_user_ids.filter((id) => id !== actorId),
      ]),
      {
        title: "Operational query approved",
        message: `${saved.title} was approved and applied.`,
        type: NotificationType.SUCCESS,
        link: `/dms/operational-queries/view/${saved.id}`,
        metadata: {
          operational_query_id: saved.id,
          activity: OperationalQueryActivityType.APPROVED,
        },
      },
      currentUser,
    );

    return this.findOne(saved.id);
  }

  async reject(
    id: number,
    reviewNote: string | undefined,
    currentUser?: { id?: number },
  ): Promise<OperationalQuery> {
    const row = await this.findOne(id);
    const actorId = this.userId(currentUser);
    if (!actorId) throw new ForbiddenException("Authentication required");
    if (!isActionalKind(row.query_kind)) {
      throw new BadRequestException("Only actional queries can be rejected");
    }
    if (row.status !== OperationalQueryStatus.PENDING) {
      throw new BadRequestException(`Query is already ${row.status}`);
    }
    if (row.approver_id !== actorId) {
      throw new ForbiddenException(
        "Only the assigned approver can reject this query",
      );
    }

    row.status = OperationalQueryStatus.REJECTED;
    row.review_note = reviewNote?.trim() || null;
    row.decided_by_id = actorId;
    row.decided_at = new Date();
    row.updated_by = { id: actorId } as any;
    const saved = await this.queryRepo.save(row);

    await this.recordActivity({
      operationalQueryId: saved.id,
      activityType: OperationalQueryActivityType.REJECTED,
      actorId,
      message: saved.review_note,
    });

    await this.createRequesterNotice(saved, actorId, "rejected", currentUser);

    await this.notifyUsers(
      this.uniqueIds([
        saved.requested_by_id,
        ...saved.notify_user_ids.filter((id) => id !== actorId),
      ]),
      {
        title: "Operational query rejected",
        message: `${saved.title} was rejected.${
          saved.review_note ? ` Note: ${saved.review_note}` : ""
        }`,
        type: NotificationType.ERROR,
        link: `/dms/operational-queries/view/${saved.id}`,
        metadata: {
          operational_query_id: saved.id,
          activity: OperationalQueryActivityType.REJECTED,
        },
      },
      currentUser,
    );

    return this.findOne(saved.id);
  }

  async crossQuestion(
    id: number,
    message: string,
    currentUser?: { id?: number },
  ): Promise<OperationalQuery> {
    const row = await this.findOne(id);
    const actorId = this.userId(currentUser);
    if (!actorId) throw new ForbiddenException("Authentication required");
    if (!isActionalKind(row.query_kind)) {
      throw new BadRequestException(
        "Only actional queries support request-information",
      );
    }
    if (row.status !== OperationalQueryStatus.PENDING) {
      throw new BadRequestException(
        `Cross-question only allowed while pending (current: ${row.status})`,
      );
    }
    if (row.approver_id !== actorId) {
      throw new ForbiddenException(
        "Only the assigned approver can cross-question",
      );
    }
    const trimmed = String(message || "").trim();
    if (trimmed.length < 3) {
      throw new BadRequestException("Cross-question message is required");
    }

    row.status = OperationalQueryStatus.AWAITING_RESPONSE;
    row.updated_by = { id: actorId } as any;
    const saved = await this.queryRepo.save(row);

    await this.recordActivity({
      operationalQueryId: saved.id,
      activityType: OperationalQueryActivityType.CROSS_QUESTIONED,
      actorId,
      message: trimmed,
    });

    await this.notifyUsers(
      [saved.requested_by_id],
      {
        title: "Operational query — clarification requested",
        message: `${saved.title}: ${trimmed}`,
        type: NotificationType.WARNING,
        link: `/dms/operational-queries/view/${saved.id}`,
        metadata: {
          operational_query_id: saved.id,
          activity: OperationalQueryActivityType.CROSS_QUESTIONED,
        },
      },
      currentUser,
    );

    return this.findOne(saved.id);
  }

  async replyClarification(
    id: number,
    message: string,
    currentUser?: { id?: number },
  ): Promise<OperationalQuery> {
    const row = await this.findOne(id);
    const actorId = this.userId(currentUser);
    if (!actorId) throw new ForbiddenException("Authentication required");
    if (!isActionalKind(row.query_kind)) {
      throw new BadRequestException("Only actional queries accept replies");
    }
    if (row.status !== OperationalQueryStatus.AWAITING_RESPONSE) {
      throw new BadRequestException(
        `Reply only allowed while awaiting response (current: ${row.status})`,
      );
    }
    if (row.requested_by_id !== actorId) {
      throw new ForbiddenException("Only the requester can reply");
    }
    const trimmed = String(message || "").trim();
    if (trimmed.length < 3) {
      throw new BadRequestException("Reply message is required");
    }

    row.status = OperationalQueryStatus.PENDING;
    row.updated_by = { id: actorId } as any;
    const saved = await this.queryRepo.save(row);

    await this.recordActivity({
      operationalQueryId: saved.id,
      activityType: OperationalQueryActivityType.CLARIFICATION_REPLIED,
      actorId,
      message: trimmed,
    });

    await this.notifyUsers(
      this.uniqueIds([saved.approver_id, ...saved.notify_user_ids]),
      {
        title: "Operational query — clarification received",
        message: `${saved.title}: ${trimmed}`,
        type: NotificationType.INFO,
        link: `/dms/operational-queries/view/${saved.id}`,
        metadata: {
          operational_query_id: saved.id,
          activity: OperationalQueryActivityType.CLARIFICATION_REPLIED,
        },
      },
      currentUser,
    );

    return this.findOne(saved.id);
  }

  async cancel(
    id: number,
    currentUser?: { id?: number },
  ): Promise<OperationalQuery> {
    const row = await this.findOne(id);
    const actorId = this.userId(currentUser);
    if (!actorId) throw new ForbiddenException("Authentication required");
    if (!isActionalKind(row.query_kind)) {
      throw new BadRequestException("Only actional queries can be cancelled");
    }
    if (
      row.status !== OperationalQueryStatus.PENDING &&
      row.status !== OperationalQueryStatus.AWAITING_RESPONSE
    ) {
      throw new BadRequestException(`Query is already ${row.status}`);
    }
    if (row.requested_by_id !== actorId) {
      throw new ForbiddenException("Only the requester can cancel this query");
    }

    row.status = OperationalQueryStatus.CANCELLED;
    row.decided_by_id = actorId;
    row.decided_at = new Date();
    row.updated_by = { id: actorId } as any;
    const saved = await this.queryRepo.save(row);

    await this.recordActivity({
      operationalQueryId: saved.id,
      activityType: OperationalQueryActivityType.CANCELLED,
      actorId,
      message: "Cancelled by requester",
    });

    await this.notifyUsers(
      this.uniqueIds([saved.approver_id, ...saved.notify_user_ids]),
      {
        title: "Operational query cancelled",
        message: `${saved.title} was cancelled by the requester.`,
        type: NotificationType.INFO,
        link: `/dms/operational-queries/view/${saved.id}`,
        metadata: {
          operational_query_id: saved.id,
          activity: OperationalQueryActivityType.CANCELLED,
        },
      },
      currentUser,
    );

    return this.findOne(saved.id);
  }

  /**
   * System-generated informative notice (e.g. collection logged).
   * No OQ approve/reject — notify managers + reconcilers; reconciliation is elsewhere.
   */
  private fillLinkTemplate(
    template: string,
    saved: { id: number; subject_id: number },
  ): string {
    return String(template || "")
      .replace(/\{subject_id\}/g, String(saved.subject_id))
      .replace(/\{query_id\}/g, String(saved.id));
  }

  async createInformative(params: {
    subjectType: string;
    subjectId: number;
    action: string;
    title: string;
    /** Optional auto-summary — never collected from a user form for these flows */
    reason?: string | null;
    payload?: Record<string, unknown>;
    previousPayload?: Record<string, unknown>;
    subjectMeta?: Record<string, unknown> | null;
    requestedById: number;
    /** Reconciler / workbench link override */
    notificationLink?: string;
    /** Manager record-view link override */
    managerNotificationLink?: string;
    initiativeId?: number | null;
    waitingOnVendor?: boolean;
  }): Promise<OperationalQuery | null> {
    const workflow = getWorkflow(params.subjectType, params.action);
    if (!workflow || !isInformativeKind(workflow.kind)) {
      console.warn(
        `createInformative: no informative workflow for ${params.subjectType}.${params.action}`,
      );
      return null;
    }

    const requesterId = Number(params.requestedById);
    if (!Number.isFinite(requesterId) || requesterId <= 0) {
      console.warn("createInformative: invalid requestedById");
      return null;
    }

    let routing;
    try {
      routing = await this.routingService.resolve({
        subjectType: params.subjectType,
        action: params.action,
        requesterId,
        allowMissingApprover: true,
      });
    } catch (err: any) {
      console.warn(
        "createInformative routing failed:",
        err?.message || err,
      );
      return null;
    }

    if (!routing.notifyUserIds?.length && !routing.approverId) {
      console.warn(
        "createInformative: no managers or reconcilers to notify",
      );
    }

    const workbenchTemplate =
      params.notificationLink ||
      workflow.notificationLinkTemplate ||
      `/dms/operational-queries/view/{query_id}`;
    const managerTemplate =
      params.managerNotificationLink ||
      workflow.managerNotificationLinkTemplate ||
      workbenchTemplate;

    const row = this.queryRepo.create({
      query_kind: OperationalQueryKind.INFORMATIVE,
      parent_id: null,
      subject_type: params.subjectType,
      subject_id: Number(params.subjectId),
      action: params.action,
      title: String(params.title || "").trim() || workflow.operation,
      reason: String(params.reason || "").trim() || null,
      payload: params.payload || {},
      previous_payload: params.previousPayload || {},
      subject_meta: params.subjectMeta || null,
      requested_by_id: requesterId,
      approver_id: routing.approverId || requesterId,
      notify_user_ids: routing.notifyUserIds,
      status: OperationalQueryStatus.CLOSED,
      decided_at: new Date(),
      created_by: { id: requesterId } as any,
      initiative_id: this.optionalInitiativeId(params.initiativeId),
      waiting_on_vendor: Boolean(params.waitingOnVendor),
    });

    const saved = await this.queryRepo.save(row);

    const workbenchLink = this.fillLinkTemplate(workbenchTemplate, saved);
    const managerLink = this.fillLinkTemplate(managerTemplate, saved);
    saved.subject_meta = {
      ...(saved.subject_meta || {}),
      workbench_link: workbenchLink,
      record_link: managerLink,
      automated: true,
    };
    await this.queryRepo.save(saved);

    const noticeMessage =
      String(saved.reason || "").trim() || saved.title || workflow.operation;

    await this.recordActivity({
      operationalQueryId: saved.id,
      activityType: OperationalQueryActivityType.NOTICE_CREATED,
      actorId: requesterId,
      message: noticeMessage,
      meta: {
        subject_type: saved.subject_type,
        subject_id: saved.subject_id,
        action: saved.action,
        notify_user_ids: saved.notify_user_ids,
        automated: true,
      },
    });

    const { managerIds, reconcilerIds } =
      this.routingService.splitManagerAndReconcilerIds(routing.notifyByMode || {});

    const managerOnly = managerIds.filter((id) => !reconcilerIds.includes(id));
    const reconcilerAll = this.uniqueIds([
      ...reconcilerIds,
      // Overlap: prefer workbench so they can approve
      ...managerIds.filter((id) => reconcilerIds.includes(id)),
    ]);
    // Anyone else in notify_user_ids not categorized
    const leftovers = routing.notifyUserIds.filter(
      (id) => !managerOnly.includes(id) && !reconcilerAll.includes(id),
    );

    const metaBase = {
      operational_query_id: saved.id,
      subject_type: saved.subject_type,
      subject_id: saved.subject_id,
      action: saved.action,
      activity: OperationalQueryActivityType.NOTICE_CREATED,
      automated: true,
    };

    await this.notifyUsers(
      managerOnly,
      {
        title: saved.title,
        message: noticeMessage,
        type: NotificationType.INFO,
        link: managerLink,
        metadata: metaBase,
      },
      { id: requesterId },
    );
    await this.notifyUsers(
      this.uniqueIds([...reconcilerAll, ...leftovers]),
      {
        title: saved.title,
        message: noticeMessage,
        type: NotificationType.INFO,
        link: workbenchLink,
        metadata: metaBase,
      },
      { id: requesterId },
    );

    return this.findOne(saved.id);
  }

  /**
   * After a staff donor registration — notify the registrar's manager(s).
   */
  async notifyDonorLogged(params: {
    donor: {
      id: number;
      name?: string | null;
      email?: string | null;
      phone?: string | null;
    };
    actorId?: number | null;
    actorName?: string | null;
  }): Promise<OperationalQuery | null> {
    const donor = params.donor;
    if (!donor?.id) return null;

    const requestedById = Number(params.actorId) || 0;
    if (!requestedById || requestedById <= 0 || requestedById === -1) {
      return null;
    }

    const donorName = donor.name || donor.email || `Donor #${donor.id}`;
    const actorName = params.actorName || "A user";
    const title = `${actorName} registered donor ${donorName}`;
    const reason = `${actorName} added donor ${donorName}${
      donor.phone ? ` (${donor.phone})` : ""
    }. Managers can review the donor record.`;

    try {
      return await this.createInformative({
        subjectType: "donor",
        subjectId: donor.id,
        action: "registered",
        title,
        reason,
        payload: {
          donor_id: donor.id,
          donor_name: donorName,
          email: donor.email || null,
          phone: donor.phone || null,
          actor_name: actorName,
        },
        subjectMeta: {
          label: donorName,
          donor_id: donor.id,
          actor_name: actorName,
        },
        requestedById,
      });
    } catch (err: any) {
      console.warn("notifyDonorLogged failed:", err?.message || err);
      return null;
    }
  }

  /**
   * After a donation-box collection is saved — notify managers + reconcilers.
   */
  async notifyCollectionLogged(params: {
    collection: {
      id: number;
      donation_box_id: number;
      collection_amount: number | string;
      collection_date?: Date | string | null;
      collector_name?: string | null;
      collected_by_id?: number | null;
      donation_box?: {
        id?: number;
        name?: string | null;
        shop_name?: string | null;
        box_id_no?: string | null;
      } | null;
      collected_by?: {
        id?: number;
        first_name?: string | null;
        last_name?: string | null;
        email?: string | null;
      } | null;
    };
    actorId?: number | null;
  }): Promise<OperationalQuery | null> {
    const collection = params.collection;
    if (!collection?.id) return null;

    const box = collection.donation_box;
    const boxLabel =
      box?.name ||
      box?.shop_name ||
      box?.box_id_no ||
      `Box #${collection.donation_box_id}`;
    const amountNum = Number(collection.collection_amount) || 0;
    const amountLabel = amountNum.toLocaleString("en-PK", {
      maximumFractionDigits: 2,
    });
    const collectorFromUser = collection.collected_by
      ? `${collection.collected_by.first_name || ""} ${collection.collected_by.last_name || ""}`.trim() ||
        collection.collected_by.email ||
        null
      : null;
    const collectorName =
      collection.collector_name ||
      collectorFromUser ||
      "Collector";
    const requestedById =
      Number(params.actorId) ||
      Number(collection.collected_by_id) ||
      0;
    if (!requestedById) {
      console.warn("notifyCollectionLogged: no actor / collector user id");
      return null;
    }

    const title = `${collectorName} collected ${amountLabel} PKR from ${boxLabel}`;
    const reason = `${collectorName} collected ${amountLabel} PKR from donation box ${boxLabel}${
      box?.box_id_no ? ` (${box.box_id_no})` : ""
    }${box?.shop_name ? ` — shop: ${box.shop_name}` : ""}. Managers can review this notice; reconcilers can open the collection in Reconciliation Workbench to approve.`;

    try {
      return await this.createInformative({
        subjectType: "donation_box_donation",
        subjectId: collection.id,
        action: "collection_logged",
        title,
        reason,
        payload: {
          collection_id: collection.id,
          donation_box_id: collection.donation_box_id,
          collection_amount: amountNum,
          collection_date: collection.collection_date || null,
          collector_name: collectorName,
          collected_by_id: collection.collected_by_id || null,
          shop_name: box?.shop_name || null,
          box_id_no: box?.box_id_no || null,
        },
        subjectMeta: {
          label: boxLabel,
          box_id_no: box?.box_id_no || null,
          shop_name: box?.shop_name || null,
          donation_box_id: collection.donation_box_id,
          collection_id: collection.id,
          collection_amount: amountNum,
          collector_name: collectorName,
          workbench_link: `/dms/reconciliation-workbench?tab=donation_box&search=${collection.id}`,
        },
        requestedById,
      });
    } catch (err: any) {
      console.warn(
        "notifyCollectionLogged failed:",
        err?.message || err,
      );
      return null;
    }
  }

  /**
   * After a staff donation create — notify managers (record view) + channel reconcilers (workbench).
   * Covers online / offline / CSR / in-kind.
   */
  async notifyDonationLogged(params: {
    donation: {
      id: number;
      amount?: number | string | null;
      currency?: string | null;
      donation_method?: string | null;
      donation_source?: string | null;
      organization_id?: number | null;
      csr_poc_id?: number | null;
      status?: string | null;
      donor?: { name?: string | null } | null;
      donor_name?: string | null;
    };
    actorId?: number | null;
    actorName?: string | null;
  }): Promise<OperationalQuery | null> {
    const donation = params.donation;
    if (!donation?.id) return null;

    const requestedById = Number(params.actorId) || 0;
    if (!requestedById || requestedById <= 0 || requestedById === -1) {
      // Website / system creates — skip staff manager/reconciler OQ
      return null;
    }

    const method = String(donation.donation_method || "").toLowerCase();
    const source = String(donation.donation_source || "").toLowerCase();
    const isInKind = method === "in_kind";
    const isOnline = source === "website";
    const isCsr =
      !isInKind &&
      !isOnline &&
      (Number(donation.organization_id) > 0 || Number(donation.csr_poc_id) > 0);

    const action = isInKind
      ? "logged_in_kind"
      : isOnline
        ? "logged_online"
        : isCsr
          ? "logged_csr"
          : "logged_offline";

    const channelLabel = isInKind
      ? "in-kind"
      : isOnline
        ? "online"
        : isCsr
          ? "CSR"
          : "offline";

    const amountNum = Number(donation.amount) || 0;
    const amountLabel = amountNum.toLocaleString("en-PK", {
      maximumFractionDigits: 2,
    });
    const currency = String(donation.currency || "PKR").toUpperCase();
    const donorName =
      donation.donor?.name ||
      donation.donor_name ||
      "a donor";
    const actorName = params.actorName || "A user";

    // Offline: emphasize who counted how much from which donor (manager FYI).
    const title = isOnline || isInKind
      ? `${actorName} added a ${channelLabel} donation of ${amountLabel} ${currency}`
      : `${actorName} counted ${amountLabel} ${currency} donation from ${donorName}`;
    const reason = isOnline || isInKind
      ? `${actorName} added ${channelLabel} donation #${donation.id} of ${amountLabel} ${currency} from ${donorName}. Managers can view the record; reconcilers can approve or reject it in Reconciliation Workbench.`
      : `${actorName} counted / logged ${amountLabel} ${currency} (${channelLabel} donation #${donation.id}) from donor ${donorName}. Managers can review this notice; reconcilers can approve or reject it in Reconciliation Workbench.`;

    try {
      return await this.createInformative({
        subjectType: "donation",
        subjectId: donation.id,
        action,
        title,
        reason,
        payload: {
          donation_id: donation.id,
          amount: amountNum,
          currency,
          donation_method: donation.donation_method || null,
          donation_source: donation.donation_source || null,
          organization_id: donation.organization_id || null,
          csr_poc_id: donation.csr_poc_id || null,
          status: donation.status || null,
          channel: channelLabel,
          donor_name: donorName,
          actor_name: actorName,
        },
        subjectMeta: {
          label: `Donation #${donation.id}`,
          channel: channelLabel,
          donor_name: donorName,
          amount: amountNum,
          currency,
          actor_name: actorName,
        },
        requestedById,
      });
    } catch (err: any) {
      console.warn("notifyDonationLogged failed:", err?.message || err);
      return null;
    }
  }

  /**
   * After donation-box create / update — notify managers + box-collection reconcilers.
   * Includes shop / city / region in the notice text.
   */
  async notifyDonationBoxLogged(params: {
    kind: "created" | "updated";
    box: {
      id: number;
      name?: string | null;
      shop_name?: string | null;
      shopkeeper?: string | null;
      box_id_no?: string | null;
      landmark_marketplace?: string | null;
      address?: string | null;
      city_id?: number | null;
      route_id?: number | null;
      status?: string | null;
      city?: {
        name?: string | null;
        region?: { name?: string | null } | null;
      } | null;
      route?: {
        name?: string | null;
        region?: { name?: string | null } | null;
      } | null;
    };
    actorId?: number | null;
    actorName?: string | null;
    /** Optional short list of changed fields for updates */
    changedFields?: string[] | null;
  }): Promise<OperationalQuery | null> {
    const box = params.box;
    if (!box?.id) return null;

    const requestedById = Number(params.actorId) || 0;
    if (!requestedById || requestedById <= 0 || requestedById === -1) {
      return null;
    }

    const action = params.kind === "created" ? "created" : "updated";
    const actorName = params.actorName || "A user";
    const shopName = box.shop_name || box.name || "Unknown shop";
    const boxLabel = box.box_id_no
      ? `${shopName} (${box.box_id_no})`
      : shopName;
    const cityName =
      box.city?.name ||
      null;
    const regionName =
      box.city?.region?.name ||
      box.route?.region?.name ||
      null;
    const routeName = box.route?.name || null;

    const locationParts = [cityName, regionName, routeName].filter(Boolean);
    const locationLabel = locationParts.length
      ? locationParts.join(" / ")
      : "location not set";

    const verb = params.kind === "created" ? "added" : "updated";
    const changes =
      params.kind === "updated" && params.changedFields?.length
        ? ` Changed: ${params.changedFields.slice(0, 8).join(", ")}.`
        : "";

    const title = `${actorName} ${verb} donation box ${boxLabel}`;
    const reason = `${actorName} ${verb} donation box ${boxLabel} — shop: ${shopName}${
      box.shopkeeper ? `, shopkeeper: ${box.shopkeeper}` : ""
    }, ${cityName ? `city: ${cityName}` : "city: n/a"}${
      regionName ? `, region: ${regionName}` : ""
    }${routeName ? `, route: ${routeName}` : ""}.${changes} Managers can review this notice; reconcilers are notified for awareness.`;

    try {
      return await this.createInformative({
        subjectType: "donation_box",
        subjectId: box.id,
        action,
        title,
        reason,
        payload: {
          donation_box_id: box.id,
          shop_name: shopName,
          shopkeeper: box.shopkeeper || null,
          box_id_no: box.box_id_no || null,
          landmark_marketplace: box.landmark_marketplace || null,
          address: box.address || null,
          city_id: box.city_id || null,
          route_id: box.route_id || null,
          city_name: cityName,
          region_name: regionName,
          route_name: routeName,
          status: box.status || null,
          kind: params.kind,
          changed_fields: params.changedFields || [],
          actor_name: actorName,
        },
        subjectMeta: {
          label: boxLabel,
          shop_name: shopName,
          box_id_no: box.box_id_no || null,
          city_name: cityName,
          region_name: regionName,
          route_name: routeName,
          location_label: locationLabel,
          actor_name: actorName,
          kind: params.kind,
        },
        requestedById,
      });
    } catch (err: any) {
      console.warn("notifyDonationBoxLogged failed:", err?.message || err);
      return null;
    }
  }

  /**
   * After staff recurring subscription / installment create.
   */
  async notifyRecurringLogged(params: {
    kind: "subscription" | "installment";
    record: {
      id: number;
      amount?: number | string | null;
      currency?: string | null;
      donor_id?: number | null;
      parent_id?: number | null;
      status?: string | null;
      donor?: { name?: string | null } | null;
    };
    /** For bulk installments — primary subject is first id; extras listed in payload */
    extraInstallmentIds?: number[];
    actorId?: number | null;
    actorName?: string | null;
  }): Promise<OperationalQuery | null> {
    const record = params.record;
    if (!record?.id) return null;

    const requestedById = Number(params.actorId) || 0;
    if (!requestedById || requestedById <= 0 || requestedById === -1) {
      return null;
    }

    const action =
      params.kind === "subscription"
        ? "subscription_logged"
        : "installment_logged";
    const amountNum = Number(record.amount) || 0;
    const amountLabel = amountNum.toLocaleString("en-PK", {
      maximumFractionDigits: 2,
    });
    const currency = String(record.currency || "PKR").toUpperCase();
    const donorName = record.donor?.name || "a donor";
    const actorName = params.actorName || "A user";
    const extras = (params.extraInstallmentIds || []).filter(
      (id) => Number(id) > 0 && Number(id) !== Number(record.id),
    );
    const count = 1 + extras.length;

    const title =
      params.kind === "subscription"
        ? `${actorName} added a recurring subscription of ${amountLabel} ${currency}`
        : count > 1
          ? `${actorName} added ${count} recurring installments`
          : `${actorName} added a recurring installment of ${amountLabel} ${currency}`;

    const reason =
      params.kind === "subscription"
        ? `${actorName} created recurring subscription #${record.id} (${amountLabel} ${currency}) for ${donorName}. Managers can view it; reconcilers can open Reconciliation Workbench.`
        : `${actorName} added ${count} recurring installment(s) (primary #${record.id}${
            record.parent_id ? `, subscription #${record.parent_id}` : ""
          }) for ${donorName}. Managers can view the subscription; reconcilers can approve in Reconciliation Workbench.`;

    const managerSubjectId =
      params.kind === "installment" && record.parent_id
        ? Number(record.parent_id)
        : Number(record.id);

    try {
      return await this.createInformative({
        subjectType: "recurring_donation",
        subjectId: record.id,
        action,
        title,
        reason,
        payload: {
          recurring_id: record.id,
          parent_id: record.parent_id || null,
          installment_ids: [record.id, ...extras],
          amount: amountNum,
          currency,
          status: record.status || null,
          donor_id: record.donor_id || null,
          kind: params.kind,
        },
        subjectMeta: {
          label:
            params.kind === "subscription"
              ? `Subscription #${record.id}`
              : `Installment #${record.id}`,
          donor_name: donorName,
          amount: amountNum,
          currency,
          actor_name: actorName,
          subscription_id:
            params.kind === "subscription"
              ? record.id
              : record.parent_id || null,
        },
        requestedById,
        // Managers open the subscription (or subscription for installments)
        managerNotificationLink: `/dms/recurring-donations/view/${managerSubjectId}`,
      });
    } catch (err: any) {
      console.warn("notifyRecurringLogged failed:", err?.message || err);
      return null;
    }
  }

  /** Closed informative OQ for the requester after approve/reject (audit trail). */
  private async createRequesterNotice(
    parent: OperationalQuery,
    actorId: number,
    outcome: "approved" | "rejected",
    currentUser?: { id?: number },
  ): Promise<void> {
    const notice = this.queryRepo.create({
      query_kind: OperationalQueryKind.INFORMATIVE,
      parent_id: parent.id,
      subject_type: parent.subject_type,
      subject_id: parent.subject_id,
      action: parent.action,
      title: `Your request was ${outcome}: ${parent.title}`,
      reason: parent.review_note || `Operational query #${parent.id} ${outcome}`,
      payload: parent.payload,
      previous_payload: parent.previous_payload,
      subject_meta: parent.subject_meta,
      requested_by_id: actorId,
      approver_id: parent.requested_by_id,
      notify_user_ids: [parent.requested_by_id],
      status: OperationalQueryStatus.CLOSED,
      decided_by_id: actorId,
      decided_at: new Date(),
      created_by: { id: actorId } as any,
    });
    const savedNotice = await this.queryRepo.save(notice);
    await this.recordActivity({
      operationalQueryId: savedNotice.id,
      activityType: OperationalQueryActivityType.NOTICE_CREATED,
      actorId,
      message: `Notice for requester after ${outcome}`,
      meta: { parent_id: parent.id, outcome },
    });
    await this.recordActivity({
      operationalQueryId: parent.id,
      activityType: OperationalQueryActivityType.NOTICE_CREATED,
      actorId,
      message: `Requester notice #${savedNotice.id} created`,
      meta: { notice_id: savedNotice.id, outcome },
    });
    void currentUser;
  }

  private async applyPayload(
    row: OperationalQuery,
    currentUser?: { id?: number },
  ): Promise<void> {
    if (row.subject_type === "donation_box" && row.action === "change_status") {
      await this.donationBoxService.update(
        row.subject_id,
        {
          status: row.payload.status,
          removal_date: row.payload.removal_date ?? null,
        },
        currentUser,
        { skipOperationalNotice: true },
      );
      return;
    }
    if (
      row.subject_type === "donation_box" &&
      (row.action === "relocate" ||
        row.action === "reallocate_existing_poc" ||
        row.action === "reevaluate_existing_poc")
    ) {
      await this.donationBoxService.relocate(
        row.subject_id,
        { ...(row.payload || {}) },
        currentUser,
        { skipOperationalNotice: true },
      );
      return;
    }
    // Free-form manual request — approval is the record; nothing to mutate.
    if (row.subject_type === "general" && row.action === "manual_request") {
      return;
    }
    throw new BadRequestException(
      `No apply handler for ${row.subject_type}.${row.action}`,
    );
  }
}
