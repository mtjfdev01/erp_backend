import { IsOptional, IsString, IsNumber } from "class-validator";
import { Type } from "class-transformer";

export class CrowdfundingFiltersDto {
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  pageSize?: number;

  @IsOptional()
  @IsString()
  sortField?: string;

  @IsOptional()
  @IsString()
  sortOrder?: "ASC" | "DESC" | string;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  campaign_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  beneficiary_id?: number;
}
