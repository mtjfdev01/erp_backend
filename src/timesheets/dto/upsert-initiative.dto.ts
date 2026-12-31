import {
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from "class-validator";
import { Type } from "class-transformer";
import {
  INITIATIVE_ENTITIES,
  INITIATIVE_TYPES,
} from "../initiative.constants";

const YMD = /^\d{4}-\d{2}-\d{2}$/;

export class UpsertInitiativeDto {
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  title: string;

  @IsIn([...INITIATIVE_TYPES])
  type: string;

  @IsArray()
  @ArrayMinSize(1)
  @IsIn([...INITIATIVE_ENTITIES], { each: true })
  entities: string[];

  @IsString()
  @MinLength(1)
  @MaxLength(160)
  owner: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  owner_id?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  outcome?: string | null;

  @IsOptional()
  @Matches(YMD, { message: "start_date must be YYYY-MM-DD" })
  start_date?: string | null;

  @IsOptional()
  @Matches(YMD, { message: "target_date must be YYYY-MM-DD" })
  target_date?: string | null;

  @IsString()
  @MaxLength(40)
  status: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100)
  pct?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  support?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  measure?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  remarks?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  vendor?: string | null;
}
