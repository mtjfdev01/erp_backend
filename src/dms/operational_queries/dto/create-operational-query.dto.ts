import {
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
} from "class-validator";

export class CreateOperationalQueryDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  subject_type: string;

  @IsInt()
  subject_id: number;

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
  @IsInt()
  approver_id?: number;

  @IsObject()
  payload: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  title?: string;

  @IsOptional()
  @IsObject()
  subject_meta?: Record<string, unknown>;
}
