import {
  IsString,
  IsOptional,
  IsEnum,
  IsArray,
  IsInt,
  IsBoolean,
  IsNotEmpty,
  MaxLength,
} from "class-validator";
import { Department } from "../../users/user.entity";
import { ComplaintCategory } from "../entities/complaint.entity";

export class UpdateComplaintCaseDto {
  @IsOptional()
  @IsString()
  @MaxLength(255)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  complainer_narrative?: string;

  @IsOptional()
  @IsEnum(Department)
  department?: Department;

  @IsOptional()
  @IsEnum(ComplaintCategory)
  complaint_category?: ComplaintCategory;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  complaint_category_custom?: string;

  @IsOptional()
  @IsString()
  project_name?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  accused_person_name?: string;

  @IsOptional()
  @IsBoolean()
  hide_complainer_identity?: boolean;

  @IsOptional()
  @IsInt()
  related_issue_id?: number | null;

  @IsOptional()
  @IsArray()
  @IsEnum(Department, { each: true })
  nominated_departments?: Department[];

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  nominated_user_ids?: number[];
}
