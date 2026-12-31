import { Body, Controller, HttpStatus, Post, Res } from "@nestjs/common";
import { Response } from "express";
import { ComplaintsService } from "./complaints.service";
import { TrackTicketDto } from "./dto/track-ticket.dto";

@Controller("tickets/public")
export class TicketPublicController {
  constructor(private readonly complaintsService: ComplaintsService) {}

  @Post("track")
  async trackByCode(@Body() dto: TrackTicketDto, @Res() res: Response) {
    const result = await this.complaintsService.trackTicketByCode(dto.code);
    return res.status(HttpStatus.OK).json({ success: true, data: result });
  }
}
