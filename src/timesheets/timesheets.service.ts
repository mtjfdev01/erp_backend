import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository, SelectQueryBuilder } from "typeorm";
import { WorkLog } from "./entities/work-log.entity";
import { CreateWorkLogDto } from "./dto/create-work-log.dto";
import { UpdateWorkLogDto } from "./dto/update-work-log.dto";
import { DataScopeService } from "../permissions/data-scope/data-scope.service";
import { ResolvedDataScope } from "../permissions/data-scope/data-scope.types";
import { sqlUtcTimestampAsPktDate } from "../utils/pakistan-time.util";

type TimesheetActor = {
  id: number;
  role?: string;
  department?: string;
};

@Injectable()
export class TimesheetsService {
  constructor(
    @InjectRepository(WorkLog)
    private readonly workLogRepo: Repository<WorkLog>,
    private readonly dataScopeService: DataScopeService,
  ) {}

  private computeDurationSeconds(startedAt: Date, endedAt: Date): number {
    const ms = endedAt.getTime() - startedAt.getTime();
    if (!Number.isFinite(ms) || ms <= 0) {
      throw new BadRequestException("ended_at must be after started_at");
    }
    return Math.round(ms / 1000);
  }

  /**
   * Filter work logs by business calendar day(s) in APP_TIMEZONE
   * (not server-local Date midnight / UTC DATE()).
   */
  private applyStartedAtDateRange(
    qb: SelectQueryBuilder<WorkLog>,
    startDate?: string | null,
    endDate?: string | null,
  ): void {
    const pktDay = sqlUtcTimestampAsPktDate("log.started_at");
    const start = startDate ? String(startDate).trim() : "";
    const end = endDate ? String(endDate).trim() : "";
    if (start && /^\d{4}-\d{2}-\d{2}$/.test(start)) {
      qb.andWhere(`${pktDay} >= :tsStartYmd`, { tsStartYmd: start });
    } else if (start) {
      qb.andWhere("log.started_at >= :startDate", {
        startDate: new Date(start),
      });
    }
    if (end && /^\d{4}-\d{2}-\d{2}$/.test(end)) {
      qb.andWhere(`${pktDay} <= :tsEndYmd`, { tsEndYmd: end });
    } else if (end) {
      qb.andWhere("log.started_at <= :endDate", { endDate: new Date(end) });
    }
  }

  private assertOwned(log: WorkLog, userId: number): void {
    if (Number(log.user_id) !== Number(userId)) {
      throw new ForbiddenException("You can only manage your own work logs");
    }
  }

  /**
   * Access Scope (+ optional Team filter) for timesheets.
   * Uses tasking.timesheets scope, merged with tasking.tasks so legacy
   * task viewers keep their ceiling until timesheets scope is configured.
   */
  private async resolveTimesheetScope(params: {
    actor: TimesheetActor;
    teamFilter?: string | null;
    teamFilterUserId?: string | number | null;
  }): Promise<ResolvedDataScope> {
    const timesheetsScope = await this.dataScopeService.resolveScope(
      params.actor.id,
      params.actor.role,
      params.actor.department,
      "tasking",
      "timesheets",
    );
    const tasksScope = await this.dataScopeService.resolveScope(
      params.actor.id,
      params.actor.role,
      params.actor.department,
      "tasking",
      "tasks",
    );
    let scope = this.dataScopeService.mergeScopes(timesheetsScope, tasksScope);

    const teamFilter = this.dataScopeService.parseTeamFilter(
      params.teamFilter,
      params.teamFilterUserId,
    );
    if (teamFilter) {
      scope = await this.dataScopeService.narrowScopeWithTeamFilter(
        scope,
        teamFilter,
      );
    }
    return scope;
  }

  private applyScopeToLogsQuery(
    qb: SelectQueryBuilder<WorkLog>,
    scope: ResolvedDataScope,
  ): void {
    if (scope.bypass || scope.type === "org" || scope.allowedUserIds == null) {
      return;
    }
    this.dataScopeService.applyUserIdsFilter(qb, scope.allowedUserIds, {
      columns: ["log.user_id"],
      paramKey: "tsScopeUserIds",
    });
  }

  private assertInScope(log: WorkLog, scope: ResolvedDataScope): void {
    if (scope.bypass || scope.type === "org" || scope.allowedUserIds == null) {
      return;
    }
    const allowed = new Set(scope.allowedUserIds.map(Number));
    if (!allowed.has(Number(log.user_id))) {
      throw new ForbiddenException("You do not have access to this work log");
    }
  }

