import { IsDateString, IsInt, IsOptional, Max, Min } from "class-validator";

export class CreateTaskDueReminderDto {
  @IsOptional()
  @IsDateString()
  remind_on_date?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  offset_days?: number;

  @IsInt()
  @Min(0)
  @Max(23)
  remind_at_hour: number;
}
