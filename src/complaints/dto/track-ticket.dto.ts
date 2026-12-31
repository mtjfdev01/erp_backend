import { IsString, Matches } from "class-validator";

export class TrackTicketDto {
  @IsString()
  @Matches(/^TKT-(?:[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{10}|[A-F0-9]{32})$/)
  code: string;
}
