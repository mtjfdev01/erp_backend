import { MigrationInterface, QueryRunner } from "typeorm";

const DEPARTMENT_ENUM_TYPES = [
  "user_department_enum",
  "tasks_department_enum",
  "complaints_department_enum",
  "complaints_nominated_departments_enum",
  "complaint_meetings_attendee_departments_enum",
  "ceo_notes_department_enum",
  "hr_resume_collections_department_enum",
];

export class AddCeoOfficeToDepartmentEnums1798714000000
  implements MigrationInterface
{
  name = "AddCeoOfficeToDepartmentEnums1798714000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const enumType of DEPARTMENT_ENUM_TYPES) {
      await queryRunner.query(`
        DO $$
        BEGIN
          IF to_regtype('${enumType}') IS NOT NULL THEN
            EXECUTE format(
              'ALTER TYPE %I ADD VALUE IF NOT EXISTS %L',
              '${enumType}',
              'ceo_office'
            );
          END IF;
        END
        $$;
      `);
    }
  }

  public async down(): Promise<void> {
    throw new Error(
      "PostgreSQL enum values cannot be removed safely by this migration.",
    );
  }
}
