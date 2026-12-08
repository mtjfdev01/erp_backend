import { Type } from "class-transformer";
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
} from "class-validator";

export class DonorCsrMigrationPreviewDto {
  @Type(() => Number)
  @IsInt()
  source_donor_id: number;

  @IsOptional()
  @IsIn(["create_new", "attach_existing"])
  mode?: "create_new" | "attach_existing";

  @ValidateIf((o) => o.mode === "attach_existing")
  @Type(() => Number)
  @IsInt()
  csr_donor_id?: number;
}

export class DonorCsrMigrationExecuteDto {
  @Type(() => Number)
  @IsInt()
  source_donor_id: number;

  @IsIn(["create_new", "attach_existing"])
  mode: "create_new" | "attach_existing";

  /** Required when mode = attach_existing */
  @ValidateIf((o) => o.mode === "attach_existing")
  @Type(() => Number)
  @IsInt()
  csr_donor_id?: number;

  /** Company / CSR donor name (defaults to individual donor name when create_new) */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  csr_name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  csr_email?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  csr_phone?: string;

  @IsOptional()
  @IsString()
  csr_address?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  csr_city?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  csr_country?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  csr_registration_number?: string;

  /** Override POC display name (defaults to person name on the individual donor) */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  poc_name?: string;

  @IsOptional()
  @IsBoolean()
  poc_is_primary?: boolean;

  /** Attach to an existing POC under the CSR donor instead of creating one */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  existing_poc_id?: number;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string | null;
}

export class DonorCsrMigrationSearchDto {
  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsIn(["completed", "reversed", "all"])
  status?: "completed" | "reversed" | "all";

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  pageSize?: number;

  @IsOptional()
  @IsObject()
  filters?: Record<string, unknown>;
}