  private normalizeDescription(
    description: string | null | undefined,
  ): string {
    const trimmed =
      description == null ? "" : String(description).trim();
    if (!trimmed) {
      throw new BadRequestException("Description is required");
    }
    return trimmed;
  }

  async create(dto: CreateWorkLogDto, userId: number): Promise<WorkLog> {
    if (!userId) throw new BadRequestException("Authenticated user required");

    const startedAt = new Date(dto.started_at);
    const endedAt = new Date(dto.ended_at);
    if (Number.isNaN(startedAt.getTime()) || Number.isNaN(endedAt.getTime())) {
      throw new BadRequestException("Invalid started_at or ended_at");
    }

    const description = this.normalizeDescription(dto.description);
    const duration_seconds = this.computeDurationSeconds(startedAt, endedAt);

    const row = this.workLogRepo.create({
      user_id: userId,
      task_id: null,
      description,
      started_at: startedAt,
      ended_at: endedAt,
      duration_seconds,
      created_by: { id: userId } as any,
    });

    return this.workLogRepo.save(row);
  }

  async update(
    id: number,
    dto: UpdateWorkLogDto,
    userId: number,
  ): Promise<WorkLog> {
    const log = await this.workLogRepo.findOne({
      where: { id, is_archived: false },
      relations: ["task", "user"],
    });
    if (!log) throw new NotFoundException(`Work log ${id} not found`);
    this.assertOwned(log, userId);

    if (dto.description !== undefined) {
      log.description = this.normalizeDescription(dto.description);
    } else if (!log.description) {
      throw new BadRequestException("Description is required");
    }

    if (dto.started_at) {
      const startedAt = new Date(dto.started_at);
      if (Number.isNaN(startedAt.getTime())) {
        throw new BadRequestException("Invalid started_at");
      }
      log.started_at = startedAt;
    }
    if (dto.ended_at) {
      const endedAt = new Date(dto.ended_at);
      if (Number.isNaN(endedAt.getTime())) {
        throw new BadRequestException("Invalid ended_at");
      }
      log.ended_at = endedAt;
    }

    log.duration_seconds = this.computeDurationSeconds(
      log.started_at,
      log.ended_at,
    );
    log.updated_by = { id: userId } as any;

    return this.workLogRepo.save(log);
  }

  async softDelete(id: number, userId: number): Promise<void> {
    const log = await this.workLogRepo.findOne({
      where: { id, is_archived: false },
    });
    if (!log) throw new NotFoundException(`Work log ${id} not found`);
    this.assertOwned(log, userId);
    log.is_archived = true;
    log.updated_by = { id: userId } as any;
    await this.workLogRepo.save(log);
  }

  async findOne(id: number, actor: TimesheetActor): Promise<WorkLog> {
    const log = await this.workLogRepo.findOne({
      where: { id, is_archived: false },
      relations: ["task", "user"],
    });
    if (!log) throw new NotFoundException(`Work log ${id} not found`);
    const scope = await this.resolveTimesheetScope({ actor });
    this.assertInScope(log, scope);
    return log;
  }

