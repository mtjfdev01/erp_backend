import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { JwtModule } from "@nestjs/jwt";
import { CrowdFundingService } from "./crowd_funding.service";
import { CrowdFundingController } from "./crowd_funding.controller";
import { PublicCrowdFundingController } from "./public-crowd-funding.controller";
import { CrowdfundingCampaign } from "./entities/crowdfunding-campaign.entity";
import { CrowdfundingFundraiser } from "./entities/crowdfunding-fundraiser.entity";
import { AidPerson } from "../aid/entities/aid-person.entity";
import { Donation } from "../../donations/entities/donation.entity";
import { PermissionsModule } from "../../permissions/permissions.module";

@Module({
  imports: [
    TypeOrmModule.forFeature([
      CrowdfundingCampaign,
      CrowdfundingFundraiser,
      AidPerson,
      Donation,
    ]),
    JwtModule.register({
      secret: process.env.JWT_SECRET || "your-secret-key",
      signOptions: { expiresIn: "24h" },
    }),
    PermissionsModule,
  ],
  controllers: [CrowdFundingController, PublicCrowdFundingController],
  providers: [CrowdFundingService],
  exports: [CrowdFundingService, TypeOrmModule],
})
export class CrowdFundingModule {}
