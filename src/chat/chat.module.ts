import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtModule } from '@nestjs/jwt';
import { ChatMessageEntity } from './entities/chat-message.entity';
import { ConversationEntity } from './entities/conversation.entity';
import { ChatPushSubscriptionEntity } from './entities/chat-push-subscription.entity';
import { ChatService } from './chat.service';
import { ChatPushService } from './chat-push.service';
import { ChatPushController } from './chat-push.controller';
import { ChatController } from './chat.controller';
import { ChatSessionController } from './chat-session.controller';
import { ChatGateway } from './chat.gateway';
import { ChatJwtGuard } from './guards/chat-jwt.guard';
import { TasksModule } from '../tasks/tasks.module';
import { User } from '../users/user.entity';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ChatMessageEntity,
      ConversationEntity,
      ChatPushSubscriptionEntity,
      User,
    ]),
    JwtModule.register({
      secret: process.env.JWT_SECRET || 'your-secret-key',
    }),
    forwardRef(() => TasksModule),
  ],
  controllers: [ChatController, ChatPushController, ChatSessionController],
  providers: [ChatService, ChatPushService, ChatGateway, ChatJwtGuard],
  exports: [ChatService, ChatPushService, ChatGateway, ChatJwtGuard],
})
export class ChatModule {}
