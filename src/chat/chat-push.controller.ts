import {
  Body,
  Controller,
  Delete,
  Get,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ChatJwtGuard } from './guards/chat-jwt.guard';
import { ChatPushService } from './chat-push.service';

@Controller('chat/push')
@UseGuards(ChatJwtGuard)
export class ChatPushController {
  constructor(private readonly chatPushService: ChatPushService) {}

  @Get('status')
  async getStatus(@Req() req: any, @Query('endpoint') endpoint?: string) {
    const userId = req?.user?.id ? String(req.user.id) : '';
    return {
      success: true,
      data: await this.chatPushService.getStatus(userId, endpoint),
    };
  }

  @Post('subscriptions')
  async subscribe(@Req() req: any, @Body() body: any) {
    const userId = req?.user?.id ? String(req.user.id) : '';
    return {
      success: true,
      data: await this.chatPushService.subscribe(userId, body),
    };
  }

  @Delete('subscriptions')
  async unsubscribe(@Req() req: any, @Body() body: { endpoint?: string }) {
    const userId = req?.user?.id ? String(req.user.id) : '';
    return {
      success: true,
      data: await this.chatPushService.unsubscribe(userId, body?.endpoint),
    };
  }
}
