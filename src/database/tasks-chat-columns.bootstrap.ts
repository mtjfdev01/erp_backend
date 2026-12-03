import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { DataSource } from "typeorm";

/**
 * Ensures optional chat-link columns exist on tasks when synchronize
 * did not apply them (e.g. sync off / older prod schema).
 * Safe additive ALTER only — no drops / type changes.
 */
@Injectable()
export class TasksChatColumnsBootstrap implements OnModuleInit {
  private readonly logger = new Logger(TasksChatColumnsBootstrap.name);

  constructor(private readonly dataSource: DataSource) {}

  async onModuleInit() {
    void this.ensureColumns().catch((err) => {
      this.logger.warn(
        `tasks chat columns ensure skipped: ${err?.message || err}`,
      );
    });
  }

  private async ensureColumns() {
    if (this.dataSource.options.type !== "postgres") return;

    await this.dataSource.query(`
      ALTER TABLE "tasks"
        ADD COLUMN IF NOT EXISTS "source_chat_id" varchar DEFAULT NULL;
    `);
    await this.dataSource.query(`
      ALTER TABLE "tasks"
        ADD COLUMN IF NOT EXISTS "source_message_id" varchar DEFAULT NULL;
    `);

    this.logger.log(
      'Ensured optional columns "source_chat_id" and "source_message_id" on tasks',
    );
  }
}
