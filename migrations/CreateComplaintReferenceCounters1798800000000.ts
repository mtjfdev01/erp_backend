import { MigrationInterface, QueryRunner } from "typeorm";

export class CreateComplaintReferenceCounters1798800000000
  implements MigrationInterface
{
  name = "CreateComplaintReferenceCounters1798800000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "complaints"
      ALTER COLUMN "complaint_code" TYPE character varying(36)
    `);

    await queryRunner.query(`
      CREATE TABLE "complaint_reference_counters" (
        "type" character varying(3) NOT NULL,
        "department_code" character varying(4) NOT NULL,
        "year_month" character(4) NOT NULL,
        "last_sequence" bigint NOT NULL,
        CONSTRAINT "PK_complaint_reference_counters"
          PRIMARY KEY ("type", "department_code", "year_month"),
        CONSTRAINT "CHK_complaint_reference_counter_type"
          CHECK ("type" IN ('CMP', 'ISS')),
        CONSTRAINT "CHK_complaint_reference_counter_department"
          CHECK ("department_code" ~ '^[A-Z]{2,4}$'),
        CONSTRAINT "CHK_complaint_reference_counter_month"
          CHECK ("year_month" ~ '^[0-9]{4}$'),
        CONSTRAINT "CHK_complaint_reference_counter_sequence"
          CHECK ("last_sequence" > 0)
      )
    `);

    await queryRunner.query(`
      INSERT INTO "complaint_reference_counters"
        ("type", "department_code", "year_month", "last_sequence")
      SELECT
        split_part(code, '-', 1),
        split_part(code, '-', 2),
        split_part(code, '-', 3),
        MAX(split_part(code, '-', 4)::bigint)
      FROM (
        SELECT "complaint_code" AS code
        FROM "complaints"
        WHERE "complaint_code" IS NOT NULL
        UNION ALL
        SELECT "ticket_tracking_code" AS code
        FROM "complaints"
        WHERE "ticket_tracking_code" IS NOT NULL
      ) AS existing_codes
      WHERE code ~ '^(CMP|ISS)-[A-Z]{2,4}-[0-9]{4}-[0-9]+$'
      GROUP BY 1, 2, 3
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "complaint_reference_counters"`);
    await queryRunner.query(`
      ALTER TABLE "complaints"
      ALTER COLUMN "complaint_code" TYPE character varying(32)
    `);
  }
}
