import {
  IsDateString,
  IsOptional,
  IsString,
  MaxLength,
} from "class-validator";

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
}
