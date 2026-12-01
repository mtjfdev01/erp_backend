import { Type } from "class-transformer";
import {
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from "class-validator";

export class DonorMergeExecuteDto {
  @Type(() => Number)
  @IsInt()
  master_donor_id: number;

  @Type(() => Number)
  @IsInt()
  secondary_donor_id: number;

  /** field_name → donor id whose value to keep */
  @IsObject()
  field_choices: Record<string, number>;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string | null;
}

export class DonorMergeFindDuplicatesDto {
  @IsOptional()
  @IsString()
  match_by?: string; // phone | email | cnic | name (comma-separated)

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  pageSize?: number;
}

export class DonorMergePreviewDto {
  @Type(() => Number)
  @IsInt()
  master_donor_id: number;

  @Type(() => Number)
  @IsInt()
  secondary_donor_id: number;

  @IsOptional()
  @IsObject()
  field_choices?: Record<string, number>;
}
