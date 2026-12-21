import {
  IsDateString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from "class-validator";
import { Type } from "class-transformer";

export class CreateWorkLogDto {
  @IsString()
  @IsNotEmpty({ message: "Description is required" })
  @MaxLength(2000)
  description: string;

  @IsDateString({}, { message: "started_at must be a valid ISO date-time" })
  started_at: string;

  @IsDateString({}, { message: "ended_at must be a valid ISO date-time" })
  ended_at: string;

  /** initiative | general. Required for new logs from the Log Time form. */
  @IsOptional()
  @IsIn(["initiative", "new", "ongoing", "general"])
  work_scope?: string;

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
