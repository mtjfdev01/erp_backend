import {
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateIf,
} from "class-validator";
import { Type } from "class-transformer";

export class CreateOperationalQueryDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  subject_type: string;

  /**
   * Required for donation_box / donation subjects.
   * Optional for general.manual_* (defaults to requester id).
   */
  @ValidateIf(
    (o) =>
      String(o.subject_type || "").trim() !== "general" ||
      (o.subject_id != null && o.subject_id !== ""),
  )
  @Type(() => Number)
  @IsInt()
  @Min(1)
  subject_id?: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  action: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  reason?: string;

  /** Optional — when omitted, workflow routes to the requester's manager. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  approver_id?: number;

  @IsOptional()
  @IsObject()
  payload?: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  title?: string;

  @IsOptional()
  @IsObject()
  subject_meta?: Record<string, unknown>;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  initiative_id?: number | null;

  @IsOptional()
  @IsBoolean()
  waiting_on_vendor?: boolean;
}
