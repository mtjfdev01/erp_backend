import { ForbiddenException } from '@nestjs/common';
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
    findOne: jest.fn(),
    save: jest.fn(),
  };
  const conversationRepo = {
    findOne: jest.fn(),
  };

  let service: ChatService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new ChatService(
      messageRepo as any,
      conversationRepo as any,
      {} as any,
      {} as any,
      {} as any,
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
});
