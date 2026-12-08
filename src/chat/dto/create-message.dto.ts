export class CreateChatMessageDto {
  id?: string;
  chatId: string;
  senderId?: string;
  text: string;
  type?: string;
  status?: string;
  timestamp?: string;
  replyTo?: any;
  forwardedFrom?: string;
  attachment?: any;
  voiceDuration?: number;
  taskId?: string;
  linkedTaskId?: string;
  mentions?: string[];
  reactions?: any[];
  participantIds?: string[];
  conversationName?: string;
  conversationType?: 'direct' | 'group' | 'channel';
}

export class ReactMessageDto {
  emoji: string;
  userId: string;
}
