import {
  IsDateString,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateIf,
} from "class-validator";

export class CreateWorkLogDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  task_id?: number | null;

  @ValidateIf((o) => o.task_id == null || o.task_id === undefined || o.task_id === "")
  @IsString()
  @IsNotEmpty({ message: "Description is required when no task is selected" })
  @MaxLength(2000)
  description?: string;

  @IsDateString({}, { message: "started_at must be a valid ISO date-time" })
  started_at: string;

  @IsDateString({}, { message: "ended_at must be a valid ISO date-time" })
  ended_at: string;
}
