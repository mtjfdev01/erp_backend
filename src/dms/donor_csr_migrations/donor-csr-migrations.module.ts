import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { Donor } from "../donor/entities/donor.entity";
import { Organization } from "../organizations/entities/organization.entity";
import { CsrPoc } from "../organizations/entities/csr-poc.entity";
import { DonorOrganizationAffiliation } from "../organizations/entities/donor-organization-affiliation.entity";
import { DonorCsrMigration } from "./entities/donor-csr-migration.entity";
import { DonorCsrMigrationsService } from "./donor-csr-migrations.service";
import { DonorCsrMigrationsController } from "./donor-csr-migrations.controller";
import { PermissionsModule } from "src/permissions/permissions.module";

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Donor,
      Organization,
      CsrPoc,
      DonorOrganizationAffiliation,
      DonorCsrMigration,
    ]),
    PermissionsModule,
  ],
  controllers: [DonorCsrMigrationsController],
  providers: [DonorCsrMigrationsService],
  exports: [DonorCsrMigrationsService],
})
export class DonorCsrMigrationsModule {}
