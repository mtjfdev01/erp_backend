import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { WorkLog } from "./entities/work-log.entity";
import { CreateWorkLogDto } from "./dto/create-work-log.dto";
import { UpdateWorkLogDto } from "./dto/update-work-log.dto";
import { Task } from "../tasks/entities/task.entity";

@Injectable()
export class TimesheetsService {
  constructor(
    @InjectRepository(WorkLog)
    private readonly workLogRepo: Repository<WorkLog>,
    @InjectRepository(Task)
    private readonly taskRepo: Repository<Task>,
  ) {}

  private computeDurationSeconds(startedAt: Date, endedAt: Date): number {
    const ms = endedAt.getTime() - startedAt.getTime();
    if (!Number.isFinite(ms) || ms <= 0) {
      throw new BadRequestException("ended_at must be after started_at");
    }
    return Math.round(ms / 1000);
  }

  private assertOwned(log: WorkLog, userId: number): void {
    if (Number(log.user_id) !== Number(userId)) {
      throw new ForbiddenException("You can only manage your own work logs");
    }
  }

  private normalizeDescription(
    description: string | null | undefined,
    taskId: number | null | undefined,
  ): string | null {
    const trimmed =
      description == null ? "" : String(description).trim();
    if (!taskId && !trimmed) {
      throw new BadRequestException(
        "Description is required when no task is selected",
      );
    }
    return trimmed || null;
  }

  private async assertTaskExists(taskId: number | null | undefined): Promise<void> {
    if (taskId == null) return;
    const task = await this.taskRepo.findOne({
      where: { id: taskId },
      select: ["id"],
    });
    if (!task) {
      throw new NotFoundException(`Task ${taskId} not found`);
    }
  }

  async create(dto: CreateWorkLogDto, userId: number): Promise<WorkLog> {
    if (!userId) throw new BadRequestException("Authenticated user required");

    const taskId =
      dto.task_id === undefined || dto.task_id === null
        ? null
        : Number(dto.task_id);
    await this.assertTaskExists(taskId);

    const startedAt = new Date(dto.started_at);
    const endedAt = new Date(dto.ended_at);
    if (Number.isNaN(startedAt.getTime()) || Number.isNaN(endedAt.getTime())) {
      throw new BadRequestException("Invalid started_at or ended_at");
    }

    const description = this.normalizeDescription(dto.description, taskId);
    const duration_seconds = this.computeDurationSeconds(startedAt, endedAt);

    const row = this.workLogRepo.create({
      user_id: userId,
      task_id: taskId,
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

    const nextTaskId =
      dto.task_id !== undefined
        ? dto.task_id == null
          ? null
          : Number(dto.task_id)
        : log.task_id;
    if (dto.task_id !== undefined) {
      await this.assertTaskExists(nextTaskId);
      log.task_id = nextTaskId;
    }

    if (dto.description !== undefined) {
      log.description = this.normalizeDescription(dto.description, nextTaskId);
    } else if (!nextTaskId && !log.description) {
      throw new BadRequestException(
        "Description is required when no task is selected",
      );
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

  async findOne(id: number, userId: number): Promise<WorkLog> {
    const log = await this.workLogRepo.findOne({
      where: { id, is_archived: false },
      relations: ["task", "user"],
    });
    if (!log) throw new NotFoundException(`Work log ${id} not found`);
    this.assertOwned(log, userId);
    return log;
  }

  async list(params: {
    userId: number;
    startDate?: string;
    endDate?: string;
    taskId?: number;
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

    const qb = this.workLogRepo
      .createQueryBuilder("log")
      .leftJoinAndSelect("log.task", "task")
      .leftJoinAndSelect("log.user", "user")
      .where("log.is_archived = false")
      .andWhere("log.user_id = :userId", { userId: params.userId });

    if (params.startDate) {
      qb.andWhere("log.started_at >= :startDate", {
        startDate: new Date(params.startDate),
      });
    }
    if (params.endDate) {
      // Inclusive end-of-day if date-only
      const end = new Date(params.endDate);
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(params.endDate))) {
        end.setHours(23, 59, 59, 999);
      }
      qb.andWhere("log.started_at <= :endDate", { endDate: end });
    }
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

  /**
   * Day-grouped summary for timesheet week/day views.
   */
  async summary(params: {
    userId: number;
    startDate: string;
    endDate: string;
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

    const end = new Date(params.endDate);
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(params.endDate))) {
      end.setHours(23, 59, 59, 999);
    }

    const rows = await this.workLogRepo
      .createQueryBuilder("log")
      .select("DATE(log.started_at)", "work_date")
      .addSelect("COUNT(log.id)", "entry_count")
      .addSelect("COALESCE(SUM(log.duration_seconds), 0)", "duration_seconds")
      .where("log.is_archived = false")
      .andWhere("log.user_id = :userId", { userId: params.userId })
      .andWhere("log.started_at >= :startDate", {
        startDate: new Date(params.startDate),
      })
      .andWhere("log.started_at <= :endDate", { endDate: end })
      .groupBy("DATE(log.started_at)")
      .orderBy("DATE(log.started_at)", "ASC")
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
