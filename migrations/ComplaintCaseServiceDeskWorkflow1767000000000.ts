import { MigrationInterface, QueryRunner } from "typeorm";

export class ComplaintCaseServiceDeskWorkflow1767000000000
  implements MigrationInterface
{
  name = "ComplaintCaseServiceDeskWorkflow1767000000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "complaints" ADD COLUMN IF NOT EXISTS "accused_person_name" varchar(255)`,
    );
    await queryRunner.query(
      `ALTER TABLE "complaints" ADD COLUMN IF NOT EXISTS "hide_complainer_identity" boolean NOT NULL DEFAULT false`,
    );
    await queryRunner.query(
      `ALTER TABLE "complaint_comments" ADD COLUMN IF NOT EXISTS "is_internal" boolean NOT NULL DEFAULT false`,
    );
    await queryRunner.query(
      `ALTER TYPE "complaints_complaint_category_enum" ADD VALUE IF NOT EXISTS 'misuse_of_resources'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "complaint_comments" DROP COLUMN IF EXISTS "is_internal"`,
    );
    await queryRunner.query(
      `ALTER TABLE "complaints" DROP COLUMN IF EXISTS "hide_complainer_identity"`,
    );
    await queryRunner.query(
      `ALTER TABLE "complaints" DROP COLUMN IF EXISTS "accused_person_name"`,
    );
  }
}
