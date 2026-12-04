import {
  IsEmail,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from "class-validator";
import { Type } from "class-transformer";
import { CrowdfundingFundraiserStatus } from "../entities/crowdfunding-fundraiser.entity";

export class CreateCrowdfundingFundraiserDto {
  @IsNumber()
  @Type(() => Number)
  campaign_id: number;

  @IsString()
  @MaxLength(200)
  display_name: string;

  @IsOptional()
  @IsString()
  @MaxLength(220)
  slug?: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(255)
  email?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  phone?: string;

  @IsOptional()
  @IsString()
  personal_message?: string;

  @IsOptional()
  @IsString()
  cover_image_url?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  goal_amount?: number;

  @IsOptional()
  @IsEnum(CrowdfundingFundraiserStatus)
  status?: CrowdfundingFundraiserStatus;

  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  donor_id?: number | null;

  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  user_id?: number | null;
}
