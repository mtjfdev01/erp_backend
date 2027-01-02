import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { DataSource } from "typeorm";

/**
 * Ensures optional task columns exist when synchronize is disabled or the
 * database schema predates the entity fields.
 */
@Injectable()
export class TasksSchemaBootstrap implements OnModuleInit {
  private readonly logger = new Logger(TasksSchemaBootstrap.name);

  constructor(private readonly dataSource: DataSource) {}

  async onModuleInit(): Promise<void> {
    await this.ensureColumns();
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
    await this.dataSource.query(`
      ALTER TABLE "tasks"
        ADD COLUMN IF NOT EXISTS "initiative_id" integer DEFAULT NULL;
    `);

    this.logger.log(
      'Ensured optional task columns "source_chat_id", "source_message_id", and "initiative_id"',
    );
  }
}
