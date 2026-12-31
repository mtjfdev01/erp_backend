import { MigrationInterface, QueryRunner } from "typeorm";

export class ComplaintNominatedDepartmentsCeoOffice1798710000000
  implements MigrationInterface
{
  name = "ComplaintNominatedDepartmentsCeoOffice1798710000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "complaints_nominated_departments_enum" ADD VALUE IF NOT EXISTS 'ceo_office'`,
    );
  }

  public async down(): Promise<void> {
    throw new Error(
      "PostgreSQL enum values cannot be removed safely by this migration.",
    );
  }
}
