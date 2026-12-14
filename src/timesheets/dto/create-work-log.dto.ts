import {
  IsDateString,
  IsNotEmpty,
  IsString,
  MaxLength,
} from "class-validator";

export class CreateWorkLogDto {
  @IsString()
  @IsNotEmpty({ message: "Description is required" })
  @MaxLength(2000)
  description: string;

  @IsDateString({}, { message: "started_at must be a valid ISO date-time" })
  started_at: string;

  @IsDateString({}, { message: "ended_at must be a valid ISO date-time" })
  ended_at: string;
}
