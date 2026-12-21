import {
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from "class-validator";
import { Type } from "class-transformer";

export class UpdateWorkLogDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string | null;

  @IsOptional()
  @IsDateString({}, { message: "started_at must be a valid ISO date-time" })
  started_at?: string;

  @IsOptional()
  @IsDateString({}, { message: "ended_at must be a valid ISO date-time" })
  ended_at?: string;

  @IsOptional()
  @IsIn(["initiative", "new", "ongoing", "general"])
  work_scope?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  initiative_id?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  task_id?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  operational_query_id?: number | null;
}
