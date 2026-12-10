import { ForbiddenException } from '@nestjs/common';
jest.mock('web-push', () => ({}));

import { ChatService } from './chat.service';

describe('ChatService.linkMessageToTask', () => {
  const message = {
    id: 'message-1',
    chat_id: 'conversation-1',
    conversation_id: 'conversation-1',
    sender_id: '7',
    text: 'Please make this a task',
    type: 'text',
    status: 'sent',
    timestamp: new Date().toISOString(),
    linked_task_id: null,
  };
  const messageRepo = {
    create: jest.fn((value) => value),
    findOne: jest.fn(),
    save: jest.fn(),
  };
  const conversationRepo = {
    create: jest.fn((value) => value),
    findOne: jest.fn(),
    save: jest.fn(async (value) => value),
  };
  const chatGateway = {
    broadcastConversationUpdate: jest.fn(),
    broadcastNewMessage: jest.fn(),
    broadcastMessageReactionUpdated: jest.fn(),
  };

  let service: ChatService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new ChatService(
      messageRepo as any,
      conversationRepo as any,
      chatGateway as any,
      { sendToUser: jest.fn().mockResolvedValue(0) } as any,
    );
    messageRepo.findOne.mockResolvedValue({ ...message });
    messageRepo.save.mockImplementation(async (saved) => saved);
    conversationRepo.findOne.mockResolvedValue({
      participant_ids: ['7', '8'],
    });
  });

  it('persists the task link for a conversation participant', async () => {
    const result = await service.linkMessageToTask('message-1', '42', '7');

    expect(messageRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ linked_task_id: '42' }),
    );
    expect(result.linkedTaskId).toBe('42');
  });

  it('rejects users who are not conversation participants', async () => {
    await expect(
      service.linkMessageToTask('message-1', '42', '9'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(messageRepo.save).not.toHaveBeenCalled();
  });

  it('persists plain message content and forwarding metadata', async () => {
    conversationRepo.findOne.mockResolvedValue(null);
    messageRepo.save.mockImplementation(async (saved) => saved);

    const result = await service.saveMessage({
      chatId: 'conversation-1',
      senderId: '7',
      text: 'Forwarded message',
      type: 'voice',
      forwardedFrom: 'Sam',
      replyTo: { id: 'parent-message' },
      attachment: { type: 'audio', url: 'https://example.test/voice.webm' },
      voiceDuration: 4,
      participantIds: ['7'],
    });

    expect(messageRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Forwarded message',
        forwarded_from: 'Sam',
        reply_to: { id: 'parent-message' },
        attachment: { type: 'audio', url: 'https://example.test/voice.webm' },
        voice_duration: 4,
      }),
    );
    expect(result).toMatchObject({
      text: 'Forwarded message',
      forwardedFrom: 'Sam',
      replyTo: { id: 'parent-message' },
      attachment: { type: 'audio', url: 'https://example.test/voice.webm' },
      voiceDuration: 4,
    });
    expect(result).not.toHaveProperty('isEncrypted');
  });

  it('persists a reaction and broadcasts the updated message to participants', async () => {
    const result = await service.reactToMessage('message-1', '👍', '7');

    expect(messageRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        reactions: [{ emoji: '👍', userIds: ['7'] }],
      }),
    );
    expect(chatGateway.broadcastMessageReactionUpdated).toHaveBeenCalledWith(
      'conversation-1',
      expect.objectContaining({
        reactions: [{ emoji: '👍', userIds: ['7'] }],
      }),
      ['7', '8'],
    );
    expect(result.reactions).toEqual([{ emoji: '👍', userIds: ['7'] }]);
  });
});
