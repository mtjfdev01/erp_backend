import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository, SelectQueryBuilder } from "typeorm";
import { Initiative } from "./entities/initiative.entity";
import { WorkLog } from "./entities/work-log.entity";
import { UpsertInitiativeDto } from "./dto/upsert-initiative.dto";
import { Task, TaskStatus } from "../tasks/entities/task.entity";
import { OperationalQuery } from "../dms/operational_queries/entities/operational-query.entity";
import { OperationalQueryStatus } from "../dms/operational_queries/operational-query.constants";
import { User } from "../users/user.entity";
import { DataScopeService } from "../permissions/data-scope/data-scope.service";
import {
  INITIATIVE_ENTITIES,
  INITIATIVE_TYPE_NEW,
  INITIATIVE_TYPE_ONGOING,
  INITIATIVE_TYPES,
  initiativeTypeLabel,
  statusesForType,
} from "./initiative.constants";
import {
  sqlUtcTimestampAsPktDate,
  todayYmdInPakistan,
} from "../utils/pakistan-time.util";

const OPEN_QUERY_STATUSES = [
  OperationalQueryStatus.PENDING,
  OperationalQueryStatus.AWAITING_RESPONSE,
];

const RESOLVED_QUERY_STATUSES = [
  OperationalQueryStatus.APPROVED,
  OperationalQueryStatus.REJECTED,
  OperationalQueryStatus.CLOSED,
];

function ymd(value: string | Date | null | undefined): string | null {
  if (value == null || value === "") return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return value.toISOString().slice(0, 10);
  }
  const text = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  return null;
}

