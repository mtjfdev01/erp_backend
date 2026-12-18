import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  ConnectedSocket,
  MessageBody,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger, Inject, forwardRef } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ChatService } from './chat.service';

@WebSocketGateway({
  cors: {
    origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
      // Allow all local dev and deployment origins
      callback(null, true);
    },
    credentials: true,
    methods: ['GET', 'POST'],
  },
  namespace: '/ws_chat',
  // UPDATED: Increase Socket.IO buffer limit to 25MB so PDFs & audio voice notes never get dropped
  maxHttpBufferSize: 25 * 1024 * 1024,
})
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect, OnGatewayInit {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(ChatGateway.name);
  private onlineUsers = new Map<string, Set<string>>(); // userId -> Set of socketIds
  private userLastSeen = new Map<string, string>(); // userId -> ISO timestamp
  /** Devices currently able to run JS / show the chat UI (not backgrounded). */
  private foregroundUsers = new Map<string, Set<string>>(); // userId -> Set of socketIds

  constructor(
    private readonly jwtService: JwtService,
    @Inject(forwardRef(() => ChatService))
    private readonly chatService: ChatService,
  ) {}

  afterInit() {
    this.logger.log('Chat WebSocket Gateway initialized on /ws_chat');
  }

  async handleConnection(client: Socket) {
    try {
      const cookieToken = client.handshake.headers.cookie
        ?.match(/(?:^|;\s*)jwt=([^;]+)/)?.[1];
      const token =
        client.handshake.auth?.token ||
        (client.handshake.query?.token as string) ||
        client.handshake.headers?.authorization?.replace('Bearer ', '') ||
        (cookieToken ? decodeURIComponent(cookieToken) : undefined);

      let userId = client.handshake.auth?.userId || (client.handshake.query?.userId as string);

      if (token) {
        try {
          const payload = await this.jwtService.verifyAsync(token, {
            secret: process.env.JWT_SECRET || 'your-secret-key',
          });
          const verifiedId = payload?.id || payload?.sub || payload?.userId;
          if (verifiedId) {
            userId = String(verifiedId);
          }
        } catch {
          // Token decode fallback
        }
      }

      if (userId) {
        const uid = String(userId);
        client.data.userId = uid;

        const isNewlyOnline = !this.onlineUsers.has(uid) || this.onlineUsers.get(uid)!.size === 0;

        if (!this.onlineUsers.has(uid)) {
          this.onlineUsers.set(uid, new Set());
        }
        this.onlineUsers.get(uid)!.add(client.id);

        /**
         * Real-time Room Routing:
         * Automatically join the user's dedicated personal room (`user_${userId}`).
         */
        client.join(`user_${uid}`);
        this.logger.log(`Client ${client.id} joined personal room user_${uid}`);

        // Broadcast presence ONLY on actual offline -> online state transition
        if (isNewlyOnline) {
          this.server.emit('user_presence', {
            userId: uid,
            status: 'online',
            timestamp: new Date().toISOString(),
          });
        }
      }

      const presenceSnapshot = {
        onlineUsers: Array.from(this.onlineUsers.keys()),
        lastSeen: Object.fromEntries(this.userLastSeen),
      };

      client.emit('connected', {
        status: 'ok',
        socketId: client.id,
        ...presenceSnapshot,
      });

      client.emit('presence_sync', presenceSnapshot);
    } catch (e: any) {
      this.logger.warn(`Chat socket connection error: ${e?.message}`);
    }
  }

  handleDisconnect(client: Socket) {
    const userId = client.data?.userId ? String(client.data.userId) : undefined;
    if (userId && this.foregroundUsers.has(userId)) {
      const fg = this.foregroundUsers.get(userId)!;
      fg.delete(client.id);
      if (fg.size === 0) this.foregroundUsers.delete(userId);
    }
    if (userId && this.onlineUsers.has(userId)) {
      const set = this.onlineUsers.get(userId)!;
      set.delete(client.id);
      if (set.size === 0) {
        this.onlineUsers.delete(userId);
        const lastSeen = new Date().toISOString();
        this.userLastSeen.set(userId, lastSeen);

        this.server.emit('user_presence', {
          userId,
          status: 'offline',
          lastSeen,
          timestamp: lastSeen,
        });
        this.logger.log(`User ${userId} went offline. Last seen: ${lastSeen}`);
      }
    }
  }

  @SubscribeMessage('app_visibility')
  handleAppVisibility(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { userId?: string; state?: string },
  ) {
    const uid = String(data?.userId || client.data?.userId || '');
    if (!uid) return;
    client.data.userId = uid;
    const state =
      String(data?.state || '').toLowerCase() === 'background'
        ? 'background'
        : 'foreground';

    if (state === 'foreground') {
      if (!this.foregroundUsers.has(uid)) {
        this.foregroundUsers.set(uid, new Set());
      }
      this.foregroundUsers.get(uid)!.add(client.id);
    } else if (this.foregroundUsers.has(uid)) {
      const set = this.foregroundUsers.get(uid)!;
      set.delete(client.id);
      if (set.size === 0) this.foregroundUsers.delete(uid);
    }
  }

  /**
   * Client-side explicit personal room join.
   * Ensures that on reconnections or token refresh, the socket is joined
   * to `user_${userId}` and presence is kept accurately in sync.
   */
  @SubscribeMessage('join_user')
  handleJoinUser(@ConnectedSocket() client: Socket, @MessageBody() data: { userId: string }) {
    const uid = data?.userId ? String(data.userId) : client.data?.userId;
    if (uid) {
      const userId = String(uid);
      client.join(`user_${userId}`);
      client.data.userId = userId;

      const isNewlyOnline = !this.onlineUsers.has(userId) || this.onlineUsers.get(userId)!.size === 0;
      if (!this.onlineUsers.has(userId)) {
        this.onlineUsers.set(userId, new Set());
      }
      this.onlineUsers.get(userId)!.add(client.id);
      this.logger.log(`Client ${client.id} joined personal room user_${userId}`);

      if (isNewlyOnline) {
        this.server.emit('user_presence', {
          userId,
          status: 'online',
          timestamp: new Date().toISOString(),
        });
      }

      client.emit('presence_sync', {
        onlineUsers: Array.from(this.onlineUsers.keys()),
        lastSeen: Object.fromEntries(this.userLastSeen),
      });
    }
  }

  @SubscribeMessage('get_presence')
  handleGetPresence(@ConnectedSocket() client: Socket) {
    const data = {
      onlineUsers: Array.from(this.onlineUsers.keys()),
      lastSeen: Object.fromEntries(this.userLastSeen),
    };
    client.emit('presence_sync', data);
    return data;
  }

  @SubscribeMessage('join_conversation')
  handleJoinConversation(@ConnectedSocket() client: Socket, @MessageBody() data: { conversationId: string }) {
    if (data?.conversationId) {
      client.join(data.conversationId);
    }
  }

  @SubscribeMessage('leave_conversation')
  handleLeaveConversation(@ConnectedSocket() client: Socket, @MessageBody() data: { conversationId: string }) {
    if (data?.conversationId) {
      client.leave(data.conversationId);
    }
  }

  @SubscribeMessage('typing')
  handleTyping(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    data: {
      conversationId: string;
      isTyping: boolean;
      userId?: string;
      status?: 'typing' | 'recording' | 'idle';
      participantIds?: string[];
    }
  ) {
    const uid = data?.userId ? String(data.userId) : (client.data?.userId ? String(client.data.userId) : undefined);
    if (data?.conversationId && uid) {
      const payload = {
        conversationId: data.conversationId,
        userId: uid,
        isTyping: Boolean(data.isTyping),
        status: data.status || (data.isTyping ? 'typing' : 'idle'),
      };

      const targetRooms: string[] = [data.conversationId];
      if (Array.isArray(data.participantIds)) {
        for (const pid of data.participantIds) {
          if (String(pid) !== String(uid)) {
            targetRooms.push(`user_${pid}`);
          }
        }
      }

      // Socket.IO deduplicates recipients across multiple rooms in array
      client.to(targetRooms).emit('typing_indicator', payload);
    }
  }

  // ADDED: Socket.IO handler for sending messages without REST API calls
  @SubscribeMessage('send_message')
  async handleSendMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: any
  ) {
    try {
      const uid = data?.senderId ? String(data.senderId) : (client.data?.userId ? String(client.data.userId) : undefined);
      const saved = await this.chatService.saveMessage(data, uid ? { id: uid } : undefined);
      return { success: true, data: saved };
    } catch (e: any) {
      this.logger.warn(`send_message socket error: ${e?.message}`);
      return { success: false, message: e?.message || 'Failed to send message' };
    }
  }

  // ADDED: Socket.IO handler for deleting messages with real-time broadcast
  @SubscribeMessage('delete_message')
  async handleDeleteMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { messageId: string; mode: 'for_me' | 'for_everyone'; userId?: string }
  ) {
    try {
      const uid = client.data?.userId ? String(client.data.userId) : (data?.userId ? String(data.userId) : '');
      const result = await this.chatService.deleteMessage(data?.messageId, data?.mode || 'for_me', uid);
      return { success: true, data: result };
    } catch (e: any) {
      this.logger.warn(`delete_message socket error: ${e?.message}`);
      return { success: false, message: e?.message || 'Failed to delete message' };
    }
  }

  // ADDED: Socket.IO handler for editing messages in real time
  @SubscribeMessage('edit_message')
  async handleEditMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { messageId: string; text: string; userId?: string }
  ) {
    try {
      const uid = client.data?.userId ? String(client.data.userId) : (data?.userId ? String(data.userId) : '');
      const updated = await this.chatService.editMessage(data?.messageId, data?.text, uid);
      return { success: true, data: updated };
    } catch (e: any) {
      this.logger.warn(`edit_message socket error: ${e?.message}`);
      return { success: false, message: e?.message || 'Failed to edit message' };
    }
  }

  @SubscribeMessage('mark_read')
  async handleMarkRead(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { conversationId: string; userId?: string }
  ) {
    const uid = data?.userId ? String(data.userId) : client.data?.userId;
    if (data?.conversationId && uid) {
      try {
        await this.chatService.markConversationRead(data.conversationId, uid);
      } catch (e: any) {
        this.logger.warn(`mark_read error: ${e?.message}`);
      }
    }
  }

  @SubscribeMessage('mark_delivered')
  async handleMarkDelivered(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { conversationId: string; userId?: string }
  ) {
    const uid = data?.userId ? String(data.userId) : client.data?.userId;
    if (data?.conversationId && uid) {
      try {
        await this.chatService.markConversationDelivered(data.conversationId, uid);
      } catch (e: any) {
        this.logger.warn(`mark_delivered error: ${e?.message}`);
      }
    }
  }

  // --- External broadcast helpers called by ChatService ---

  /**
   * Broadcasts a new message in real time with unread count updates.
   * 1. Targets the conversation room for participants currently inside the chat.
   * 2. Targets each participant's personal room (`user_${pid}`) so users looking at
   *    the Chat List or other conversations receive the message and unread badge.
   *    Note: Socket.IO chained `.to().to()` automatically deduplicates sockets.
   * 3. Emits `unread_count_updated` with database-persisted counts to each recipient.
   * 4. Emits `conversation_updated` with preview and unread counts across all active sessions.
   */
  broadcastNewMessage(
    conversationId: string,
    message: any,
    unreadCounts?: Record<string, number>,
    participantIds?: string[]
  ) {
    if (!this.server) return;

    // 1. Emit new_message to the conversation room and to each participant's room (deduplicated by Socket.IO)
    let broadcaster = this.server.to(conversationId);
    if (participantIds && participantIds.length > 0) {
      for (const pid of participantIds) {
        broadcaster = broadcaster.to(`user_${pid}`);
      }
    }
    broadcaster.emit('new_message', message);

    // 2. Emit unread_count_updated to each recipient
    if (participantIds && participantIds.length > 0 && unreadCounts) {
      for (const pid of participantIds) {
        const pStr = String(pid);
        const count = Number(unreadCounts[pStr] ?? unreadCounts[pid] ?? 0);
        this.server.to(`user_${pStr}`).emit('unread_count_updated', {
          conversationId,
          userId: pStr,
          unreadCount: count,
          unreadCounts,
        });
      }
    }

    // 3. Emit general conversation_updated
    this.server.emit('conversation_updated', {
      conversationId,
      lastMessage: message,
      unreadCounts: unreadCounts || {},
    });
  }

  broadcastMessageReactionUpdated(
    conversationId: string,
    message: any,
    participantIds: string[] = [],
  ) {
    if (!this.server) return;

    let broadcaster = this.server.to(conversationId);
    for (const participantId of participantIds) {
      broadcaster = broadcaster.to(`user_${participantId}`);
    }
    broadcaster.emit('message_reaction_updated', message);
  }

  /**
   * Broadcasts an unread count reset when a user opens/reads a conversation.
   * Emits to the user's personal room `user_${userId}` so other browser tabs
   * and devices belonging to this user instantly clear their unread badge.
   */
  broadcastUnreadCount(
    userId: string,
    conversationId: string,
    unreadCount: number,
    unreadCounts?: Record<string, number>
  ) {
    if (!this.server) return;

    const uStr = String(userId);
    this.server.to(`user_${uStr}`).emit('unread_count_updated', {
      conversationId,
      userId: uStr,
      unreadCount,
      unreadCounts: unreadCounts || { [uStr]: unreadCount },
    });

    this.server.emit('conversation_updated', {
      conversationId,
      unreadCounts: unreadCounts || { [uStr]: unreadCount },
    });
  }

  broadcastReceiptUpdate(
    conversationId: string,
    payload: {
      conversationId?: string;
      chatId?: string;
      messageId?: string;
      messageIds?: string[];
      status: string;
      overallStatus?: string; // ADDED: Group overall status ('delivered' | 'read')
      allRead?: boolean; // ADDED: True when all group participants have read
      userId: string;
      timestamp: string;
    },
  ) {
    if (this.server) {
      const fullPayload = { conversationId, chatId: conversationId, ...payload };
      this.server.to(conversationId).emit('receipt_update', fullPayload);
      // Also notify sender personal rooms so ticks update outside the open chat
      this.server.emit('receipt_update', fullPayload);
    }
  }

  broadcastConversationUpdate(conversation: any) {
    if (this.server) {
      this.server.emit('conversation_saved', conversation);
    }
  }

  // ADDED: Broadcast group member additions/removals in real time to all participants (including removed users)
  broadcastGroupMembersUpdated(
    conversation: any,
    addedUserIds: string[],
    removedUserIds: string[],
    targetParticipantIds?: string[],
  ) {
    if (!this.server || !conversation?.id) return;
    const payload = {
      conversation,
      conversationId: conversation.id,
      addedUserIds,
      removedUserIds,
    };
    let broadcaster = this.server.to(conversation.id);
    if (targetParticipantIds && targetParticipantIds.length > 0) {
      for (const pid of targetParticipantIds) {
        broadcaster = broadcaster.to(`user_${pid}`);
      }
    }
    broadcaster.emit('group_members_updated', payload);
  }

  broadcastConversationDeleted(conversationId: string, participantIds?: string[]) {
    if (!this.server) return;
    let broadcaster = this.server.to(conversationId);
    if (participantIds && participantIds.length > 0) {
      for (const pid of participantIds) {
        broadcaster = broadcaster.to(`user_${pid}`);
      }
    }
    broadcaster.emit('conversation_deleted', { conversationId });
    this.server.emit('conversation_deleted', { conversationId });
  }

  // ADDED: Broadcast edited message in real time to all conversation participants
  broadcastMessageEdited(
    conversationId: string,
    message: any,
    participantIds?: string[],
  ) {
    if (!this.server || !message?.id) return;
    let broadcaster = this.server.to(conversationId);
    if (participantIds && participantIds.length > 0) {
      for (const pid of participantIds) {
        broadcaster = broadcaster.to(`user_${pid}`);
      }
    }
    broadcaster.emit('message_edited', message);
  }

  // ADDED: Broadcast profile picture updates to all connected clients
  broadcastUserAvatarUpdated(userId: string, avatarUrl: string | null, updatedAt: string) {
    if (!this.server || !userId) return;
    this.server.emit('user_avatar_updated', {
      userId: String(userId),
      avatarUrl: avatarUrl || null,
      updatedAt,
    });
  }

  broadcastMessageDeleted(
    conversationId: string,
    payload: {
      messageId: string;
      chatId: string;
      mode: 'for_me' | 'for_everyone';
      userId: string;
      deletedForEveryone?: boolean;
      deletedAt?: string;
      deletedBy?: string;
    },
    participantIds?: string[],
  ) {
    if (!this.server) return;
    if (payload.mode === 'for_me') {
      // Only notify the acting user's tabs/devices
      this.server.to(`user_${payload.userId}`).emit('message_deleted', payload);
      return;
    }

    let broadcaster = this.server.to(conversationId);
    if (participantIds && participantIds.length > 0) {
      for (const pid of participantIds) {
        broadcaster = broadcaster.to(`user_${pid}`);
      }
    }
    broadcaster.emit('message_deleted', payload);
  }

  getOnlineUserIds(): string[] {
    return Array.from(this.onlineUsers.keys());
  }

  /** Users with at least one foreground (visible) socket. */
  getForegroundUserIds(): string[] {
    return Array.from(this.foregroundUsers.entries())
      .filter(([, sockets]) => sockets.size > 0)
      .map(([userId]) => userId);
  }

  getLastSeenMap(): Record<string, string> {
    return Object.fromEntries(this.userLastSeen);
  }
}
