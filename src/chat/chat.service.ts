import {
  Injectable,
  Logger,
  OnModuleInit,
  BadRequestException,
  ForbiddenException,
  InternalServerErrorException,
  NotFoundException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ChatMessageEntity } from './entities/chat-message.entity';
import { ConversationEntity } from './entities/conversation.entity';
import { User } from '../users/user.entity';
import { CreateChatMessageDto, ReactMessageDto } from './dto/create-message.dto';
import { CreateConversationDto } from './dto/create-conversation.dto';
import { ChatGateway } from './chat.gateway';
import { ChatPushService } from './chat-push.service';

@Injectable()
export class ChatService implements OnModuleInit {
  private readonly logger = new Logger(ChatService.name);

  // In-memory cache for fast sub-millisecond retrieval with mutation-based invalidation
  private conversationsCache = new Map<string, { data: any[]; expiresAt: number }>();
  private readonly CACHE_TTL_MS = 15000; // 15 seconds

  public invalidateCache(userId?: string) {
    if (userId) {
      this.conversationsCache.delete(userId);
    } else {
      this.conversationsCache.clear();
    }
  }

  async getChatUsers(): Promise<any[]> {
    try {
      const rawUsers = await this.userRepo.find({
        select: ['id', 'first_name', 'last_name', 'email', 'role', 'department', 'manager_id'],
        order: { id: 'ASC' },
      });
      const avatarRows = await this.messageRepo.manager.query(
        'SELECT user_id, avatar_url, updated_at FROM chat_user_profiles',
      );
      const avatarByUserId = new Map<string, any>(
        (avatarRows || []).map((row: any) => [String(row.user_id), row]),
      );

      let reportingManagers: any[] = [];
      try {
        reportingManagers = await this.messageRepo.manager.query(
          `SELECT user_id::text AS user_id,
                  array_agg(manager_id ORDER BY manager_id) AS manager_ids
           FROM user_managers
           GROUP BY user_id`,
        );
      } catch (err) {
        this.logger.warn(
          `Could not load multi-manager relationships: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }

      const managerIdsByUserId = new Map<string, any[]>(
        (reportingManagers || []).map((row: any) => [
          String(row.user_id),
          Array.isArray(row.manager_ids) ? row.manager_ids : [],
        ] as [string, any[]]),
      );
      return (rawUsers || []).map((u: any) => {
        const displayName =
          [u.first_name, u.last_name].filter(Boolean).join(' ').trim() ||
          (u.email ? u.email.split('@')[0] : 'User');
        const managerIds = managerIdsByUserId.get(String(u.id)) || [];
        if (u.manager_id && !managerIds.map(String).includes(String(u.manager_id))) {
          managerIds.push(u.manager_id);
        }
        const avatar = avatarByUserId.get(String(u.id));
        return {
          id: u.id,
          name: displayName,
          first_name: u.first_name || displayName,
          last_name: u.last_name || '',
          email: u.email,
          role: u.role || 'user',
          department: u.department || 'general',
          department_id: u.department || 'general',
          manager_id: u.manager_id || null,
          manager_ids: managerIds,
          status: 'offline',
          avatar_url: avatar?.avatar_url || null,
          avatar_updated_at: avatar?.updated_at || null,
          isActive: true,
        };
      });
    } catch (err) {
      this.logger.error(
        'Could not fetch chat users.',
        err instanceof Error ? err.stack : undefined,
      );
      throw new InternalServerErrorException('Could not fetch chat users.');
    }
  }

  async getDepartments(): Promise<string[]> {
    try {
      const adminModule = await import('../utils/admin');
      if (Array.isArray(adminModule.departments) && adminModule.departments.length > 0) {
        return adminModule.departments;
      }
    } catch {}

    return [
      'admin',
      'store',
      'procurements',
      'accounts_and_finance',
      'program',
      'it',
      'hr',
      'marketing',
      'audio_video',
      'fund_raising',
      'meal',
      'health',
      'executive_office',
      'ceo',
      'internal_audit',
      'crd',
      'aas_lab',
    ];
  }

  constructor(
    @InjectRepository(ChatMessageEntity)
    private readonly messageRepo: Repository<ChatMessageEntity>,
    @InjectRepository(ConversationEntity)
    private readonly conversationRepo: Repository<ConversationEntity>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @Inject(forwardRef(() => ChatGateway))
    private readonly chatGateway: ChatGateway,
    private readonly chatPushService: ChatPushService,
  ) {}

  async onModuleInit() {
    await this.ensureMessageArchiveColumns();
    await this.ensureInitialChannels();
  }

  private async ensureMessageArchiveColumns() {
    try {
      await this.messageRepo.manager.query(`
        ALTER TABLE chat_messages
          ADD COLUMN IF NOT EXISTS deleted_for jsonb NOT NULL DEFAULT '[]'::jsonb,
          ADD COLUMN IF NOT EXISTS deleted_for_everyone boolean NOT NULL DEFAULT false,
          ADD COLUMN IF NOT EXISTS deleted_at timestamptz NULL,
          ADD COLUMN IF NOT EXISTS deleted_by varchar(60) NULL,
          ADD COLUMN IF NOT EXISTS edited_at timestamptz NULL;
      `);
      // ADDED: Store chat profile pictures in dedicated table because "users" can be a view/foreign table
      await this.messageRepo.manager.query(`
        CREATE TABLE IF NOT EXISTS chat_user_profiles (
          user_id varchar(60) PRIMARY KEY,
          avatar_url text NULL,
          updated_at timestamptz NOT NULL DEFAULT NOW()
        );
      `);
    } catch (err: any) {
      this.logger.error(`Could not ensure message archive columns: ${err?.message}`, err?.stack);
      throw err;
    }
  }

  /**
   * Ensure default organizational channels exist in database
   */
  private async ensureInitialChannels() {
    try {
      const count = await this.conversationRepo.count();
      if (count === 0) {
        this.logger.log('Seeding initial departmental communication channels in task_db...');
        const initialChannels: Partial<ConversationEntity>[] = [
          {
            id: 'chat_dept_program',
            name: 'Program & Operations',
            title: 'Program & Operations',
            type: 'channel',
            avatar_bg: 'bg-emerald-600',
            avatar_url: 'bg-emerald-600',
            participant_ids: ['3', '6', '5'],
            admin_ids: ['6'],
            department: 'program',
            department_id: 'program',
            created_by: '6',
            is_readonly: false,
            is_pinned: true,
            description: 'Official department channel for MTJF Program, Operations & Field Work.',
            last_message: {
              text: 'Field team update: All task deliverables for the current cycle are on schedule.',
              timestamp: new Date().toISOString(),
              senderId: '6',
              type: 'text',
            },
            unread_counts: { '5': 0, '3': 0 },
          },
          {
            id: 'chat_dept_admin',
            name: 'Executive Administration',
            title: 'Executive Administration',
            type: 'channel',
            avatar_bg: 'bg-slate-700',
            avatar_url: 'bg-slate-700',
            participant_ids: ['5', '6', '4', '2', '1', '3'],
            admin_ids: ['5'],
            department: 'admin',
            department_id: 'admin',
            created_by: '5',
            is_readonly: false,
            is_pinned: true,
            description: 'Central announcements & cross-departmental coordination.',
            last_message: {
              text: 'Please ensure all monthly procurement audits and task time logs are submitted.',
              timestamp: new Date().toISOString(),
              senderId: '5',
              type: 'text',
            },
            unread_counts: { '1': 0, '2': 0, '3': 0 },
          },
          {
            id: 'chat_dept_store',
            name: 'Store & Warehouse Operations',
            title: 'Store & Warehouse Operations',
            type: 'channel',
            avatar_bg: 'bg-cyan-600',
            avatar_url: 'bg-cyan-600',
            participant_ids: ['1', '2', '5'],
            admin_ids: ['2'],
            department: 'store',
            department_id: 'store',
            created_by: '2',
            is_readonly: false,
            description: 'Inventory, supplies dispatch, and warehouse logistics.',
            last_message: {
              text: 'Verification of stock inventory completed. Updating task proof.',
              timestamp: new Date().toISOString(),
              senderId: '1',
              type: 'text',
            },
            unread_counts: { '5': 0 },
          },
          {
            id: 'chat_dept_finance',
            name: 'Accounts & Finance',
            title: 'Accounts & Finance',
            type: 'channel',
            avatar_bg: 'bg-amber-600',
            avatar_url: 'bg-amber-600',
            participant_ids: ['4', '5'],
            admin_ids: ['4'],
            department: 'accounts_and_finance',
            department_id: 'accounts_and_finance',
            created_by: '4',
            is_readonly: false,
            description: 'Disbursements, donations accounting, and vendor invoices.',
            last_message: {
              text: 'Monthly reconciliation statement prepared. Task card attached.',
              timestamp: new Date().toISOString(),
              senderId: '4',
              type: 'text',
            },
            unread_counts: { '5': 0 },
          },
          {
            id: 'chat_direct_admin_manager',
            name: 'Raza Ali (Program Manager)',
            title: 'Raza Ali (Program Manager)',
            type: 'direct',
            avatar_bg: 'bg-purple-600',
            avatar_url: 'bg-purple-600',
            participant_ids: ['5', '6'],
            admin_ids: ['5', '6'],
            department: 'program',
            department_id: 'program',
            created_by: '5',
            is_readonly: false,
            last_message: {
              text: 'Assalam-o-Alaikum Sir, reviewed the latest task allocations in DMS.',
              timestamp: new Date().toISOString(),
              senderId: '6',
              type: 'text',
            },
            unread_counts: { '5': 0 },
          },
        ];

        for (const ch of initialChannels) {
          const entity = this.conversationRepo.create(ch);
          await this.conversationRepo.save(entity);
        }
        this.logger.log('Initial departmental communication channels seeded successfully.');
      }
    } catch (err) {
      this.logger.error('Failed to initialize chat channels:', err);
    }
  }

  // --- Conversations ---

  async getConversations(userId?: string, forceRefresh: boolean = false): Promise<any[]> {
    const cacheKey = userId ? String(userId) : '__all__';
    if (!forceRefresh) {
      const cached = this.conversationsCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.data;
      }
    }

    const qb = this.conversationRepo
      .createQueryBuilder('c')
      .select([
        'c.id',
        'c.name',
        'c.title',
        'c.type',
        'c.avatar_bg',
        'c.avatar_url',
        'c.participant_ids',
        'c.admin_ids',
        'c.department',
        'c.department_id',
        'c.created_by',
        'c.is_readonly',
        'c.linked_task_id',
        'c.is_pinned',
        'c.description',
        'c.last_message',
        'c.unread_counts',
        'c.updated_at',
        'c.created_at',
      ])
      .orderBy('c.updated_at', 'DESC');

    const list = await qb.getMany();

    let result: any[];
    if (!userId) {
      result = list
        .filter((c) => {
          // UPDATED: Persist newly created groups even before any message is sent
          const isChannelGroupOrAnnouncement =
            c.type === 'channel' || c.type === 'announcement' || c.type === 'group';
          const hasMessages = Boolean(c.last_message && (c.last_message.text || c.last_message.type));
          return isChannelGroupOrAnnouncement || hasMessages || Boolean(c.linked_task_id);
        })
        .map((c) => this.mapConversation(c));
    } else {
      const uid = String(userId);
      const authorized = list.filter((c) => {
        // Conversation has had at least one message exchanged
        const hasMessages = Boolean(c.last_message && (c.last_message.text || c.last_message.type));

        // 1. Direct 1:1 chats: user MUST be an explicit participant AND must have at least one message
        if (c.type === 'direct') {
          return (
            Array.isArray(c.participant_ids) &&
            c.participant_ids.map(String).includes(uid) &&
            hasMessages
          );
        }
        // 2. Group / Task chats: user must be in participant_ids or admin_ids
        // UPDATED: Newly created groups remain visible even if no message has been sent yet
        if (c.type === 'group') {
          const inParticipants = Array.isArray(c.participant_ids) && c.participant_ids.map(String).includes(uid);
          const inAdmins = Array.isArray(c.admin_ids) && c.admin_ids.map(String).includes(uid);
          return inParticipants || inAdmins;
        }
        // 3. Departmental channels / announcements:
        if (c.type === 'channel' || c.type === 'announcement') {
          if (!c.participant_ids || c.participant_ids.length === 0) return true;
          return c.participant_ids.map(String).includes(uid);
        }
        return Array.isArray(c.participant_ids) && c.participant_ids.map(String).includes(uid) && hasMessages;
      });
      result = authorized.map((c) => this.mapConversation(c));
    }

    this.conversationsCache.set(cacheKey, {
      data: result,
      expiresAt: Date.now() + this.CACHE_TTL_MS,
    });

    return result;
  }

  async saveConversation(dto: CreateConversationDto, user?: any): Promise<any> {
    const id = dto.id || 'chat_' + Date.now();
    let existing = await this.conversationRepo.findOne({ where: { id } });

    const name = dto.name || (dto as any).title || 'New Conversation';
    const title = name;
    const avatarBg = dto.avatarBg || (dto as any).avatarUrl || 'bg-indigo-600';
    const dept = dto.department || (dto as any).departmentId || null;
    const isReadonly = Boolean((dto as any).isReadOnly || (dto as any).is_readonly);
    const createdBy = user ? String(user.id) : (dto.adminIds?.[0] || '5');

    if (!existing) {
      existing = this.conversationRepo.create({
        id,
        name,
        title,
        type: dto.type || 'group',
        avatar_bg: avatarBg,
        avatar_url: avatarBg,
        participant_ids: dto.participantIds || (user ? [String(user.id)] : []),
        admin_ids: dto.adminIds || (user ? [String(user.id)] : []),
        department: dept,
        department_id: dept,
        created_by: createdBy,
        is_readonly: isReadonly,
        linked_task_id: dto.linkedTaskId || null,
        is_pinned: dto.isPinned ?? false,
        description: dto.description || null,
        last_message: dto.lastMessage || null,
        unread_counts: dto.unreadCounts || {},
      });
    } else {
      if (dto.name || (dto as any).title) {
        existing.name = name;
        existing.title = title;
      }
      if (dto.type) existing.type = dto.type;
      if (dto.avatarBg || (dto as any).avatarUrl) {
        existing.avatar_bg = avatarBg;
        existing.avatar_url = avatarBg;
      }
      if (dto.participantIds) existing.participant_ids = dto.participantIds;
      if (dto.adminIds) existing.admin_ids = dto.adminIds;
      if (dto.department !== undefined || (dto as any).departmentId !== undefined) {
        existing.department = dept;
        existing.department_id = dept;
      }
      if (dto.linkedTaskId !== undefined) existing.linked_task_id = dto.linkedTaskId;
      if (dto.isPinned !== undefined) existing.is_pinned = dto.isPinned;
      if (dto.description !== undefined) existing.description = dto.description;
      if (dto.lastMessage) existing.last_message = dto.lastMessage;
      if (dto.unreadCounts && Object.keys(dto.unreadCounts).length > 0) {
        existing.unread_counts = dto.unreadCounts;
      }
      if ((dto as any).isReadOnly !== undefined || (dto as any).is_readonly !== undefined) {
        existing.is_readonly = isReadonly;
      }
    }

    const saved = await this.conversationRepo.save(existing);
    const mapped = this.mapConversation(saved);
    this.invalidateCache();

    // UPDATED: Broadcast newly created or updated groups, channels, announcements, or conversations with messages
    const shouldBroadcast =
      Boolean(saved.last_message && (saved.last_message.text || saved.last_message.type)) ||
      saved.type === 'group' ||
      saved.type === 'channel' ||
      saved.type === 'announcement';

    if (shouldBroadcast) {
      this.chatGateway.broadcastConversationUpdate(mapped);
    }
    return mapped;
  }

  // ADDED: Group member management (add members with admin/creator permission check & real-time broadcast)
  async addGroupMembers(
    conversationId: string,
    userIdsToAdd: string[],
    actingUserId: string,
  ): Promise<any> {
    if (!actingUserId || actingUserId === '-1') {
      throw new ForbiddenException('Authentication is required');
    }
    const conv = await this.conversationRepo.findOne({ where: { id: conversationId } });
    if (!conv) {
      throw new NotFoundException('Group conversation not found');
    }
    if (conv.type !== 'group') {
      throw new BadRequestException('Members can only be added to group conversations');
    }

    const actorId = String(actingUserId);
    const adminIds = (conv.admin_ids || []).map(String);
    const isAllowed = adminIds.includes(actorId) || String(conv.created_by || '') === actorId;
    if (!isAllowed) {
      throw new ForbiddenException('Only group admins can add members');
    }

    const cleanNewIds = (userIdsToAdd || [])
      .map((id) => String(id).trim())
      .filter(Boolean);
    if (cleanNewIds.length === 0) {
      throw new BadRequestException('At least one user ID is required');
    }

    const existingParticipants = (conv.participant_ids || []).map(String);
    const addedUserIds = cleanNewIds.filter((uid) => !existingParticipants.includes(uid));
    if (addedUserIds.length === 0) {
      return this.mapConversation(conv);
    }

    conv.participant_ids = [...new Set([...existingParticipants, ...addedUserIds])];
    const saved = await this.conversationRepo.save(conv);
    const mapped = this.mapConversation(saved);
    this.invalidateCache();

    const allPids = (saved.participant_ids || []).map(String);
    this.chatGateway.broadcastGroupMembersUpdated(mapped, addedUserIds, [], allPids);
    this.chatGateway.broadcastConversationUpdate(mapped);

    return mapped;
  }

  // ADDED: Group member management (remove member or leave group with permission check & real-time broadcast)
  async removeGroupMember(
    conversationId: string,
    targetUserId: string,
    actingUserId: string,
  ): Promise<any> {
    if (!actingUserId || actingUserId === '-1') {
      throw new ForbiddenException('Authentication is required');
    }
    const conv = await this.conversationRepo.findOne({ where: { id: conversationId } });
    if (!conv) {
      throw new NotFoundException('Group conversation not found');
    }
    if (conv.type !== 'group') {
      throw new BadRequestException('Members can only be removed from group conversations');
    }

    const actorId = String(actingUserId);
    const targetId = String(targetUserId).trim();
    const adminIds = (conv.admin_ids || []).map(String);
    const existingParticipants = (conv.participant_ids || []).map(String);

    if (!existingParticipants.includes(targetId)) {
      throw new NotFoundException('User is not a member of this group');
    }

    const isAdmin = adminIds.includes(actorId) || String(conv.created_by || '') === actorId;
    const isSelfLeave = actorId === targetId;
    if (!isAdmin && !isSelfLeave) {
      throw new ForbiddenException('Only group admins can remove other members');
    }

    const nextParticipants = existingParticipants.filter((uid) => uid !== targetId);
    let nextAdmins = adminIds.filter((uid) => uid !== targetId);

    // Ensure at least one admin remains if other members are still in the group
    if (nextParticipants.length > 0 && nextAdmins.length === 0) {
      nextAdmins = [nextParticipants[0]];
    }

    conv.participant_ids = nextParticipants;
    conv.admin_ids = nextAdmins;
    const saved = await this.conversationRepo.save(conv);
    const mapped = this.mapConversation(saved);
    this.invalidateCache();

    // Include removed user in broadcast targets so their client immediately removes the group
    const notifyPids = [...new Set([...nextParticipants, targetId])];
    this.chatGateway.broadcastGroupMembersUpdated(mapped, [], [targetId], notifyPids);
    this.chatGateway.broadcastConversationUpdate(mapped);

    return mapped;
  }

  async deleteConversation(id: string, userId?: string): Promise<{ success: boolean; id: string }> {
    const conv = await this.conversationRepo.findOne({ where: { id } });
    if (!conv) {
      // If already deleted in database, still ensure cache and sockets are invalidated
      this.invalidateCache();
      this.chatGateway.broadcastConversationDeleted(id);
      return { success: true, id };
    }

    const pids = (conv.participant_ids || []).map(String);

    // Delete associated messages and the conversation entity
    await this.messageRepo.delete({ chat_id: id });
    await this.conversationRepo.delete({ id });

    // Invalidate in-memory cache so subsequent fetches hit fresh database state
    this.invalidateCache();

    // Broadcast deletion over Socket.IO to all participants and connected tabs
    this.chatGateway.broadcastConversationDeleted(id, pids);

    this.logger.log(`Conversation ${id} deleted by user ${userId || 'system'}`);
    return { success: true, id };
  }

  // --- Messages ---

  async getAllMessages(userId?: string, limit: number = 2000): Promise<any[]> {
    if (userId) {
      // Find all conversations where userId is an authorized participant
      const allConvs = await this.conversationRepo.find();
      const authorizedChatIds = allConvs
        .filter(
          (c) =>
            !c.participant_ids ||
            c.participant_ids.length === 0 ||
            (c.participant_ids || []).map(String).includes(String(userId)) ||
            c.type === 'channel'
        )
        .map((c) => c.id);

      if (authorizedChatIds.length === 0) {
        return [];
      }

      const messages = await this.messageRepo
        .createQueryBuilder('m')
        .where('m.chat_id IN (:...authorizedChatIds) OR m.conversation_id IN (:...authorizedChatIds)', {
          authorizedChatIds,
        })
        .orderBy('m.created_at', 'ASC')
        .take(limit)
        .getMany();

      // Automatically mark messages delivered to this user and notify senders
      const nowIso = new Date().toISOString();
      const updatedMessagesToSave: ChatMessageEntity[] = [];
      for (const msg of messages) {
        if (String(msg.sender_id) === String(userId)) continue;
        const deliveredTo = msg.delivered_to || {};
        if (!deliveredTo[userId]) {
          deliveredTo[userId] = nowIso;
          msg.delivered_to = deliveredTo;
          if (msg.status === 'sent') {
            msg.status = 'delivered';
            msg.delivery_status = 'delivered';
          }
          updatedMessagesToSave.push(msg);
        }
      }
      if (updatedMessagesToSave.length > 0) {
        this.messageRepo
          .save(updatedMessagesToSave)
          .then(() => {
            const byChat = new Map<string, string[]>();
            for (const msg of updatedMessagesToSave) {
              const cid = String(msg.chat_id || msg.conversation_id || '');
              if (!cid) continue;
              if (!byChat.has(cid)) byChat.set(cid, []);
              byChat.get(cid)!.push(msg.id);
            }
            for (const [cid, ids] of byChat.entries()) {
              this.chatGateway.broadcastReceiptUpdate(cid, {
                status: 'delivered',
                userId: String(userId),
                timestamp: nowIso,
                messageIds: ids,
              });
            }
          })
          .catch((err) => {
            this.logger.warn(`Could not save auto-delivered statuses: ${err}`);
          });
      }

      return messages
        .filter((m) => !Array.isArray(m.deleted_for) || !m.deleted_for.map(String).includes(String(userId)))
        .map((m) => this.mapMessage(m));
    }

    const messages = await this.messageRepo.find({
      order: { created_at: 'ASC' },
      take: limit,
    });
    return messages.map((m) => this.mapMessage(m));
  }

  async getMessagesByChat(
    chatId: string,
    userId?: string,
    limit: number = 50,
    before?: string
  ): Promise<any[]> {
    if (userId) {
      const conv = await this.conversationRepo
        .createQueryBuilder('c')
        .select(['c.id', 'c.type', 'c.participant_ids'])
        .where('c.id = :id', { id: chatId })
        .getOne();

      if (
        conv &&
        conv.type !== 'channel' &&
        conv.participant_ids &&
        conv.participant_ids.length > 0 &&
        !(conv.participant_ids || []).map(String).includes(String(userId))
      ) {
        throw new ForbiddenException('Access denied. You are not an authorized participant of this conversation.');
      }
      this.markConversationDelivered(chatId, userId).catch(() => {});
    }

    const qb = this.messageRepo
      .createQueryBuilder('m')
      .select([
        'm.id',
        'm.chat_id',
        'm.conversation_id',
        'm.sender_id',
        'm.text',
        'm.content',
        'm.type',
        'm.status',
        'm.delivery_status',
        'm.timestamp',
        'm.created_at',
        'm.read_at',
        'm.read_by',
        'm.delivered_to',
        'm.reply_to',
        'm.forwarded_from',
        'm.parent_message_id',
        'm.attachment',
        'm.attachments',
        'm.voice_duration',
        'm.task_id',
        'm.linked_task_id',
        'm.mentions',
        'm.reactions',
        'm.is_edited',
        'm.edited_at',
        'm.is_deleted',
        'm.deleted_for',
        'm.deleted_for_everyone',
        'm.deleted_at',
        'm.deleted_by',
      ])
      .where('(m.chat_id = :chatId OR m.conversation_id = :chatId)', { chatId });

    if (before) {
      qb.andWhere('m.created_at < :before', { before: new Date(before) });
    }

    const messages = await qb
      .orderBy('m.created_at', 'DESC')
      .take(limit)
      .getMany();

    // Reverse to chronological order (oldest to newest)
    messages.reverse();
    const filtered = userId
      ? messages.filter((m) => !Array.isArray(m.deleted_for) || !m.deleted_for.map(String).includes(String(userId)))
      : messages;
    return filtered.map((m) => this.mapMessage(m));
  }

  // ADDED: Edit message with sender verification, PostgreSQL persistence & real-time broadcast
  async editMessage(
    messageId: string,
    newText: string,
    actingUserId: string,
  ): Promise<any> {
    if (!actingUserId || actingUserId === '-1') {
      throw new ForbiddenException('Authentication is required');
    }
    const trimmed = String(newText || '').trim();
    if (!trimmed) {
      throw new BadRequestException('Edited message text cannot be empty');
    }

    const message = await this.messageRepo.findOne({ where: { id: messageId } });
    if (!message) {
      throw new NotFoundException('Message not found');
    }
    if (message.deleted_for_everyone || message.is_deleted) {
      throw new BadRequestException('Deleted messages cannot be edited');
    }
    if (String(message.sender_id) !== String(actingUserId)) {
      throw new ForbiddenException('Only the message sender can edit this message');
    }

    message.text = trimmed;
    message.content = trimmed;
    message.is_edited = true;
    message.edited_at = new Date();
    const saved = await this.messageRepo.save(message);

    const conversationId = message.conversation_id || message.chat_id;
    const conversation = await this.conversationRepo.findOne({ where: { id: conversationId } });
    const participantIds = (conversation?.participant_ids || []).map(String);

    if (conversation && conversation.last_message) {
      const msgTs = message.timestamp || message.created_at?.toISOString();
      if (
        (conversation.last_message as any).id === message.id ||
        (conversation.last_message.senderId === message.sender_id &&
          conversation.last_message.timestamp === msgTs)
      ) {
        conversation.last_message = {
          ...conversation.last_message,
          text: trimmed,
        };
        await this.conversationRepo.save(conversation);
        this.invalidateCache();
      }
    }

    const mapped = this.mapMessage(saved);
    this.chatGateway.broadcastMessageEdited(conversationId, mapped, participantIds);
    return mapped;
  }

  // ADDED: Update user profile picture (avatar_url) in PostgreSQL & broadcast in real time
  async updateUserAvatar(
    userId: string,
    avatarUrl: string | null,
  ): Promise<{ userId: string; avatarUrl: string | null; updatedAt: string }> {
    if (!userId || userId === '-1') {
      throw new ForbiddenException('Authentication is required');
    }
    const cleanUrl = avatarUrl ? String(avatarUrl).trim() : null;
    if (cleanUrl && cleanUrl.length > 2 * 1024 * 1024) {
      throw new BadRequestException('Profile picture is too large (max 2MB)');
    }

    // UPDATED: Persist avatar in chat_user_profiles (works even when "users" is a view/foreign table)
    const rows = await this.messageRepo.manager.query(
      `INSERT INTO chat_user_profiles (user_id, avatar_url, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (user_id) DO UPDATE
         SET avatar_url = EXCLUDED.avatar_url,
             updated_at = NOW()
       RETURNING updated_at`,
      [String(userId), cleanUrl]
    );

    const updatedAtValue = rows?.[0]?.updated_at;
    if (!updatedAtValue) {
      throw new InternalServerErrorException('The profile picture was not persisted.');
    }
    const updatedAt = updatedAtValue instanceof Date
      ? updatedAtValue.toISOString()
      : new Date(updatedAtValue).toISOString();

    this.chatGateway.broadcastUserAvatarUpdated(String(userId), cleanUrl, updatedAt);
    return { userId: String(userId), avatarUrl: cleanUrl, updatedAt };
  }

  async deleteMessage(
    messageId: string,
    mode: 'for_me' | 'for_everyone',
    userId: string,
  ): Promise<any> {
    if (!userId || userId === '-1') {
      throw new ForbiddenException('Authentication is required');
    }
    if (mode !== 'for_me' && mode !== 'for_everyone') {
      throw new BadRequestException('Invalid delete mode. Expected "for_me" or "for_everyone".');
    }

    const message = await this.messageRepo.findOne({ where: { id: messageId } });
    if (!message) {
      throw new NotFoundException('Message not found');
    }

    const conversationId = message.conversation_id || message.chat_id;
    const conversation = await this.conversationRepo.findOne({ where: { id: conversationId } });
    const participantIds = (conversation?.participant_ids || []).map(String);

    if (
      conversation &&
      conversation.type !== 'channel' &&
      participantIds.length > 0 &&
      !participantIds.includes(String(userId))
    ) {
      throw new ForbiddenException('You are not a participant of this conversation');
    }

    const now = new Date();
    const actingUid = String(userId);

    if (mode === 'for_me') {
      const existingDeletedFor = Array.isArray(message.deleted_for)
        ? message.deleted_for.map(String)
        : [];
      if (!existingDeletedFor.includes(actingUid)) {
        message.deleted_for = [...existingDeletedFor, actingUid];
        await this.messageRepo.save(message);
      }

      this.chatGateway.broadcastMessageDeleted(
        conversationId,
        {
          messageId: message.id,
          chatId: conversationId,
          mode: 'for_me',
          userId: actingUid,
        },
        participantIds,
      );

      return {
        success: true,
        mode: 'for_me',
        message: this.mapMessage(message),
      };
    }

    // mode === 'for_everyone'
    if (String(message.sender_id) !== actingUid) {
      throw new ForbiddenException('Only the message sender can delete this message for everyone.');
    }

    const DELETE_FOR_EVERYONE_WINDOW_MS = 48 * 60 * 60 * 1000; // 48 hours (WhatsApp-style limit)
    const sentAtMs = message.created_at
      ? new Date(message.created_at).getTime()
      : new Date(message.timestamp || Date.now()).getTime();
    if (Number.isFinite(sentAtMs) && Date.now() - sentAtMs > DELETE_FOR_EVERYONE_WINDOW_MS) {
      throw new ForbiddenException('You can only delete messages for everyone within 48 hours of sending.');
    }

    // Soft-delete / archive: preserve original text, attachments, relationships & audit trail in PostgreSQL
    if (!message.deleted_for_everyone) {
      message.deleted_for_everyone = true;
      message.is_deleted = true;
      message.deleted_at = now;
      message.deleted_by = actingUid;
      await this.messageRepo.save(message);
    }

    // Update conversation preview if this was the latest message
    if (conversation) {
      const lastMsg = conversation.last_message;
      const msgTs = message.timestamp || message.created_at?.toISOString();
      if (
        lastMsg &&
        ((lastMsg as any).id === message.id ||
          (lastMsg.senderId === message.sender_id && lastMsg.timestamp === msgTs))
      ) {
        conversation.last_message = {
          ...lastMsg,
          text: 'This message was deleted',
          type: 'text',
        };
        await this.conversationRepo.save(conversation);
        this.invalidateCache();
      }
    }

    this.chatGateway.broadcastMessageDeleted(
      conversationId,
      {
        messageId: message.id,
        chatId: conversationId,
        mode: 'for_everyone',
        userId: actingUid,
        deletedForEveryone: true,
        deletedAt: message.deleted_at?.toISOString() || now.toISOString(),
        deletedBy: actingUid,
      },
      participantIds,
    );

    return {
      success: true,
      mode: 'for_everyone',
      message: this.mapMessage(message),
    };
  }

  async linkMessageToTask(
    messageId: string,
    taskId: string,
    userId: string,
  ): Promise<any> {
    if (!taskId.trim()) {
      throw new BadRequestException('Task ID is required');
    }
    if (!userId || userId === '-1') {
      throw new ForbiddenException('Authentication is required');
    }

    const message = await this.messageRepo.findOne({ where: { id: messageId } });
    if (!message) {
      throw new NotFoundException('Message not found');
    }

    const conversation = await this.conversationRepo.findOne({ where: { id: message.chat_id } });
    const participantIds = conversation?.participant_ids?.map(String) || [];
    if (!conversation || (participantIds.length > 0 && !participantIds.includes(String(userId)))) {
      throw new ForbiddenException('You are not a participant in this conversation');
    }

    message.linked_task_id = taskId;
    return this.mapMessage(await this.messageRepo.save(message));
  }

  async saveMessage(dto: CreateChatMessageDto, user?: any): Promise<any> {
    const nowIso = dto.timestamp || new Date().toISOString();
    const id = dto.id || 'msg_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
    const senderId = dto.senderId || (user?.id ? String(user.id) : '5');
    const text = dto.text || (dto as any).content || '';
    const status = dto.status || (dto as any).deliveryStatus || 'sent';
    const parentMsgId = dto.replyTo?.id || (dto as any).parentMessageId || null;
    const attachment = dto.attachment || ((dto as any).attachments?.[0] || null);
    const attachments = (dto as any).attachments || (dto.attachment ? [dto.attachment] : null);
    const isLegacyCiphertext = text.startsWith('e2ee:v1:');

    const entity = this.messageRepo.create({
      id,
      chat_id: dto.chatId,
      conversation_id: dto.chatId,
      sender_id: senderId,
      text,
      content: text,
      type: dto.type || 'text',
      status,
      delivery_status: status,
      timestamp: nowIso,
      reply_to: dto.replyTo || null,
      forwarded_from: dto.forwardedFrom || null,
      parent_message_id: parentMsgId,
      attachment,
      attachments,
      voice_duration: dto.voiceDuration ?? null,
      task_id: dto.taskId || null,
      linked_task_id: dto.linkedTaskId || null,
      mentions: dto.mentions || null,
      reactions: dto.reactions || [],
      is_edited: false,
      is_deleted: false,
      delivered_to: {},
      read_by: {},
    });

    const saved = await this.messageRepo.save(entity);

    // Update conversation last_message & increment unread_counts for recipients
    const displaySnippet = isLegacyCiphertext
      ? ''
      : (text || (dto.voiceDuration ? 'Voice message' : 'Shared an attachment'));

    /**
     * Update conversation metadata and recipient unread counts in PostgreSQL.
     * Rule 1: Only increment unread count for other participants (never for the sender).
     * Rule 2: Pass updated unread counts to the gateway for targeted real-time delivery.
     */
    let unreadCountsPayload: Record<string, number> = {};
    let participantIdsPayload: string[] = [];

    try {
      const conv = await this.conversationRepo.findOne({ where: { id: dto.chatId } });
      if (conv) {
        conv.last_message = {
          text: displaySnippet,
          timestamp: nowIso,
          senderId,
          type: dto.type || 'text',
          status,
        };
        const currentUnread = conv.unread_counts || {};
        const participants = (conv.participant_ids || []).map(String);
        for (const p of participants) {
          if (String(p) !== String(senderId)) {
            const current = Number(currentUnread[p] ?? currentUnread[Number(p)] ?? 0);
            currentUnread[p] = current + 1;
          }
        }
        conv.unread_counts = currentUnread;
        unreadCountsPayload = currentUnread;
        participantIdsPayload = participants;
        await this.conversationRepo.save(conv);

        // Broadcast conversation update so both sender and recipient Chat Lists show latest message & timestamp
        const mappedConv = this.mapConversation(conv);
        this.chatGateway.broadcastConversationUpdate(mappedConv);
      } else {
        const isTaskChat = dto.chatId.startsWith('task_chat_');
        const participants = Array.isArray((dto as any).participantIds) && (dto as any).participantIds.length > 0
          ? [...new Set([String(senderId), ...(dto as any).participantIds.map(String)])]
          : [String(senderId)];
        participantIdsPayload = participants;
        const initialUnread: Record<string, number> = {};
        for (const p of participants) {
          if (String(p) !== String(senderId)) {
            initialUnread[p] = 1;
          }
        }
        unreadCountsPayload = initialUnread;
        const newConv = this.conversationRepo.create({
          id: dto.chatId,
          name: (dto as any).conversationName || (isTaskChat ? `Task Discussion (${dto.taskId || 'Linked'})` : 'Discussion'),
          title: (dto as any).conversationName || (isTaskChat ? `Task Discussion (${dto.taskId || 'Linked'})` : 'Discussion'),
          type: (dto as any).conversationType || (isTaskChat ? 'group' : 'direct'),
          avatar_bg: 'bg-indigo-600',
          avatar_url: 'bg-indigo-600',
          participant_ids: participants,
          admin_ids: [senderId],
          department: null,
          department_id: null,
          created_by: senderId,
          is_readonly: false,
          linked_task_id: dto.taskId || dto.linkedTaskId || null,
          last_message: {
            text: displaySnippet,
            timestamp: nowIso,
            senderId,
            type: dto.type || 'text',
            status,
          },
          unread_counts: initialUnread,
        });
        const savedNewConv = await this.conversationRepo.save(newConv);
        const mappedConv = this.mapConversation(savedNewConv);
        this.chatGateway.broadcastConversationUpdate(mappedConv);
      }
    } catch (cErr) {
      this.logger.warn(`Could not update last_message for chat ${dto.chatId}: ${cErr}`);
    }

    const mapped = this.mapMessage(saved);
    // Broadcast message and per-user unread counts to all participant personal rooms via Socket.IO
    this.chatGateway.broadcastNewMessage(dto.chatId, mapped, unreadCountsPayload, participantIdsPayload);

    // Foreground → delivered ticks; background → VAPID push (+ ticks after push OK)
    this.afterMessageFanout({
      message: mapped,
      senderId,
      participantIds: participantIdsPayload,
    }).catch((err) => {
      this.logger.warn(`afterMessageFanout failed: ${err?.message || err}`);
    });

    this.invalidateCache();
    return mapped;
  }

  /**
   * Mark a single message delivered for one recipient and emit receipt_update with messageId.
   */
  async markMessageDelivered(messageId: string, userId: string): Promise<boolean> {
    if (!messageId || !userId) return false;
    const msg = await this.messageRepo.findOne({ where: { id: messageId } });
    if (!msg) return false;
    if (String(msg.sender_id) === String(userId)) return false;

    const nowIso = new Date().toISOString();
    const deliveredTo = { ...(msg.delivered_to || {}) };
    if (deliveredTo[userId]) {
      return false;
    }
    deliveredTo[userId] = nowIso;
    msg.delivered_to = deliveredTo;

    const conv = await this.conversationRepo
      .createQueryBuilder('c')
      .select(['c.id', 'c.participant_ids', 'c.last_message'])
      .where('c.id = :id', { id: msg.chat_id })
      .getOne();
    const participants = conv?.participant_ids || [];
    const otherParticipants = participants.filter((p) => String(p) !== String(msg.sender_id));
    const allDelivered =
      otherParticipants.length === 0 ||
      otherParticipants.every((p) => Boolean(deliveredTo[String(p)]));

    if (allDelivered && msg.status !== 'read') {
      msg.status = 'delivered';
      msg.delivery_status = 'delivered';
    }

    await this.messageRepo.save(msg);

    if (conv?.last_message && String(conv.last_message.senderId) !== String(userId)) {
      if (conv.last_message.status !== 'read') {
        conv.last_message = { ...conv.last_message, status: 'delivered' };
        await this.conversationRepo.save(conv);
      }
    }

    this.chatGateway.broadcastReceiptUpdate(msg.chat_id, {
      messageId: msg.id,
      messageIds: [msg.id],
      status: 'delivered',
      userId: String(userId),
      timestamp: nowIso,
    });
    return true;
  }

  private async resolveSenderDisplayName(senderId: string): Promise<string> {
    try {
      const rows = await this.messageRepo.manager.query(
        `SELECT name, email FROM users WHERE id::text = $1 LIMIT 1`,
        [String(senderId)],
      );
      const row = rows?.[0];
      if (row?.name && String(row.name).trim()) return String(row.name).trim();
      if (row?.email) return String(row.email).split('@')[0];
    } catch {
      // fall through
    }
    return 'Someone';
  }

  private buildPushPreview(message: any, senderName: string): { title: string; body: string } {
    const type = String(message?.type || 'text').toLowerCase();
    const isVoice =
      type === 'voice' ||
      type === 'audio' ||
      Boolean(message?.voiceDuration) ||
      Boolean(message?.voice_duration);
    const rawText = typeof message?.text === 'string' ? message.text.trim() : '';

    if (isVoice) {
      return {
        title: senderName,
        body: `You have a new message from ${senderName}`,
      };
    }

    if (rawText && !rawText.startsWith('e2ee:v1:')) {
      const preview = rawText.length > 120 ? `${rawText.slice(0, 120)}…` : rawText;
      return { title: senderName, body: preview };
    }

    if (type === 'image') {
      return { title: senderName, body: `${senderName} sent a photo` };
    }
    if (type === 'document') {
      return { title: senderName, body: `${senderName} sent a document` };
    }

    return {
      title: senderName,
      body: `You have a new message from ${senderName}`,
    };
  }

  private async afterMessageFanout(params: {
    message: any;
    senderId: string;
    participantIds: string[];
  }) {
    const senderId = String(params.senderId);
    const recipients = (params.participantIds || [])
      .map(String)
      .filter((id) => id && id !== senderId);
    if (!recipients.length) return;

    // Foreground app → socket delivery + double ticks.
    // Background / frozen JS → VAPID push; mark delivered only after push succeeds
    // (WhatsApp-style: device got the message even if the UI was not open).
    const foreground = new Set(
      (this.chatGateway.getForegroundUserIds?.() || []).map(String),
    );
    const foregroundRecipients = recipients.filter((id) => foreground.has(id));
    const pushRecipients = recipients.filter((id) => !foreground.has(id));

    await Promise.all(
      foregroundRecipients.map((rid) =>
        this.markMessageDelivered(params.message.id, rid),
      ),
    );

    if (pushRecipients.length) {
      const senderName = await this.resolveSenderDisplayName(senderId);
      const { title, body } = this.buildPushPreview(params.message, senderName);

      // Home-screen badge = total unread across chats for each recipient
      const badgeByUserId: Record<string, number> = {};
      await Promise.all(
        pushRecipients.map(async (rid) => {
          try {
            const rows = await this.conversationRepo.manager.query(
              `
              SELECT COALESCE(SUM(
                COALESCE((unread_counts->>$1)::int, 0)
              ), 0)::int AS total
              FROM chat_conversations
              WHERE participant_ids @> to_jsonb(ARRAY[$1]::text[])
              `,
              [String(rid)],
            );
            badgeByUserId[rid] = Number(rows?.[0]?.total || 0) || 1;
          } catch {
            badgeByUserId[rid] = 1;
          }
        }),
      );

      const pushedUserIds = await this.chatPushService.notifyUsers(
        pushRecipients,
        params.message.chatId,
        {
          title,
          body,
          messageId: params.message.id,
          tag: `chat-${params.message.chatId}-msg-${params.message.id}`,
          badgeByUserId,
        },
      );
      await Promise.all(
        (pushedUserIds || []).map((rid) =>
          this.markMessageDelivered(params.message.id, rid),
        ),
      );
    }
  }

  getPresence() {
    return {
      onlineUsers: this.chatGateway.getOnlineUserIds(),
      lastSeen: this.chatGateway.getLastSeenMap(),
    };
  }

  async reactToMessage(messageId: string, emoji: string, userId: string): Promise<any> {
    const actorId = String(userId || '').trim();
    const reactionEmoji = String(emoji || '').trim();
    if (!actorId || actorId === '-1') {
      throw new ForbiddenException('Authentication is required');
    }
    if (!reactionEmoji) {
      throw new BadRequestException('A reaction emoji is required');
    }

    const saved = await this.messageRepo.manager.transaction(async (manager) => {
      const messageRepository = manager.getRepository(ChatMessageEntity);
      const msg = await messageRepository.findOne({
        where: { id: messageId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!msg) {
        throw new Error(`Message not found: ${messageId}`);
      }

      const reactionsByEmoji = new Map<string, Set<string>>();
      for (const reaction of Array.isArray(msg.reactions) ? msg.reactions : []) {
        if (!reaction?.emoji || !Array.isArray(reaction.userIds)) continue;
        const existingUserIds = reactionsByEmoji.get(reaction.emoji) || new Set<string>();
        reaction.userIds.forEach((id) => {
          const normalizedId = String(id);
          if (normalizedId !== actorId) existingUserIds.add(normalizedId);
        });
        reactionsByEmoji.set(reaction.emoji, existingUserIds);
      }

      const isRemovingReaction = (msg.reactions || []).some(
        (reaction) =>
          reaction?.emoji === reactionEmoji &&
          Array.isArray(reaction.userIds) &&
          reaction.userIds.some((id) => String(id) === actorId),
      );

      if (!isRemovingReaction) {
        const selectedUserIds = reactionsByEmoji.get(reactionEmoji) || new Set<string>();
        selectedUserIds.add(actorId);
        reactionsByEmoji.set(reactionEmoji, selectedUserIds);
      }

      msg.reactions = Array.from(reactionsByEmoji.entries())
        .filter(([, userIds]) => userIds.size > 0)
        .map(([reactionEmojiValue, userIds]) => ({
          emoji: reactionEmojiValue,
          userIds: Array.from(userIds),
        }));
      return messageRepository.save(msg);
    });
    const mapped = this.mapMessage(saved);
    const conversation = await this.conversationRepo.findOne({
      where: { id: mapped.chatId },
    });
    const participantIds = (conversation?.participant_ids || []).map(String);
    this.chatGateway.broadcastMessageReactionUpdated(mapped.chatId, mapped, participantIds);
    return mapped;
  }

  async markMessageRead(messageId: string, userId?: string): Promise<any> {
    const msg = await this.messageRepo.findOne({ where: { id: messageId } });
    if (!msg) return null;

    const nowIso = new Date().toISOString();
    const readBy = msg.read_by || {};
    const deliveredTo = msg.delivered_to || {};

    if (userId) {
      readBy[userId] = nowIso;
      deliveredTo[userId] = deliveredTo[userId] || nowIso;
      msg.read_by = readBy;
      msg.delivered_to = deliveredTo;
    }

    msg.status = 'read';
    msg.delivery_status = 'read';
    msg.read_at = new Date();
    const saved = await this.messageRepo.save(msg);
    const mapped = this.mapMessage(saved);
    this.chatGateway.broadcastReceiptUpdate(mapped.chatId, {
      messageId: mapped.id,
      status: 'read',
      userId: userId || String(msg.sender_id),
      timestamp: nowIso,
    });
    return mapped;
  }

  async markConversationDelivered(conversationId: string, userId: string): Promise<any> {
    if (!conversationId || !userId) return { success: false };

    const conv = await this.conversationRepo
      .createQueryBuilder('c')
      .select(['c.id', 'c.participant_ids', 'c.last_message'])
      .where('c.id = :id', { id: conversationId })
      .getOne();

    const participants = conv?.participant_ids || [];

    const messages = await this.messageRepo
      .createQueryBuilder('m')
      .where('(m.chat_id = :cid OR m.conversation_id = :cid)', { cid: conversationId })
      .andWhere('m.sender_id != :uid', { uid: String(userId) })
      .getMany();

    const nowIso = new Date().toISOString();
    const toUpdate: ChatMessageEntity[] = [];

    for (const msg of messages) {
      const deliveredTo = msg.delivered_to || {};
      if (!deliveredTo[userId]) {
        deliveredTo[userId] = nowIso;
        msg.delivered_to = deliveredTo;

        const otherParticipants = participants.filter((p) => String(p) !== String(msg.sender_id));
        const allDelivered = otherParticipants.length === 0 || otherParticipants.every((p) => Boolean(deliveredTo[p]));

        if (allDelivered && msg.status !== 'read') {
          msg.status = 'delivered';
          msg.delivery_status = 'delivered';
        }
        toUpdate.push(msg);
      }
    }

    if (toUpdate.length > 0) {
      await this.messageRepo.save(toUpdate, { chunk: 100 });
    }

    if (conv && conv.last_message && String(conv.last_message.senderId) !== String(userId)) {
      if (conv.last_message.status !== 'read') {
        conv.last_message.status = 'delivered';
        await this.conversationRepo.save(conv);
      }
    }

    this.chatGateway.broadcastReceiptUpdate(conversationId, {
      status: 'delivered',
      userId,
      timestamp: nowIso,
      messageIds: toUpdate.map((m) => m.id),
    });

    return { success: true, conversationId, deliveredCount: toUpdate.length };
  }

  async markConversationRead(conversationId: string, userId: string): Promise<any> {
    if (!conversationId || !userId) return { success: false };

    const conv = await this.conversationRepo.findOne({ where: { id: conversationId } });
    const participants = conv?.participant_ids || [];

    /**
     * Reset unread message count for the viewing user in PostgreSQL.
     * Persisted so that page reloads or new logins reflect zero unread.
     */
    if (conv) {
      const unreadCounts = conv.unread_counts || {};
      unreadCounts[userId] = 0;
      unreadCounts[String(userId)] = 0;
      conv.unread_counts = unreadCounts;
      await this.conversationRepo.save(conv);
    }

    const messages = await this.messageRepo
      .createQueryBuilder('m')
      .where('(m.chat_id = :cid OR m.conversation_id = :cid)', { cid: conversationId })
      .andWhere('m.sender_id != :uid', { uid: String(userId) })
      .getMany();

    const nowIso = new Date().toISOString();
    const nowDate = new Date();
    const toUpdate: ChatMessageEntity[] = [];
    // UPDATED: Track whether ALL group participants have read so group messages only turn blue when all read
    let allMessagesReadByEveryone = true;

    for (const msg of messages) {
      const readBy = msg.read_by || {};
      const deliveredTo = msg.delivered_to || {};

      let changed = false;
      if (!deliveredTo[userId]) {
        deliveredTo[userId] = nowIso;
        msg.delivered_to = deliveredTo;
        changed = true;
      }

      if (!readBy[userId]) {
        readBy[userId] = nowIso;
        msg.read_by = readBy;
        changed = true;
      }

      const otherParticipants = participants.filter((p) => String(p) !== String(msg.sender_id));
      const allRead = otherParticipants.length === 0 || otherParticipants.every((p) => Boolean(readBy[p]));
      if (!allRead) {
        allMessagesReadByEveryone = false;
      }

      if (allRead) {
        if (msg.status !== 'read') {
          msg.status = 'read';
          msg.delivery_status = 'read';
          msg.read_at = nowDate;
          changed = true;
        }
      } else if (msg.status !== 'read') {
        if (msg.status !== 'delivered') {
          msg.status = 'delivered';
          msg.delivery_status = 'delivered';
          changed = true;
        }
      }

      if (changed) {
        toUpdate.push(msg);
      }
    }

    if (toUpdate.length > 0) {
      await this.messageRepo.save(toUpdate, { chunk: 100 });
    }

    if (conv) {
      if (conv.last_message && String(conv.last_message.senderId) !== String(userId)) {
        const nextLastStatus =
          conv.type === 'group' && !allMessagesReadByEveryone
            ? (conv.last_message.status === 'read' ? 'read' : 'delivered')
            : 'read';
        conv.last_message = {
          ...conv.last_message,
          status: nextLastStatus,
          readBy: {
            ...(conv.last_message.readBy || {}),
            [userId]: nowIso,
          },
        };
      }
      await this.conversationRepo.save(conv);
    }

    this.invalidateCache(userId);

    this.chatGateway.broadcastUnreadCount(
      String(userId),
      conversationId,
      0,
      conv?.unread_counts || {}
    );

    this.chatGateway.broadcastReceiptUpdate(conversationId, {
      conversationId,
      chatId: conversationId,
      status: 'read',
      overallStatus: allMessagesReadByEveryone ? 'read' : 'delivered',
      allRead: allMessagesReadByEveryone,
      userId,
      timestamp: nowIso,
      messageIds: toUpdate.map((m) => m.id),
    });

    if (conv) {
      this.chatGateway.broadcastConversationUpdate(this.mapConversation(conv));
    }

    return { success: true, conversationId, readCount: toUpdate.length };
  }

  // --- Notifications in task_db ---

  async getNotifications(userId: number): Promise<any[]> {
    try {
      const rows = await this.messageRepo.manager.query(`
        SELECT 
          un.id,
          un.user_id,
          un.is_read,
          un.created_at,
          n.title,
          n.message,
          n.type,
          n.metadata
        FROM user_notifications un
        JOIN notifications n ON n.id = un.notification_id
        WHERE un.user_id = $1 AND un.is_archived = false
        ORDER BY un.created_at DESC
        LIMIT 100;
      `, [userId]);

      return rows.map((r: any) => ({
        id: String(r.id),
        recipientId: String(r.user_id),
        senderId: r.metadata?.senderId || 'system',
        type: r.metadata?.chatNotifType || (r.type === 'task' ? 'status_change' : 'mention'),
        title: r.title,
        body: r.message,
        timestamp: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
        read: Boolean(r.is_read),
        chatId: r.metadata?.chatId || undefined,
        messageId: r.metadata?.messageId || undefined,
        taskId: r.metadata?.task_id ? String(r.metadata.task_id) : (r.metadata?.taskId ? String(r.metadata.taskId) : undefined),
      }));
    } catch (err: any) {
      this.logger.warn(`Failed to fetch notifications for user ${userId}: ${err?.message}`);
      return [];
    }
  }

  async createNotification(dto: any, user?: any): Promise<any> {
    const targetUserId = parseInt(dto.recipientId || dto.userId || '5', 10);
    const senderId = dto.senderId ? parseInt(dto.senderId, 10) : (user?.id ? user.id : 5);
    const title = dto.title || 'Notification';
    const message = dto.body || dto.message || '';
    const type = dto.type === 'mention' ? 'info' : (dto.type === 'new_task' ? 'task' : 'info');
    const metadata = {
      chatNotifType: dto.type,
      chatId: dto.chatId,
      messageId: dto.messageId,
      taskId: dto.taskId,
      senderId: dto.senderId,
    };

    const nRes = await this.messageRepo.manager.query(`
      INSERT INTO notifications (title, message, type, metadata, created_by, is_archived, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, false, NOW(), NOW())
      RETURNING id, created_at;
    `, [title, message, type, JSON.stringify(metadata), senderId]);

    const notifId = nRes[0].id;

    const unRes = await this.messageRepo.manager.query(`
      INSERT INTO user_notifications (user_id, notification_id, is_read, is_archived, created_at, updated_at)
      VALUES ($1, $2, false, false, NOW(), NOW())
      RETURNING id, created_at;
    `, [targetUserId, notifId]);

    return {
      id: String(unRes[0].id),
      recipientId: String(targetUserId),
      senderId: String(senderId),
      type: dto.type || 'mention',
      title,
      body: message,
      timestamp: unRes[0].created_at ? new Date(unRes[0].created_at).toISOString() : new Date().toISOString(),
      read: false,
      chatId: dto.chatId,
      messageId: dto.messageId,
      taskId: dto.taskId,
    };
  }

  async markNotificationRead(id: string | number): Promise<any> {
    const numId = parseInt(String(id), 10);
    if (!isNaN(numId)) {
      await this.messageRepo.manager.query(`
        UPDATE user_notifications
        SET is_read = true, read_at = NOW(), updated_at = NOW()
        WHERE id = $1;
      `, [numId]);
    }
    return { success: true };
  }

  async markAllNotificationsRead(userId: string | number): Promise<any> {
    const numId = parseInt(String(userId), 10);
    if (!isNaN(numId)) {
      await this.messageRepo.manager.query(`
        UPDATE user_notifications
        SET is_read = true, read_at = NOW(), updated_at = NOW()
        WHERE user_id = $1 AND is_read = false;
      `, [numId]);
    }
    return { success: true };
  }

  // --- Mappers to CamelCase ---

  private mapConversation(entity: ConversationEntity): any {
    return {
      id: entity.id,
      name: entity.name,
      title: entity.title || entity.name,
      type: entity.type,
      avatarBg: entity.avatar_bg || 'bg-slate-700',
      avatarUrl: entity.avatar_url || entity.avatar_bg || undefined,
      participantIds: entity.participant_ids || [],
      adminIds: entity.admin_ids || [],
      department: entity.department || undefined,
      departmentId: entity.department_id || entity.department || undefined,
      createdBy: entity.created_by || undefined,
      isReadOnly: Boolean(entity.is_readonly),
      linkedTaskId: entity.linked_task_id || undefined,
      isPinned: entity.is_pinned,
      description: entity.description || undefined,
      lastMessage: entity.last_message || undefined,
      unreadCounts: entity.unread_counts || {},
    };
  }

  private mapMessage(entity: ChatMessageEntity): any {
    const isDeletedForEveryone = Boolean(entity.deleted_for_everyone || entity.is_deleted);
    return {
      id: entity.id,
      chatId: entity.chat_id,
      conversationId: entity.conversation_id || entity.chat_id,
      senderId: entity.sender_id,
      text: isDeletedForEveryone ? 'This message was deleted' : entity.text,
      content: isDeletedForEveryone ? 'This message was deleted' : (entity.content || entity.text),
      type: isDeletedForEveryone ? 'text' : entity.type,
      status: entity.status,
      deliveryStatus: entity.delivery_status || entity.status,
      timestamp: entity.timestamp || entity.created_at.toISOString(),
      readAt: entity.read_at ? entity.read_at.toISOString() : undefined,
      readBy: entity.read_by || {},
      deliveredTo: entity.delivered_to || {},
      replyTo: isDeletedForEveryone ? undefined : (entity.reply_to || undefined),
      forwardedFrom: isDeletedForEveryone ? undefined : (entity.forwarded_from || undefined),
      parentMessageId: entity.parent_message_id || entity.reply_to?.id || undefined,
      attachment: isDeletedForEveryone ? undefined : (entity.attachment || undefined),
      attachments: isDeletedForEveryone ? [] : (entity.attachments || (entity.attachment ? [entity.attachment] : [])),
      voiceDuration: isDeletedForEveryone ? undefined : (entity.voice_duration ?? undefined),
      taskId: entity.task_id || undefined,
      linkedTaskId: entity.linked_task_id || undefined,
      mentions: isDeletedForEveryone ? undefined : (entity.mentions || undefined),
      reactions: isDeletedForEveryone ? [] : (entity.reactions || []),
      isEdited: Boolean(entity.is_edited),
      editedAt: entity.edited_at ? entity.edited_at.toISOString() : undefined,
      isDeleted: isDeletedForEveryone,
      deletedForEveryone: isDeletedForEveryone,
      deletedFor: Array.isArray(entity.deleted_for) ? entity.deleted_for.map(String) : [],
      deletedAt: entity.deleted_at ? entity.deleted_at.toISOString() : undefined,
      deletedBy: entity.deleted_by || undefined,
    };
  }
}
