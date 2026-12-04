import {
  IsDateString,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from "class-validator";

export class UpdateWorkLogDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  task_id?: number | null;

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
}
