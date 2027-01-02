import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { DataSource } from "typeorm";

@Injectable()
export class ComplaintReferenceCounterBootstrap implements OnModuleInit {
  private readonly logger = new Logger(ComplaintReferenceCounterBootstrap.name);

  constructor(private readonly dataSource: DataSource) {}

  async onModuleInit(): Promise<void> {
    if (this.dataSource.options.type !== "postgres") return;

    await this.dataSource.transaction(async (manager) => {
      await manager.query(`
        CREATE TABLE IF NOT EXISTS "complaint_reference_counters" (
          "type" varchar(3) NOT NULL,
          "department_code" varchar(4) NOT NULL,
          "year_month" varchar(4) NOT NULL,
          "last_sequence" bigint NOT NULL,
          CONSTRAINT "PK_complaint_reference_counters"
            PRIMARY KEY ("type", "department_code", "year_month")
        )
      `);

      await manager.query(`
        WITH existing_codes AS (
          SELECT regexp_match(
            "complaint_code",
            '^(CMP)-([A-Z]{2,4})-([0-9]{4})-([0-9]{4,})$'
          ) AS code_parts
          FROM "complaints"
          WHERE "complaint_code" ~ '^(CMP)-([A-Z]{2,4})-([0-9]{4})-([0-9]{4,})$'

          UNION ALL

          SELECT regexp_match(
            "ticket_tracking_code",
            '^(ISS)-([A-Z]{2,4})-([0-9]{4})-([0-9]{4,})$'
          ) AS code_parts
          FROM "complaints"
          WHERE "ticket_tracking_code" ~ '^(ISS)-([A-Z]{2,4})-([0-9]{4})-([0-9]{4,})$'
        ),
        seeded_counters AS (
          SELECT
            code_parts[1] AS "type",
            code_parts[2] AS "department_code",
            code_parts[3] AS "year_month",
            MAX(code_parts[4]::bigint) AS "last_sequence"
          FROM existing_codes
          GROUP BY code_parts[1], code_parts[2], code_parts[3]
        )
        INSERT INTO "complaint_reference_counters"
          ("type", "department_code", "year_month", "last_sequence")
        SELECT "type", "department_code", "year_month", "last_sequence"
        FROM seeded_counters
        ON CONFLICT ("type", "department_code", "year_month")
        DO UPDATE SET "last_sequence" = GREATEST(
          "complaint_reference_counters"."last_sequence",
          EXCLUDED."last_sequence"
        )
      `);
    });

    this.logger.log(
      "Ensured complaint and issue reference counters exist and are seeded",
    );
  }
}
