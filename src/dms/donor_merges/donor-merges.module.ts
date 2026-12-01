import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { Donor } from "../donor/entities/donor.entity";
import { DonorMerge } from "./entities/donor-merge.entity";
import { DonorMergesService } from "./donor-merges.service";
import { DonorMergesController } from "./donor-merges.controller";
import { PermissionsModule } from "src/permissions/permissions.module";

@Module({
  imports: [
    TypeOrmModule.forFeature([Donor, DonorMerge]),
    PermissionsModule,
  ],
  controllers: [DonorMergesController],
  providers: [DonorMergesService],
  exports: [DonorMergesService],
})
export class DonorMergesModule {}
