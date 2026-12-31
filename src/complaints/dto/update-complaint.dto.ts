import {
  IsString,
  IsOptional,
  IsEnum,
  IsDateString,
  IsArray,
  IsInt,
  IsIn,
  MaxLength,
} from "class-validator";
import {
  ComplaintPriority,
  ComplaintStatus,
  ComplaintWorkflowType,
  ComplaintType,
  ComplaintKind,
  ComplaintScope,
  RecurrenceEndType,
} from "../entities/complaint.entity";
import { Department } from "../../users/user.entity";

export class UpdateComplaintDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  request_category?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  request_problem?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  request_location?: string;

  @IsOptional()
  @IsIn(["me", "dept", "site"])
  request_impact?: "me" | "dept" | "site";

  @IsOptional()
  @IsString()
  title?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsEnum(Department)
  department?: Department;

  @IsOptional()
  @IsEnum(ComplaintPriority)
  priority?: ComplaintPriority;

  @IsOptional()
  @IsEnum(ComplaintKind)
  type?: ComplaintKind;

  @IsOptional()
  @IsEnum(ComplaintScope)
  scope?: ComplaintScope;

  @IsOptional()
  @IsEnum(ComplaintStatus)
  status?: ComplaintStatus;

  @IsOptional()
  @IsEnum(ComplaintWorkflowType)
  workflow_type?: ComplaintWorkflowType;

  @IsOptional()
  @IsEnum(ComplaintType)
  complaint_type?: ComplaintType;

  @IsOptional()
  @IsDateString()
  start_date?: string;

  @IsOptional()
  @IsDateString()
  due_date?: string;

  @IsOptional()
  @IsString()
  project_id?: string;

  @IsOptional()
  @IsString()
  project_name?: string;

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  assigned_users?: number[];

  @IsOptional()
  @IsArray()
  assigned_users_meta?: Array<{ user_id: number; department: Department }>;

  @IsOptional()
  @IsString()
  recurrence_rule?: string;

  @IsOptional()
  @IsDateString()
  recurrence_next_date?: string;

  @IsOptional()
  @IsEnum(RecurrenceEndType)
  recurrence_end_type?: RecurrenceEndType;

  @IsOptional()
  @IsDateString()
  recurrence_end_date?: string;

  @IsOptional()
  @IsInt()
  recurrence_end_occurrences?: number;

  @IsOptional()
  @IsInt()
  reported_by_id?: number;

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  approval_required_user_ids?: number[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  mov_items?: string[];

  @IsOptional()
  @IsArray()
  mov_assignments?: {
    mov_index: number;
    user_id: number | null;
  }[];
}
