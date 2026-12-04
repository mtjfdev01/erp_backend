import { PartialType } from "@nestjs/mapped-types";
import { CreateCrowdfundingCampaignDto } from "./create-crowdfunding-campaign.dto";

export class UpdateCrowdfundingCampaignDto extends PartialType(
  CreateCrowdfundingCampaignDto,
) {}
