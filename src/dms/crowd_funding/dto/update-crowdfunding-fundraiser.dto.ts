import { PartialType, OmitType } from "@nestjs/mapped-types";
import { IsOptional, IsString } from "class-validator";
import { CreateCrowdfundingFundraiserDto } from "./create-crowdfunding-fundraiser.dto";

export class UpdateCrowdfundingFundraiserDto extends PartialType(
  OmitType(CreateCrowdfundingFundraiserDto, ["campaign_id"] as const),
) {
  @IsOptional()
  @IsString()
  rejection_reason?: string | null;
}
