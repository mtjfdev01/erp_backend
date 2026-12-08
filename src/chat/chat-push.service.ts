import { createHash } from 'crypto';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import * as webPush from 'web-push';
import { In, Repository } from 'typeorm';
import { ChatPushSubscriptionEntity } from './entities/chat-push-subscription.entity';

interface PushSubscriptionDto {
  endpoint?: string;
  keys?: {
    p256dh?: string;
    auth?: string;
  };
}

@Injectable()
export class ChatPushService implements OnModuleInit {
  private readonly logger = new Logger(ChatPushService.name);
  private vapidPublicKey: string | null = null;
  private isVapidConfigured = false;
  private vapidConfigError: string | null = null;

  constructor(
    @InjectRepository(ChatPushSubscriptionEntity)
    private readonly subscriptionRepo: Repository<ChatPushSubscriptionEntity>,
  ) {}

  onModuleInit() {
    // Strip wrapping quotes — Railway/Vercel UI sometimes stores "value" literally.
    const stripQuotes = (value?: string | null) =>
      (value || '').trim().replace(/^['"]|['"]$/g, '');

    const publicKey = stripQuotes(process.env.VAPID_PUBLIC_KEY);
    const privateKey = stripQuotes(process.env.VAPID_PRIVATE_KEY);
    let subject = stripQuotes(process.env.VAPID_SUBJECT);

    const missing: string[] = [];
    if (!publicKey) missing.push('VAPID_PUBLIC_KEY');
    if (!privateKey) missing.push('VAPID_PRIVATE_KEY');
    if (!subject) missing.push('VAPID_SUBJECT');

    if (missing.length === 3) {
      this.vapidConfigError =
        'Web Push is disabled: set VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, and VAPID_SUBJECT on the DDR server.';
      this.logger.warn(this.vapidConfigError);
      return;
    }

    if (missing.length) {
      this.vapidConfigError = `Web Push is incomplete: missing ${missing.join(', ')} on the DDR server.`;
      this.logger.error(this.vapidConfigError);
      return;
    }

    // web-push requires a mailto: or https: URL, not a bare email.
    if (subject && !/^(mailto:|https:)/i.test(subject) && subject.includes('@')) {
      subject = `mailto:${subject}`;
    }

    // Real VAPID keys are long base64url strings (~87 / ~43 chars), not short placeholders.
    if (publicKey.length < 80 || privateKey.length < 40) {
      this.vapidConfigError =
        'VAPID keys look invalid (too short). Generate a real pair with `npx web-push generate-vapid-keys` and set those on Railway — placeholders like "22143r" will not work.';
      this.logger.error(this.vapidConfigError);
      return;
    }

    try {
      webPush.setVapidDetails(subject, publicKey, privateKey);
      this.vapidPublicKey = publicKey;
      this.isVapidConfigured = true;
      this.vapidConfigError = null;
      this.logger.log('Web Push is configured.');
    } catch (error) {
      this.vapidConfigError = `Could not configure Web Push: ${
        error instanceof Error ? error.message : String(error)
      }`;
      this.logger.error(this.vapidConfigError);
    }
  }

  async getStatus(userId: string, endpoint?: string) {
    this.assertAuthenticatedUser(userId);
    const subscribed = endpoint
      ? (await this.subscriptionRepo.count({
          where: { user_id: String(userId), endpoint },
        })) > 0
      : false;

    return {
      enabled: this.isVapidConfigured,
      publicKey: this.vapidPublicKey,
      subscribed,
      error: this.isVapidConfigured ? null : this.vapidConfigError,
    };
  }

  async subscribe(userId: string, dto: PushSubscriptionDto) {
    this.assertAuthenticatedUser(userId);
    if (!this.isVapidConfigured) {
      throw new ServiceUnavailableException('Push notifications are not configured on the server.');
    }

    const endpoint = dto?.endpoint?.trim();
    const p256dh = dto?.keys?.p256dh?.trim();
    const auth = dto?.keys?.auth?.trim();
    if (!endpoint || !p256dh || !auth) {
      throw new BadRequestException('A valid push subscription is required.');
    }

    let parsedEndpoint: URL;
    try {
      parsedEndpoint = new URL(endpoint);
    } catch {
      throw new BadRequestException('The push endpoint is invalid.');
    }
    if (parsedEndpoint.protocol !== 'https:') {
      throw new BadRequestException('The push endpoint must use HTTPS.');
    }

    const id = createHash('sha256').update(endpoint).digest('hex');
    await this.subscriptionRepo.save({
      id,
      user_id: String(userId),
      endpoint,
      p256dh,
      auth,
    });

    return { subscribed: true };
  }

  async unsubscribe(userId: string, endpoint?: string) {
    this.assertAuthenticatedUser(userId);
    const normalizedEndpoint = endpoint?.trim();
    if (!normalizedEndpoint) {
      await this.subscriptionRepo.delete({ user_id: String(userId) });
      return { subscribed: false };
    }

    const id = createHash('sha256').update(normalizedEndpoint).digest('hex');
    await this.subscriptionRepo.delete({
      id,
      user_id: String(userId),
    });

    return { subscribed: false };
  }

  async notifyOfflineUsers(userIds: string[], chatId: string): Promise<string[]> {
    return this.notifyUsers(userIds, chatId);
  }

  /**
   * Send VAPID push to the given users.
   * Used by ChatTask messages and ERP/DMS in-app notifications.
   * @returns userIds that received at least one successful push (device delivery).
   */
  async notifyUsers(
    userIds: string[],
    chatId: string,
    options?: {
      title?: string;
      body?: string;
      tag?: string;
      messageId?: string;
      /** Absolute or app-relative URL to open on click */
      url?: string;
      /** Home / ChatTask tab hint */
      tab?: string;
      taskId?: string | number | null;
      /** Per-user total unread counts for home-screen app badge */
      badgeByUserId?: Record<string, number>;
      /** Override default ChatTask origin (ERP/DMS uses FRONTEND_URL) */
      appOrigin?: string;
      iconPath?: string;
    },
  ): Promise<string[]> {
    if (!this.isVapidConfigured || userIds.length === 0) return [];

    const uniqueUserIds = [...new Set(userIds.map(String))];
    const subscriptions = await this.subscriptionRepo.find({
      where: { user_id: In(uniqueUserIds) },
    });
    if (!subscriptions.length) {
      this.logger.warn(
        `No push subscriptions for users [${uniqueUserIds.join(', ')}] on chat ${chatId}`,
      );
      return [];
    }

    const appOrigin = (
      options?.appOrigin ||
      process.env.CHAT_APP_URL ||
      process.env.CHATTASK_URL ||
      process.env.FRONTEND_URL ||
      ''
    ).replace(/\/$/, '');
    const iconPath = options?.iconPath || '/icons/mtjf-logo-192.png';
    const iconUrl = appOrigin ? `${appOrigin}${iconPath}` : iconPath;
    const messageId = options?.messageId ? String(options.messageId) : '';
    const isErpPush = chatId === 'erp' || chatId === 'dms';
    // Unique tag per message so each push stacks as its own notification
    const tag =
      options?.tag ||
      (messageId ? `chat-${chatId}-msg-${messageId}` : `chat-${chatId}-${Date.now()}`);

    const defaultUrl = isErpPush
      ? options?.url || '/'
      : `/?tab=chats&chatId=${encodeURIComponent(chatId)}`;

    const deliveredUserIds = new Set<string>();

    await Promise.all(
      subscriptions.map(async (subscription) => {
        const uid = String(subscription.user_id);
        const badgeCount = options?.badgeByUserId?.[uid];
        const payload = JSON.stringify({
          title: options?.title || (isErpPush ? 'MTJF ERP' : 'ChatTask'),
          body: options?.body || 'You have a new notification',
          chatId: isErpPush ? null : chatId,
          messageId: messageId || null,
          taskId: options?.taskId != null ? String(options.taskId) : null,
          tab: options?.tab || (isErpPush ? null : 'chats'),
          tag,
          renotify: true,
          icon: iconUrl,
          badge: iconUrl,
          badgeCount: typeof badgeCount === 'number' ? badgeCount : undefined,
          url: options?.url || defaultUrl,
        });

        try {
          await webPush.sendNotification(
            {
              endpoint: subscription.endpoint,
              keys: {
                p256dh: subscription.p256dh,
                auth: subscription.auth,
              },
            },
            payload,
            { TTL: 60 * 60, urgency: 'high' },
          );
          deliveredUserIds.add(uid);
        } catch (error) {
          const statusCode = (error as { statusCode?: number })?.statusCode;
          if (statusCode === 404 || statusCode === 410) {
            await this.subscriptionRepo.delete({ id: subscription.id });
            this.logger.log(`Removed expired push subscription ${subscription.id}.`);
          } else {
            this.logger.warn(
              `Could not send push notification to subscription ${subscription.id}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
      }),
    );

    return Array.from(deliveredUserIds);
  }

  private assertAuthenticatedUser(userId: string) {
    if (!userId || String(userId) === '-1') {
      throw new ForbiddenException('Authentication is required for push notifications.');
    }
  }
}
