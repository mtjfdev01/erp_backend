import { Injectable, Logger } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { UserAuditLog } from "./entities/user-audit-log.entity";
import { LogUserAuditParams } from "./user-audit.types";
import { USER_AUDIT_SOURCES } from "./user-audit.constants";

@Injectable()
export class UserAuditService {
  private readonly logger = new Logger(UserAuditService.name);

  constructor(
    @InjectRepository(UserAuditLog)
    private readonly auditRepo: Repository<UserAuditLog>,
  ) {}

  /**
   * Never throws to callers — history must not disturb user CRUD.
   */
  async log(params: LogUserAuditParams): Promise<UserAuditLog | null> {
    try {
      if (!params.userId) return null;
      const row = this.auditRepo.create({
        user_id: params.userId,
        action: params.action,
        source: params.source || USER_AUDIT_SOURCES.STAFF_UI,
        changes: Array.isArray(params.changes) ? params.changes : [],
        performed_by_id: params.performedByUserId ?? null,
        metadata: params.metadata ?? null,
      });
      return await this.auditRepo.save(row);
    } catch (err: any) {
      this.logger.warn(
        `User audit log failed (user ${params.userId}): ${err?.message || err}`,
      );
      return null;
    }
  }

  async listForUser(
    userId: number,
    options?: { page?: number; pageSize?: number },
  ) {
    const page = Math.max(1, options?.page || 1);
    const pageSize = Math.min(100, Math.max(1, options?.pageSize || 50));
    const [data, total] = await this.auditRepo.findAndCount({
      where: { user_id: userId },
      relations: ["performed_by"],
      order: { created_at: "DESC", id: "DESC" },
      skip: (page - 1) * pageSize,
      take: pageSize,
    });

    const sanitized = data.map((row) => ({
      id: row.id,
      user_id: row.user_id,
      action: row.action,
      source: row.source,
      changes: row.changes || [],
      metadata: row.metadata,
      created_at: row.created_at,
      performed_by: row.performed_by
        ? {
            id: row.performed_by.id,
            email: row.performed_by.email,
            first_name: row.performed_by.first_name,
            last_name: row.performed_by.last_name,
          }
        : null,
    }));

    return {
      data: sanitized,
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / pageSize)),
      },
    };
  }
}
