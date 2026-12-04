import { IsNotEmpty, IsString, MaxLength, MinLength } from "class-validator";

export class MessageOperationalQueryDto {
  @IsString()
  @IsNotEmpty()
  @MinLength(3)
  @MaxLength(4000)
  message: string;
}
