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
  let reactionTransactionQueue: Promise<void> = Promise.resolve();
  const messageRepo = {
    create: jest.fn((value) => value),
    findOne: jest.fn(),
    save: jest.fn(),
    manager: {
      query: jest.fn(),
      transaction: jest.fn((operation) => {
        const result = reactionTransactionQueue.then(() =>
          operation({ getRepository: () => messageRepo }),
        );
        reactionTransactionQueue = result.then(
          () => undefined,
          () => undefined,
        );
        return result;
      }),
    },
  };
  const conversationRepo = {
    create: jest.fn((value) => value),
    findOne: jest.fn(),
    save: jest.fn(async (value) => value),
  };
  const userRepo = {
    find: jest.fn(),
  };
  const chatGateway = {
    broadcastConversationUpdate: jest.fn(),
    broadcastNewMessage: jest.fn(),
    broadcastMessageReactionUpdated: jest.fn(),
    broadcastUserAvatarUpdated: jest.fn(),
  };

  let service: ChatService;

  beforeEach(() => {
    jest.clearAllMocks();
    reactionTransactionQueue = Promise.resolve();
    userRepo.find.mockResolvedValue([]);
    service = new ChatService(
      messageRepo as any,
      conversationRepo as any,
      userRepo as any,
      chatGateway as any,
      { sendToUser: jest.fn().mockResolvedValue(0) } as any,
    );
    messageRepo.findOne.mockResolvedValue({ ...message });
    messageRepo.save.mockImplementation(async (saved) => saved);
    conversationRepo.findOne.mockResolvedValue({
      participant_ids: ['7', '8'],
    });
  });

  it('returns the saved profile avatar when listing chat users', async () => {
    const avatarUrl = 'data:image/jpeg;base64,profile-photo';
    userRepo.find.mockResolvedValueOnce([
      {
        id: 7,
        first_name: 'Sam',
        last_name: 'User',
        email: 'sam@example.test',
        role: 'user',
        department: 'it',
        manager_id: null,
      },
    ]);
    messageRepo.manager.query
      .mockResolvedValueOnce([
        {
          user_id: '7',
          avatar_url: avatarUrl,
          updated_at: new Date('2026-12-19T00:00:00.000Z'),
        },
      ])
      .mockResolvedValueOnce([
        {
          user_id: 7,
          manager_ids: [3, 4],
        },
      ]);

    const users = await service.getChatUsers();

    expect(userRepo.find).toHaveBeenCalledWith({
      select: ['id', 'first_name', 'last_name', 'email', 'role', 'department', 'manager_id'],
      order: { id: 'ASC' },
    });
    expect(messageRepo.manager.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM user_managers'),
    );
    expect(users[0].avatar_url).toBe(avatarUrl);
    expect(users[0].manager_ids).toEqual([3, 4]);
    expect(users[0].name).toBe('Sam User');
    expect(users[0].department).toBe('it');
  });

  it('still returns users when the optional multi-manager relationship table is unavailable', async () => {
    const avatarUrl = 'data:image/jpeg;base64,profile-photo';
    userRepo.find.mockResolvedValueOnce([
      {
        id: 7,
        first_name: 'Sam',
        last_name: 'User',
        email: 'sam@example.test',
        role: 'user',
        department: 'it',
        manager_id: 3,
      },
    ]);
    messageRepo.manager.query
      .mockResolvedValueOnce([
        {
          user_id: '7',
          avatar_url: avatarUrl,
          updated_at: new Date('2026-12-19T00:00:00.000Z'),
        },
      ])
      .mockRejectedValueOnce(new Error('relation "user_managers" does not exist'));

    const users = await service.getChatUsers();

    expect(users[0].avatar_url).toBe(avatarUrl);
    expect(users[0].manager_id).toBe(3);
    expect(users[0].manager_ids).toEqual([3]);
  });

  it('surfaces user-directory database failures instead of returning a stale-capable empty result', async () => {
    userRepo.find.mockRejectedValue(new Error('database unavailable'));

    await expect(service.getChatUsers()).rejects.toThrow('Could not fetch chat users.');
  });

  it('persists and broadcasts profile avatars with their update timestamp', async () => {
    const avatarUrl = 'data:image/jpeg;base64,profile-photo';
    const updatedAt = new Date('2026-12-14T09:00:00.000Z');
    messageRepo.manager.query.mockResolvedValue([{ updated_at: updatedAt }]);

    const result = await service.updateUserAvatar('7', avatarUrl);

    expect(messageRepo.manager.query).toHaveBeenCalledWith(
      expect.stringContaining('RETURNING updated_at'),
      ['7', avatarUrl],
    );
    expect(result).toEqual({
      userId: '7',
      avatarUrl,
      updatedAt: updatedAt.toISOString(),
    });
    expect(chatGateway.broadcastUserAvatarUpdated).toHaveBeenCalledWith(
      '7',
      avatarUrl,
      updatedAt.toISOString(),
    );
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

  it('removes the user reaction when they select the same emoji again', async () => {
    messageRepo.findOne.mockResolvedValueOnce({
      ...message,
      reactions: [{ emoji: '👍', userIds: ['7', '8'] }],
    });

    const result = await service.reactToMessage('message-1', '👍', '7');

    expect(result.reactions).toEqual([{ emoji: '👍', userIds: ['8'] }]);
  });

  it('replaces the user reaction when they select a different emoji', async () => {
    messageRepo.findOne.mockResolvedValueOnce({
      ...message,
      reactions: [
        { emoji: '👍', userIds: ['7', '8'] },
        { emoji: '❤️', userIds: ['9'] },
      ],
    });

    const result = await service.reactToMessage('message-1', '❤️', '7');

    expect(result.reactions).toEqual([
      { emoji: '👍', userIds: ['8'] },
      { emoji: '❤️', userIds: ['9', '7'] },
    ]);
  });

  it('normalizes numeric and string user IDs when toggling a reaction', async () => {
    messageRepo.findOne.mockResolvedValueOnce({
      ...message,
      reactions: [{ emoji: '👍', userIds: [7] }],
    });

    const result = await service.reactToMessage('message-1', '👍', '7');

    expect(result.reactions).toEqual([]);
  });

  it('keeps both users in one emoji group when they react concurrently', async () => {
    let storedReactions: Array<{ emoji: string; userIds: string[] }> = [];
    messageRepo.findOne.mockImplementation(async () => ({
      ...message,
      reactions: storedReactions,
    }));
    messageRepo.save.mockImplementation(async (saved) => {
      storedReactions = saved.reactions;
      return saved;
    });

    await Promise.all([
      service.reactToMessage('message-1', '👍', '7'),
      service.reactToMessage('message-1', '👍', '8'),
    ]);

    expect(storedReactions).toEqual([{ emoji: '👍', userIds: ['7', '8'] }]);
  });
});