function currentMonthBounds(): { start: string; end: string; label: string } {
  const today = todayYmdInPakistan();
  const [year, month] = today.split("-").map(Number);
  const start = `${year}-${String(month).padStart(2, "0")}-01`;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const end = `${year}-${String(month).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;
  const label = new Date(`${start}T00:00:00Z`).toLocaleDateString("en-GB", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  return { start, end, label };
}

@Injectable()
export class InitiativesService {
  constructor(
    @InjectRepository(Initiative)
    private readonly initiativeRepo: Repository<Initiative>,
    @InjectRepository(WorkLog)
    private readonly workLogRepo: Repository<WorkLog>,
    @InjectRepository(Task)
    private readonly taskRepo: Repository<Task>,
    @InjectRepository(OperationalQuery)
    private readonly queryRepo: Repository<OperationalQuery>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly dataScopeService: DataScopeService,
  ) {}

  /**
   * Super admin sees every initiative. Everyone else sees rows they created,
   * rows they own, or rows created/owned by their reporting team.
   * `null` means no user-id restriction.
   */
  private async resolveVisibleUserIds(
    userId: number,
  ): Promise<number[] | null> {
    const numericUserId = Number(userId);
    if (!numericUserId || numericUserId < 1) return [];

    const user = await this.userRepo.findOne({
      where: { id: numericUserId, is_archived: false },
      select: ["id", "role", "department"],
    });
    if (!user) return [];

    const scope = await this.dataScopeService.resolveScope(
      user.id,
      user.role,
      user.department,
      "tasking",
      "timesheets",
    );
    if (scope.bypass || scope.type === "org") {
      return null;
    }

    const reportIds = await this.dataScopeService.getAllReportIds(user.id);
    return Array.from(
      new Set(
        [user.id, ...reportIds]
          .map((id) => Number(id))
          .filter((id) => Number.isInteger(id) && id > 0),
      ),
    );
  }

  private applyInitiativeVisibility(
    qb: SelectQueryBuilder<Initiative>,
    allowedUserIds: number[] | null,
  ): void {
    if (allowedUserIds == null) return;
    if (!allowedUserIds.length) {
      qb.andWhere("1 = 0");
      return;
    }
    qb.andWhere(
      `(creator.id IN (:...initiativeScopeUserIds) OR init.owner_id IN (:...initiativeScopeUserIds))`,
      { initiativeScopeUserIds: allowedUserIds },
    );
  }

  private createdById(row: Initiative): number | null {
    const raw =
      typeof row.created_by === "object"
        ? (row.created_by as any)?.id
        : row.created_by;
    const id = Number(raw);
    return Number.isInteger(id) && id > 0 ? id : null;
  }

  private async assertCanAccessInitiative(
    row: Initiative,
    userId: number,
  ): Promise<void> {
    const allowedUserIds = await this.resolveVisibleUserIds(userId);
    if (allowedUserIds == null) return;
    const allowed = new Set(allowedUserIds);
    const creatorId = this.createdById(row);
    const ownerId = Number(row.owner_id);
    if (
      (creatorId && allowed.has(creatorId)) ||
      (Number.isInteger(ownerId) && ownerId > 0 && allowed.has(ownerId))
    ) {
      return;
    }
    throw new ForbiddenException("You do not have access to this initiative");
  }

  private async findVisibleInitiative(
    id: number,
    userId: number,
  ): Promise<Initiative> {
    const row = await this.initiativeRepo.findOne({
      where: { id, is_archived: false },
      relations: ["created_by"],
    });
    if (!row) throw new NotFoundException(`Initiative ${id} not found`);
    await this.assertCanAccessInitiative(row, userId);
    return row;
  }

  private userDisplayName(user: User): string {
    return (
      `${user.first_name || ""} ${user.last_name || ""}`.trim() ||
      user.email ||
      `User #${user.id}`
    );
  }

  private async resolveOwner(
    dto: UpsertInitiativeDto,
  ): Promise<{ owner: string; owner_id: number | null }> {
    const ownerId =
      dto.owner_id != null && Number.isInteger(Number(dto.owner_id))
        ? Number(dto.owner_id)
        : null;
    if (ownerId && ownerId > 0) {
      const user = await this.userRepo.findOne({
        where: { id: ownerId, is_archived: false },
      });
      if (!user) throw new BadRequestException("Owner user not found.");
      return {
        owner_id: user.id,
        owner: this.userDisplayName(user).slice(0, 160),
      };
    }
    const owner = String(dto.owner || "").trim();
    if (!owner) throw new BadRequestException("Owner is required.");
    return { owner: owner.slice(0, 160), owner_id: null };
  }

  private cleanText(value: unknown, max: number): string | null {
    if (value == null) return null;
    const text = String(value).trim();
    if (!text) return null;
    return text.slice(0, max);
  }

  private normalize(
    dto: UpsertInitiativeDto,
    ownerInfo: { owner: string; owner_id: number | null },
  ) {
    const title = String(dto.title || "").trim();
    const owner = ownerInfo.owner;
    const type = String(dto.type || "").trim();
    const entities = Array.isArray(dto.entities)
      ? [...new Set(dto.entities.map((item) => String(item || "").trim()))]
      : [];
    const status = String(dto.status || "").trim();
    const start = ymd(dto.start_date as any);
    const target = ymd(dto.target_date as any);
    const ongoing = type === INITIATIVE_TYPE_ONGOING;
    const measure = this.cleanText(dto.measure, 500);

    const errors: string[] = [];
    if (!title) errors.push("Name is required.");
    if (!owner) errors.push("Owner is required.");
    if (!INITIATIVE_TYPES.includes(type as any)) {
      errors.push("Type must be a new initiative or an ongoing system.");
    }
    if (!entities.length) errors.push("Select at least one entity.");
    if (entities.some((item) => !INITIATIVE_ENTITIES.includes(item as any))) {
      errors.push("One or more entities are not recognised.");
    }
    if (type && !statusesForType(type).includes(status)) {
      errors.push("Status does not match this type.");
    }
    if (!ongoing && !target) {
      errors.push("A new initiative needs a target date.");
    }
    if (!ongoing && start && target && target < start) {
      errors.push("Target date cannot be before start date.");
    }
    if (ongoing && !measure) {
      errors.push(
        "Say how this system is judged each month (How success is measured).",
      );
    }

    let pct: number | null = null;
    if (!ongoing && dto.pct != null && String(dto.pct) !== "") {
      const n = Number(dto.pct);
      if (!Number.isFinite(n)) errors.push("% complete must be a number.");
      else pct = Math.max(0, Math.min(100, Math.round(n)));
    }

    if (errors.length) throw new BadRequestException(errors.join(" "));

    return {
      title: title.slice(0, 255),
      type,
      entities,
      owner: owner.slice(0, 160),
      owner_id: ownerInfo.owner_id,
      outcome: this.cleanText(dto.outcome, 4000),
      start_date: start,
      target_date: ongoing ? null : target,
      status,
      pct: ongoing ? null : pct,
      support: this.cleanText(dto.support, 500),
      measure,
      remarks: this.cleanText(dto.remarks, 4000),
      vendor: ongoing ? this.cleanText(dto.vendor, 255) : null,
      review_cycle: "Monthly",
    };
  }

  private serialize(row: Initiative) {
    return {
      id: row.id,
      title: row.title,
      type: row.type,
      type_label: initiativeTypeLabel(row.type),
      entities: Array.isArray(row.entities) ? row.entities : [],
      owner: row.owner,
      owner_id: row.owner_id || null,
      outcome: row.outcome,
      start_date: ymd(row.start_date),
      target_date: ymd(row.target_date),
      status: row.status,
      pct: row.pct,
      support: row.support,
      measure: row.measure,
      remarks: row.remarks,
      vendor: row.vendor,
      review_cycle: row.review_cycle || "Monthly",
    };
  }

  async options(userId: number) {
    const allowedUserIds = await this.resolveVisibleUserIds(userId);
    const qb = this.initiativeRepo
      .createQueryBuilder("init")
      .leftJoin("init.created_by", "creator")
      .where("init.is_archived = false")
      .orderBy("init.title", "ASC")
      .addOrderBy("init.id", "ASC");
    this.applyInitiativeVisibility(qb, allowedUserIds);
    const rows = await qb.getMany();
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      type: row.type,
      type_label: initiativeTypeLabel(row.type),
      status: row.status,
    }));
  }

  async list(userId: number) {
    const month = currentMonthBounds();
    const allowedUserIds = await this.resolveVisibleUserIds(userId);
    const qb = this.initiativeRepo
      .createQueryBuilder("init")
      .leftJoinAndSelect("init.created_by", "creator")
      .where("init.is_archived = false")
      .orderBy("init.id", "ASC");
    this.applyInitiativeVisibility(qb, allowedUserIds);
    const rows = await qb.getMany();
    const ids = rows.map((row) => row.id);

    const hoursById = new Map<number, number>();
    const queriesById = new Map<
      number,
      { rec: number; res: number; open: number; vendor: number; avg: number | null }
    >();

    if (ids.length) {
      const startedDay = sqlUtcTimestampAsPktDate("log.started_at");
      const hourRows = await this.workLogRepo
        .createQueryBuilder("log")
        .select("log.initiative_id", "initiative_id")
        .addSelect("COALESCE(SUM(log.duration_seconds), 0)", "seconds")
        .where("log.is_archived = false")
        .andWhere("log.initiative_id IN (:...ids)", { ids })
        .andWhere(`${startedDay} >= :start`, { start: month.start })
        .andWhere(`${startedDay} <= :end`, { end: month.end })
        .groupBy("log.initiative_id")
        .getRawMany<{ initiative_id: string; seconds: string }>();
      for (const row of hourRows) {
        hoursById.set(Number(row.initiative_id), Number(row.seconds || 0));
      }

      const createdDay = sqlUtcTimestampAsPktDate("q.created_at");
      const resolvedDay = sqlUtcTimestampAsPktDate(
        "COALESCE(q.decided_at, q.updated_at)",
      );
      const queryRows = await this.queryRepo
        .createQueryBuilder("q")
        .select("q.initiative_id", "initiative_id")
        .addSelect(
          `COUNT(*) FILTER (WHERE ${createdDay} >= :start AND ${createdDay} <= :end)`,
          "rec",
        )
        .addSelect(
          `COUNT(*) FILTER (WHERE ${createdDay} >= :start AND ${createdDay} <= :end AND q.status IN (:...resolved))`,
          "res",
        )
        .addSelect(
          `COUNT(*) FILTER (WHERE ${createdDay} >= :start AND ${createdDay} <= :end AND q.status IN (:...open))`,
          "open",
        )
        .addSelect(
          `COUNT(*) FILTER (WHERE ${createdDay} >= :start AND ${createdDay} <= :end AND q.waiting_on_vendor = true AND q.status IN (:...open))`,
          "vendor",
        )
        .addSelect(
          `AVG(EXTRACT(EPOCH FROM (COALESCE(q.decided_at, q.updated_at) - q.created_at)) / 86400) FILTER (WHERE ${createdDay} >= :start AND ${createdDay} <= :end AND q.status IN (:...resolved) AND ${resolvedDay} IS NOT NULL)`,
          "avg",
        )
        .where("q.is_archived = false")
        .andWhere("q.initiative_id IN (:...ids)", { ids })
        .setParameters({
          start: month.start,
          end: month.end,
          resolved: RESOLVED_QUERY_STATUSES,
          open: OPEN_QUERY_STATUSES,
        })
        .groupBy("q.initiative_id")
        .getRawMany<{
          initiative_id: string;
          rec: string;
          res: string;
          open: string;
          vendor: string;
          avg: string | null;
        }>();

      for (const row of queryRows) {
        const avg = row.avg == null || row.avg === "" ? null : Number(row.avg);
        queriesById.set(Number(row.initiative_id), {
          rec: Number(row.rec || 0),
          res: Number(row.res || 0),
          open: Number(row.open || 0),
          vendor: Number(row.vendor || 0),
          avg: avg == null || !Number.isFinite(avg) ? null : Math.round(avg * 10) / 10,
        });
      }
    }

    return {
      month,
      entities: [...INITIATIVE_ENTITIES],
      data: rows.map((row) => {
        const seconds = hoursById.get(row.id) || 0;
        return {
          ...this.serialize(row),
          hours_this_month: Math.round((seconds / 3600) * 10) / 10,
          queries: queriesById.get(row.id) || {
            rec: 0,
            res: 0,
            open: 0,
            vendor: 0,
            avg: null,
          },
        };
      }),
    };
  }

  async findOne(id: number, userId: number) {
    const row = await this.findVisibleInitiative(id, userId);
    return this.serialize(row);
  }

  async create(dto: UpsertInitiativeDto, userId: number) {
    const ownerInfo = await this.resolveOwner(dto);
    const data = this.normalize(dto, ownerInfo);
    const row = this.initiativeRepo.create({
      ...data,
      created_by: { id: userId } as any,
    });
    const saved = await this.initiativeRepo.save(row);
    return this.serialize(saved);
  }

  async update(id: number, dto: UpsertInitiativeDto, userId: number) {
    const row = await this.findVisibleInitiative(id, userId);
    const ownerInfo = await this.resolveOwner(dto);
    const data = this.normalize(dto, ownerInfo);
    const typeChanged = row.type !== data.type;
    Object.assign(row, data);
    row.updated_by = { id: userId } as any;
    const saved = await this.initiativeRepo.save(row);
    if (typeChanged) {
      await this.workLogRepo.update(
        { initiative_id: id, is_archived: false },
        {
          work_scope:
            saved.type === INITIATIVE_TYPE_ONGOING ? "ongoing" : "new",
        },
      );
    }
    return this.serialize(saved);
  }

  async tasksForInitiative(id: number, userId: number) {
    await this.findOne(id, userId);
    const rows = await this.taskRepo
      .createQueryBuilder("task")
      .select(["task.id", "task.title", "task.status"])
      .where("task.initiative_id = :id", { id })
      .andWhere("task.status NOT IN (:...closed)", {
        closed: [
          TaskStatus.COMPLETED,
          TaskStatus.CLOSED,
          TaskStatus.CANCELLED,
        ],
      })
      .orderBy("task.id", "DESC")
      .take(100)
      .getMany();
    return rows.map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
    }));
  }

  async openQueriesForInitiative(id: number, userId: number) {
    await this.findOne(id, userId);
    const rows = await this.queryRepo
      .createQueryBuilder("q")
      .select(["q.id", "q.title", "q.status", "q.waiting_on_vendor"])
      .where("q.is_archived = false")
      .andWhere("q.initiative_id = :id", { id })
      .andWhere("q.status IN (:...open)", { open: OPEN_QUERY_STATUSES })
      .orderBy("q.id", "DESC")
      .take(100)
      .getMany();
    return rows.map((query) => ({
      id: query.id,
      title: query.title,
      status: query.status,
      waiting_on_vendor: Boolean(query.waiting_on_vendor),
    }));
  }

  async assertInitiative(id: number, userId?: number): Promise<Initiative> {
    const row = await this.initiativeRepo.findOne({
      where: { id, is_archived: false },
      relations: ["created_by"],
    });
    if (!row) throw new BadRequestException("Initiative or system not found");
    if (userId) {
      try {
        await this.assertCanAccessInitiative(row, userId);
      } catch (error) {
        if (error instanceof ForbiddenException) {
          throw new BadRequestException("Initiative or system not found");
        }
        throw error;
      }
    }
    return row;
  }
}
