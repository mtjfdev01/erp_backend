import {
  IsString,
  IsOptional,
  IsEnum,
  IsDateString,
  IsArray,
  IsInt,
  IsBoolean,
  Min,
  Max,
} from "class-validator";
import { TaskPriority, TaskStatus } from "../entities/task.entity";

export class UpdateSubtaskDto {
  @IsOptional()
  @IsString()
  title?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsInt()
  parent_subtask_id?: number;

  @IsOptional()
  @IsEnum(TaskPriority)
  priority?: TaskPriority;

  @IsOptional()
  @IsEnum(TaskStatus)
  status?: TaskStatus;

  @IsOptional()
  @IsDateString()
  start_date?: string;

  @IsOptional()
  @IsDateString()
  due_date?: string;

  @IsOptional()
  @IsDateString()
  completed_date?: string;

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  assigned_user_ids?: number[];

  @IsOptional()
  @IsArray()
  assigned_users_meta?: Array<{
    user_id: number;
    department?: string;
    first_name?: string;
    last_name?: string;
    email?: string;
  }>;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  progress?: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  mov_items?: string[];

  @IsOptional()
  @IsString()
  last_progress_notes?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsString()
  reason?: string;

  @IsOptional()
  @IsBoolean()
  force_complete?: boolean;

  @IsOptional()
  @IsBoolean()
  admin_override?: boolean;
}
