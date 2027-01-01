import { IsString, Matches } from "class-validator";

export class TrackTicketDto {
  @IsString()
  @Matches(
    /^(?:ISS-[A-Z]{2,4}-\d{4}-\d{4,}|TKT-(?:[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{10}|[A-F0-9]{32}))$/,
  )
  code: string;
}