  async list(params: {
    actor: TimesheetActor;
    startDate?: string;
    endDate?: string;
    taskId?: number;
    teamFilter?: string | null;
    teamFilterUserId?: string | number | null;
    page?: number;
    pageSize?: number;
  }): Promise<{
    data: WorkLog[];
    pagination: {
      page: number;
      pageSize: number;
      total: number;
      totalPages: number;
    };
    totals: { duration_seconds: number; entry_count: number };
  }> {
    const page = Math.max(1, Number(params.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(params.pageSize) || 50));

    const scope = await this.resolveTimesheetScope({
      actor: params.actor,
      teamFilter: params.teamFilter ?? "me",
      teamFilterUserId: params.teamFilterUserId,
    });

    const qb = this.workLogRepo
      .createQueryBuilder("log")
      .leftJoinAndSelect("log.task", "task")
      .leftJoinAndSelect("log.user", "user")
      .where("log.is_archived = false");

    this.applyScopeToLogsQuery(qb, scope);
    this.applyStartedAtDateRange(qb, params.startDate, params.endDate);
    if (params.taskId) {
      qb.andWhere("log.task_id = :taskId", { taskId: params.taskId });
    }

    const totalsRaw = await qb
      .clone()
      .select("COUNT(log.id)", "entry_count")
      .addSelect("COALESCE(SUM(log.duration_seconds), 0)", "duration_seconds")
      .getRawOne<{ entry_count: string; duration_seconds: string }>();

    const total = Number(totalsRaw?.entry_count || 0);
    const data = await qb
      .orderBy("log.started_at", "DESC")
      .addOrderBy("log.id", "DESC")
      .skip((page - 1) * pageSize)
      .take(pageSize)
      .getMany();

    return {
      data,
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize) || 1,
      },
      totals: {
        duration_seconds: Number(totalsRaw?.duration_seconds || 0),
        entry_count: total,
      },
    };
  }

  private formatUserName(user?: {
    first_name?: string | null;
    last_name?: string | null;
    email?: string | null;
    id?: number;
  } | null): string {
    if (!user) return "Unknown";
    const name = `${user.first_name || ""} ${user.last_name || ""}`.trim();
    return name || user.email || `User #${user.id}`;
  }

  /**
   * Manager dashboard: scoped team activity summary + paginated listing.
   * Ceiling comes from tasking.timesheets Access Scope; Team filter narrows within it.
   */
  async dashboard(params: {
    actor: TimesheetActor;
    startDate?: string;
    endDate?: string;
    teamFilter?: string | null;
    teamFilterUserId?: string | number | null;
    search?: string;
    page?: number;
    pageSize?: number;
  }): Promise<{
    filters: {
      start_date: string | null;
      end_date: string | null;
      team_filter: string;
      team_filter_user_id: number | null;
      reportee_count: number;
      access_scope: string;
    };
    totals: {
      duration_seconds: number;
      entry_count: number;
      reportee_count_with_logs: number;
    };
    by_reportee: Array<{
      user_id: number;
      full_name: string;
      email: string | null;
      entry_count: number;
      duration_seconds: number;
    }>;
    data: WorkLog[];
    pagination: {
      page: number;
      pageSize: number;
      total: number;
      totalPages: number;
    };
  }> {
    const managerId = Number(params.actor?.id);
    if (!managerId) {
      throw new BadRequestException("Authenticated user required");
    }

    const page = Math.max(1, Number(params.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(params.pageSize) || 25));
    const teamFilter = String(params.teamFilter || "entire")
      .trim()
      .toLowerCase();
    const pickedUserId = Number(params.teamFilterUserId) || null;

    const scope = await this.resolveTimesheetScope({
      actor: params.actor,
      teamFilter,
      teamFilterUserId: params.teamFilterUserId,
    });

    const scopedUserCount =
      scope.bypass || scope.type === "org" || scope.allowedUserIds == null
        ? -1
        : scope.allowedUserIds.length;

    if (scopedUserCount === 0) {
      return {
        filters: {
          start_date: params.startDate || null,
          end_date: params.endDate || null,
          team_filter: teamFilter,
          team_filter_user_id: pickedUserId,
          reportee_count: 0,
          access_scope: scope.type,
        },
        totals: {
          duration_seconds: 0,
          entry_count: 0,
          reportee_count_with_logs: 0,
        },
        by_reportee: [],
        data: [],
        pagination: { page, pageSize, total: 0, totalPages: 1 },
      };
    }

    const qb = this.workLogRepo
      .createQueryBuilder("log")
      .leftJoinAndSelect("log.task", "task")
      .leftJoinAndSelect("log.user", "user")
      .where("log.is_archived = false");

    this.applyScopeToLogsQuery(qb, scope);
    this.applyStartedAtDateRange(qb, params.startDate, params.endDate);

    const search = String(params.search || "").trim();
    if (search) {
      qb.andWhere(
        `(LOWER(COALESCE(log.description, '')) LIKE :q
          OR LOWER(COALESCE(task.title, '')) LIKE :q
          OR LOWER(COALESCE(user.first_name, '')) LIKE :q
          OR LOWER(COALESCE(user.last_name, '')) LIKE :q
          OR LOWER(COALESCE(user.email, '')) LIKE :q
          OR CAST(log.id AS TEXT) LIKE :q)`,
        { q: `%${search.toLowerCase()}%` },
      );
    }

    const totalsRaw = await qb
      .clone()
      .select("COUNT(log.id)", "entry_count")
      .addSelect("COALESCE(SUM(log.duration_seconds), 0)", "duration_seconds")
      .addSelect("COUNT(DISTINCT log.user_id)", "reportee_count")
      .getRawOne<{
        entry_count: string;
        duration_seconds: string;
        reportee_count: string;
      }>();

    const byQb = this.workLogRepo
      .createQueryBuilder("log")
      .leftJoin("log.user", "user")
      .leftJoin("log.task", "task")
      .select("log.user_id", "user_id")
      .addSelect("COUNT(log.id)", "entry_count")
      .addSelect("COALESCE(SUM(log.duration_seconds), 0)", "duration_seconds")
      .addSelect("MAX(user.first_name)", "first_name")
      .addSelect("MAX(user.last_name)", "last_name")
      .addSelect("MAX(user.email)", "email")
      .where("log.is_archived = false");

    this.applyScopeToLogsQuery(byQb, scope);
    this.applyStartedAtDateRange(byQb, params.startDate, params.endDate);
    if (search) {
      byQb.andWhere(
        `(LOWER(COALESCE(log.description, '')) LIKE :q
          OR LOWER(COALESCE(task.title, '')) LIKE :q
          OR LOWER(COALESCE(user.first_name, '')) LIKE :q
          OR LOWER(COALESCE(user.last_name, '')) LIKE :q
          OR LOWER(COALESCE(user.email, '')) LIKE :q
          OR CAST(log.id AS TEXT) LIKE :q)`,
        { q: `%${search.toLowerCase()}%` },
      );
    }

    const byRows = await byQb
      .groupBy("log.user_id")
      .orderBy("duration_seconds", "DESC")
      .getRawMany<{
        user_id: string;
        entry_count: string;
        duration_seconds: string;
        first_name: string | null;
        last_name: string | null;
        email: string | null;
      }>();

    const total = Number(totalsRaw?.entry_count || 0);
    const data = await qb
      .orderBy("log.started_at", "DESC")
      .addOrderBy("log.id", "DESC")
      .skip((page - 1) * pageSize)
      .take(pageSize)
      .getMany();

    return {
      filters: {
        start_date: params.startDate || null,
        end_date: params.endDate || null,
        team_filter: teamFilter,
        team_filter_user_id: pickedUserId,
        reportee_count:
          scopedUserCount < 0 ? byRows.length : scopedUserCount,
        access_scope: scope.type,
      },
      totals: {
        duration_seconds: Number(totalsRaw?.duration_seconds || 0),
        entry_count: total,
        reportee_count_with_logs: Number(totalsRaw?.reportee_count || 0),
      },
      by_reportee: byRows.map((r) => ({
        user_id: Number(r.user_id),
        full_name: this.formatUserName({
          id: Number(r.user_id),
          first_name: r.first_name,
          last_name: r.last_name,
          email: r.email,
        }),
        email: r.email || null,
        entry_count: Number(r.entry_count || 0),
        duration_seconds: Number(r.duration_seconds || 0),
      })),
      data,
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize) || 1,
      },
    };
  }

  /**
   * Day-grouped summary for timesheet week/day views.
   */
  async summary(params: {
    actor: TimesheetActor;
    startDate: string;
    endDate: string;
    teamFilter?: string | null;
    teamFilterUserId?: string | number | null;
  }): Promise<{
    days: Array<{
      date: string;
      entry_count: number;
      duration_seconds: number;
    }>;
    totals: { duration_seconds: number; entry_count: number };
  }> {
    if (!params.startDate || !params.endDate) {
      throw new BadRequestException("startDate and endDate are required");
    }

    const scope = await this.resolveTimesheetScope({
      actor: params.actor,
      teamFilter: params.teamFilter ?? "me",
      teamFilterUserId: params.teamFilterUserId,
    });

    const workDateExpr = sqlUtcTimestampAsPktDate("log.started_at");
    const qb = this.workLogRepo
      .createQueryBuilder("log")
      .select(workDateExpr, "work_date")
      .addSelect("COUNT(log.id)", "entry_count")
      .addSelect("COALESCE(SUM(log.duration_seconds), 0)", "duration_seconds")
      .where("log.is_archived = false");

    this.applyScopeToLogsQuery(qb, scope);
    this.applyStartedAtDateRange(qb, params.startDate, params.endDate);

    const rows = await qb
      .groupBy(workDateExpr)
      .orderBy(workDateExpr, "ASC")
      .getRawMany<{
        work_date: string;
        entry_count: string;
        duration_seconds: string;
      }>();

    const days = rows.map((r) => ({
      date: String(r.work_date).slice(0, 10),
      entry_count: Number(r.entry_count || 0),
      duration_seconds: Number(r.duration_seconds || 0),
    }));

    const totals = days.reduce(
      (acc, d) => {
        acc.entry_count += d.entry_count;
        acc.duration_seconds += d.duration_seconds;
        return acc;
      },
      { entry_count: 0, duration_seconds: 0 },
    );

    return { days, totals };
  }
}
