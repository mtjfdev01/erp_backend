import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateIf,
} from "class-validator";
import { Type } from "class-transformer";
import { CrowdfundingCampaignStatus } from "../entities/crowdfunding-campaign.entity";

export class CreateCrowdfundingCampaignDto {
  @IsString()
  @MaxLength(200)
  title: string;

  @IsOptional()
  @IsString()
  @MaxLength(220)
  slug?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  summary?: string;

  @IsOptional()
  @IsString()
  story?: string;

  @IsOptional()
  @IsString()
  cover_image_url?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  goal_amount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  currency?: string;

  @IsOptional()
  @IsEnum(CrowdfundingCampaignStatus)
  status?: CrowdfundingCampaignStatus;

  @IsOptional()
  @IsDateString()
  start_at?: string;

  @IsOptional()
  @IsDateString()
  @ValidateIf((o) => o.start_at != null)
  end_at?: string;

  /** Aid person (charity beneficiary) id. */
  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  beneficiary_id?: number | null;

  @IsOptional()
  @IsBoolean()
  allow_open_fundraisers?: boolean;

  @IsOptional()
  @IsBoolean()
  require_fundraiser_approval?: boolean;

  @IsOptional()
  @IsBoolean()
  is_featured?: boolean;

  @IsOptional()
  @IsString()
  share_message?: string;
}
