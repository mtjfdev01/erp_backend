import { Injectable, Logger } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { ConfigService } from "@nestjs/config";
import { Donation } from "../../donations/entities/donation.entity";
import { RecurringDonation } from "../../donations/recurring_donations/entities/recurring-donation.entity";
import {
  CollectionStatus,
  DonationBoxDonation,
} from "../../dms/donation_box/donation_box_donation/entities/donation_box_donation.entity";
import { EmailService } from "../../email/email.service";
import {
  APP_TIMEZONE,
  sqlDateOrCreatedAtBetweenPktDays,
  sqlUtcTimestampCoalesceAsPktDate,
} from "../../utils/pakistan-time.util";

type CountAmount = { count: number; amount: number };
type ByDonationType = {
  zakat: CountAmount;
  sadqa: CountAmount;
  general: CountAmount;
};

export interface OnlineGatewayBreakdown {
  payfast: CountAmount;
  alfalah: CountAmount;
  other: CountAmount;
}

export interface ChannelBreakdown {
  online: CountAmount & {
    byType: ByDonationType;
    gateways: OnlineGatewayBreakdown;
  };
  offline: CountAmount & { byType: ByDonationType };
  recurring: CountAmount & { byType: ByDonationType };
  inKind: CountAmount & { byType: ByDonationType };
}

/** Pending amounts split by channel (mirrors completed byChannel). */
export interface PendingChannelBreakdown {
  online: CountAmount & { gateways: OnlineGatewayBreakdown };
  offline: CountAmount;
  inKind: CountAmount;
  recurring: CountAmount;
  /** Catch-all pending not classified above (rarely used). */
  other: CountAmount;
}

/** Failed amounts split by channel (mirrors pendingByChannel). */
export interface FailedChannelBreakdown {
  online: CountAmount & { gateways: OnlineGatewayBreakdown };
  offline: CountAmount;
  recurring: CountAmount;
}

export interface DonationBoxBreakdown {
  completed: CountAmount;
  pending: CountAmount;
}

export interface DonationReportData {
  period: {
    type: "daily" | "weekly" | "monthly";
    startDate: Date;
    endDate: Date;
    startTimeLabel: string;
    endTimeLabel: string;
    label: string;
  };
  summary: {
    totalReceived: {
      count: number;
      amount: number;
      byType: ByDonationType;
    };
    totalPending: {
      count: number;
      amount: number;
      byType: ByDonationType;
    };
    totalFailed: {
      count: number;
      amount: number;
      byType: ByDonationType;
    };
  };
  byChannel: ChannelBreakdown;
  pendingByChannel: PendingChannelBreakdown;
  failedByChannel: FailedChannelBreakdown;
  donationBox: DonationBoxBreakdown;
  byProject: Array<{
    projectId: string;
    projectName: string;
    received: CountAmount;
    pending: CountAmount;
    failed: CountAmount;
    byType: ByDonationType;
  }>;
}

export interface ReportPeriod {
  startDate: Date;
  endDate: Date;
  type: "daily" | "weekly" | "monthly";
  label: string;
  startTimeLabel?: string;
  endTimeLabel?: string;
}

@Injectable()
export class DonationsReportService {
  private readonly logger = new Logger(DonationsReportService.name);

  /** Cron + report calendar use Pakistan time (matches donations-report-cron). */
  private readonly REPORT_TIMEZONE = APP_TIMEZONE;

  // Project mapping - IDs stored in project_name column
  private readonly PROJECTS = [
    { id: "health", title: "Health" },
    { id: "education", title: "Education" },
    { id: "clean-water", title: "Clean Water" },
    { id: "apna-ghar", title: "Apna Ghar" },
    { id: "disaster-management", title: "Disaster Relief" },
    { id: "kasb-skill-development", title: "KASB Skill Development" },
    { id: "seeds-of-change", title: "Seeds of Change" },
    { id: "qurbani-barai-mustehqeen", title: "Qurbani Barai Mustehqeen" },
    { id: "aas-lab-diagnostics", title: "AAS Lab & Diagnostics" },
    { id: "community-services", title: "Community Services" },
  ];

  constructor(
    @InjectRepository(Donation)
    private donationRepository: Repository<Donation>,
    @InjectRepository(RecurringDonation)
    private recurringDonationRepository: Repository<RecurringDonation>,
    @InjectRepository(DonationBoxDonation)
    private donationBoxDonationRepository: Repository<DonationBoxDonation>,
    private emailService: EmailService,
    private configService: ConfigService,
  ) {}

  private emptyByType(): ByDonationType {
    return {
      zakat: { count: 0, amount: 0 },
      sadqa: { count: 0, amount: 0 },
      general: { count: 0, amount: 0 },
    };
  }

  private emptyCountAmount(): CountAmount {
    return { count: 0, amount: 0 };
  }

  private emptyChannelBucket(): CountAmount & { byType: ByDonationType } {
    return { count: 0, amount: 0, byType: this.emptyByType() };
  }

  private emptyOnlineChannelBucket(): ChannelBreakdown["online"] {
    return {
      count: 0,
      amount: 0,
      byType: this.emptyByType(),
      gateways: {
        payfast: this.emptyCountAmount(),
        alfalah: this.emptyCountAmount(),
        other: this.emptyCountAmount(),
      },
    };
  }

  private emptyPendingByChannel(): PendingChannelBreakdown {
    return {
      online: {
        count: 0,
        amount: 0,
        gateways: {
          payfast: this.emptyCountAmount(),
          alfalah: this.emptyCountAmount(),
          other: this.emptyCountAmount(),
        },
      },
      offline: this.emptyCountAmount(),
      inKind: this.emptyCountAmount(),
      recurring: this.emptyCountAmount(),
      other: this.emptyCountAmount(),
    };
  }

  private emptyFailedByChannel(): FailedChannelBreakdown {
    return {
      online: {
        count: 0,
        amount: 0,
        gateways: {
          payfast: this.emptyCountAmount(),
          alfalah: this.emptyCountAmount(),
          other: this.emptyCountAmount(),
        },
      },
      offline: this.emptyCountAmount(),
      recurring: this.emptyCountAmount(),
    };
  }

  private bumpCountAmount(bucket: CountAmount, amount: number) {
    bucket.count++;
    bucket.amount += amount;
  }

  /** payfast | alfalah | other (stripe / meezan / jazzcash / blinq / generic online). */
  private getOnlineGateway(
    donation: Donation,
  ): keyof OnlineGatewayBreakdown {
    const method = String(donation.donation_method || "")
      .trim()
      .toLowerCase();
    if (method === "payfast") return "payfast";
    if (method === "alfalah") return "alfalah";
    return "other";
  }

  private formatTimeLabel(date: Date): string {
    return date.toLocaleTimeString("en-US", {
      timeZone: this.REPORT_TIMEZONE,
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });
  }

  private formatDateLabel(date: Date): string {
    return date.toLocaleDateString("en-US", {
      timeZone: this.REPORT_TIMEZONE,
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
    });
  }

  /** Calendar Y/M/D (and optional time) in REPORT_TIMEZONE. */
  private getDatePartsInTimeZone(date: Date = new Date()) {
    const dtf = new Intl.DateTimeFormat("en-US", {
      timeZone: this.REPORT_TIMEZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    const map: Record<string, string> = {};
    for (const part of dtf.formatToParts(date)) {
      if (part.type !== "literal") map[part.type] = part.value;
    }
    return {
      year: Number(map.year),
      month: Number(map.month),
      day: Number(map.day),
      hour: Number(map.hour === "24" ? "0" : map.hour),
      minute: Number(map.minute),
      second: Number(map.second),
    };
  }

  /**
   * Wall-clock time in Asia/Karachi → UTC Date.
   * Pakistan has no DST (always UTC+5).
   */
  private karachiWallToUtcDate(
    year: number,
    month: number,
    day: number,
    hour = 0,
    minute = 0,
    second = 0,
    ms = 0,
  ): Date {
    return new Date(
      Date.UTC(year, month - 1, day, hour - 5, minute, second, ms),
    );
  }

  /** Yesterday's calendar date in Asia/Karachi (Y/M/D). */
  private getKarachiYesterdayParts() {
    const today = this.getDatePartsInTimeZone(new Date());
    const cursor = new Date(
      Date.UTC(today.year, today.month - 1, today.day, 12, 0, 0),
    );
    cursor.setUTCDate(cursor.getUTCDate() - 1);
    return {
      year: cursor.getUTCFullYear(),
      month: cursor.getUTCMonth() + 1,
      day: cursor.getUTCDate(),
    };
  }

  private formatDateForQuery(date: Date): string {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: this.REPORT_TIMEZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  }

  private isInKindDonation(donation: Donation): boolean {
    return (
      String(donation.donation_method || "")
        .trim()
        .toLowerCase() === "in_kind"
    );
  }

  /** Website / Stripe / Payfast / Alfalah / other online gateways → online. */
  private isOnlineDonation(donation: Donation): boolean {
    if (this.isInKindDonation(donation)) return false;
    const source = String(donation.donation_source || "")
      .trim()
      .toLowerCase();
    const method = String(donation.donation_method || "")
      .trim()
      .toLowerCase();
    return (
      source === "website" ||
      method === "online" ||
      method === "stripe" ||
      method === "stripe_embed" ||
      method === "payfast" ||
      method === "alfalah" ||
      method === "meezan" ||
      method === "blinq" ||
      method === "jazzcash"
    );
  }

  private bumpSummaryReceived(
    summary: DonationReportData["summary"],
    amount: number,
    donationType: keyof ByDonationType,
  ) {
    summary.totalReceived.count++;
    summary.totalReceived.amount += amount;
    summary.totalReceived.byType[donationType].count++;
    summary.totalReceived.byType[donationType].amount += amount;
  }

  private bumpSummaryPending(
    summary: DonationReportData["summary"],
    amount: number,
    donationType: keyof ByDonationType = "general",
  ) {
    summary.totalPending.count++;
    summary.totalPending.amount += amount;
    summary.totalPending.byType[donationType].count++;
    summary.totalPending.byType[donationType].amount += amount;
  }

  private bumpChannel(
    bucket: CountAmount & { byType: ByDonationType },
    amount: number,
    donationType: keyof ByDonationType,
  ) {
    bucket.count++;
    bucket.amount += amount;
    bucket.byType[donationType].count++;
    bucket.byType[donationType].amount += amount;
  }

  /**
   * Get default email recipients from environment variable or fallback to single default
   * Supports:
   * 1. Comma-separated emails: DONATIONS_REPORT_DEFAULT_EMAILS="dev@mtjfoundation.org,irfan.waheed@mtjfoundation.org"
   * 2. JSON array string: DONATIONS_REPORT_DEFAULT_EMAILS='["dev@mtjfoundation.org", "irfan.waheed@mtjfoundation.org"]'
   * 3. Array-like string: DONATIONS_REPORT_DEFAULT_EMAILS="['dev@mtjfoundation.org', 'irfan.waheed@mtjfoundation.org']"
   */
  private getDefaultEmails(): string[] {
    const envEmails = this.configService.get<string>(
      "DONATIONS_REPORT_DEFAULT_EMAILS",
      "",
    );

    if (!envEmails || !envEmails.trim()) {
      return ["dev@mtjfoundation.org"];
    }

    const trimmed = envEmails.trim();
    let emails: string[] = [];

    // Try to parse as JSON array first (handles both ["email"] and ['email'] formats)
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        // Replace single quotes with double quotes for JSON parsing
        const jsonString = trimmed.replace(/'/g, '"');
        const parsed = JSON.parse(jsonString);
        if (Array.isArray(parsed)) {
          emails = parsed.filter((email) => email && typeof email === "string");
        }
      } catch (error) {
        // If JSON parsing fails, fall through to comma-separated parsing
        this.logger.warn(
          `Failed to parse DONATIONS_REPORT_DEFAULT_EMAILS as JSON, trying comma-separated format`,
        );
      }
    }

    // If JSON parsing didn't work or didn't produce valid emails, try comma-separated
    if (emails.length === 0) {
      emails = trimmed
        .split(",")
        .map((email) => email.trim())
        .map((email) => {
          // Remove brackets and quotes if present
          return email.replace(/^['"\[\]]+|['"\[\]]+$/g, "");
        })
        .filter((email) => email && email.includes("@"));
    }

    // Filter and validate emails
    const validEmails = emails
      .map((email) => email.trim())
      .filter((email) => {
        // Basic email validation
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        return email && emailRegex.test(email);
      });

    if (validEmails.length > 0) {
      this.logger.log(
        `Loaded ${validEmails.length} default email(s) from environment: ${validEmails.join(", ")}`,
      );
      return validEmails;
    }

    // Fallback to single default email
    this.logger.warn(
      "No valid emails found in DONATIONS_REPORT_DEFAULT_EMAILS, using default",
    );
    return ["dev@mtjfoundation.org"];
  }

  /**
   * Generate daily report for previous calendar day in Asia/Karachi
   * (12:01 AM – 12:00 PM). Cron at 3 AM Karachi must not use server UTC
   * local midnight math or "yesterday" slips back an extra day.
   */
  async generateDailyReport(): Promise<DonationReportData> {
    const y = this.getKarachiYesterdayParts();
    const startDate = this.karachiWallToUtcDate(
      y.year,
      y.month,
      y.day,
      0,
      1,
      0,
      0,
    );
    const endDate = this.karachiWallToUtcDate(
      y.year,
      y.month,
      y.day,
      12,
      0,
      0,
      0,
    );

    const startTimeLabel = this.formatTimeLabel(startDate);
    const endTimeLabel = this.formatTimeLabel(endDate);

    const period: ReportPeriod = {
      startDate,
      endDate,
      type: "daily",
      startTimeLabel,
      endTimeLabel,
      label: `Daily Report - ${this.formatDateLabel(startDate)} (${startTimeLabel} – ${endTimeLabel})`,
    };

    return this.generateReport(period);
  }

  /**
   * Generate weekly report for previous week (Monday–Sunday) in Asia/Karachi.
   * Monday 9 AM cron → previous Mon–Sun PKT (not server-local week).
   */
  async generateWeeklyReport(): Promise<DonationReportData> {
    const today = this.getDatePartsInTimeZone(new Date());
    // Noon UTC on PKT Y/M/D → same calendar day; getUTCDay = weekday of that day
    const dayOfWeek = new Date(
      Date.UTC(today.year, today.month - 1, today.day, 12, 0, 0),
    ).getUTCDay();

    let daysToPreviousMonday: number;
    if (dayOfWeek === 0) {
      daysToPreviousMonday = 6;
    } else if (dayOfWeek === 1) {
      daysToPreviousMonday = 7;
    } else {
      daysToPreviousMonday = dayOfWeek - 1 + 7; // previous week's Monday
    }

    const monCursor = new Date(
      Date.UTC(today.year, today.month - 1, today.day, 12, 0, 0),
    );
    monCursor.setUTCDate(monCursor.getUTCDate() - daysToPreviousMonday);
    const monY = monCursor.getUTCFullYear();
    const monM = monCursor.getUTCMonth() + 1;
    const monD = monCursor.getUTCDate();

    const sunCursor = new Date(Date.UTC(monY, monM - 1, monD, 12, 0, 0));
    sunCursor.setUTCDate(sunCursor.getUTCDate() + 6);
    const sunY = sunCursor.getUTCFullYear();
    const sunM = sunCursor.getUTCMonth() + 1;
    const sunD = sunCursor.getUTCDate();

    const previousMonday = this.karachiWallToUtcDate(monY, monM, monD, 0, 0, 0, 0);
    const previousSunday = this.karachiWallToUtcDate(
      sunY,
      sunM,
      sunD,
      23,
      59,
      59,
      999,
    );

    const startTimeLabel = this.formatTimeLabel(previousMonday);
    const endTimeLabel = this.formatTimeLabel(previousSunday);

    const period: ReportPeriod = {
      startDate: previousMonday,
      endDate: previousSunday,
      type: "weekly",
      startTimeLabel,
      endTimeLabel,
      label: `Weekly Report - ${previousMonday.toLocaleDateString("en-US", {
        timeZone: this.REPORT_TIMEZONE,
        month: "short",
        day: "numeric",
      })} ${startTimeLabel} to ${previousSunday.toLocaleDateString("en-US", {
        timeZone: this.REPORT_TIMEZONE,
        month: "short",
        day: "numeric",
        year: "numeric",
      })} ${endTimeLabel}`,
    };

    return this.generateReport(period);
  }

  /**
   * Generate monthly report for previous calendar month in Asia/Karachi.
   */
  async generateMonthlyReport(): Promise<DonationReportData> {
    const today = this.getDatePartsInTimeZone(new Date());
    const cursor = new Date(Date.UTC(today.year, today.month - 1, 1, 12, 0, 0));
    cursor.setUTCMonth(cursor.getUTCMonth() - 1);
    const prevY = cursor.getUTCFullYear();
    const prevM = cursor.getUTCMonth() + 1;
    const lastDay = new Date(Date.UTC(prevY, prevM, 0)).getUTCDate();

    const firstDayOfPreviousMonth = this.karachiWallToUtcDate(
      prevY,
      prevM,
      1,
      0,
      0,
      0,
      0,
    );
    const lastDayOfPreviousMonth = this.karachiWallToUtcDate(
      prevY,
      prevM,
      lastDay,
      23,
      59,
      59,
      999,
    );

    const startTimeLabel = this.formatTimeLabel(firstDayOfPreviousMonth);
    const endTimeLabel = this.formatTimeLabel(lastDayOfPreviousMonth);

    const period: ReportPeriod = {
      startDate: firstDayOfPreviousMonth,
      endDate: lastDayOfPreviousMonth,
      type: "monthly",
      startTimeLabel,
      endTimeLabel,
      label: `Monthly Report - ${firstDayOfPreviousMonth.toLocaleDateString(
        "en-US",
        {
          timeZone: this.REPORT_TIMEZONE,
          month: "long",
          year: "numeric",
        },
      )} (${startTimeLabel} – ${endTimeLabel})`,
    };

    return this.generateReport(period);
  }

  /**
   * Generate report for custom date range
   */
  async generateCustomReport(
    startDate: Date,
    endDate: Date,
    type: "daily" | "weekly" | "monthly" = "daily",
  ): Promise<DonationReportData> {
    const startTimeLabel = this.formatTimeLabel(startDate);
    const endTimeLabel = this.formatTimeLabel(endDate);
    const period: ReportPeriod = {
      startDate,
      endDate,
      type,
      startTimeLabel,
      endTimeLabel,
      label: `Custom Report - ${startDate.toLocaleDateString()} ${startTimeLabel} to ${endDate.toLocaleDateString()} ${endTimeLabel}`,
    };

    return this.generateReport(period);
  }

  /**
   * Core method to generate report data
   */
  private async generateReport(
    period: ReportPeriod,
  ): Promise<DonationReportData> {
    try {
      this.logger.log(`Generating ${period.type} report for ${period.label}`);

      // YYYY-MM-DD in Asia/Karachi (not server local TZ)
      const startDateStr = this.formatDateForQuery(period.startDate);
      const endDateStr = this.formatDateForQuery(period.endDate);

      // Business `date` OR Asia/Karachi day of created_at (covers UTC CURRENT_DATE stamp slip)
      const baseQuery = this.donationRepository
        .createQueryBuilder("donation")
        .where(
          sqlDateOrCreatedAtBetweenPktDays("donation", "startDate", "endDate"),
          { startDate: startDateStr, endDate: endDateStr },
        );

      // Get all donations in period
      const allDonations = await baseQuery.getMany();

      // Initialize summary
      const summary = {
        totalReceived: {
          count: 0,
          amount: 0,
          byType: this.emptyByType(),
        },
        totalPending: {
          count: 0,
          amount: 0,
          byType: this.emptyByType(),
        },
        totalFailed: {
          count: 0,
          amount: 0,
          byType: this.emptyByType(),
        },
      };

      const byChannel: ChannelBreakdown = {
        online: this.emptyOnlineChannelBucket(),
        offline: this.emptyChannelBucket(),
        recurring: this.emptyChannelBucket(),
        inKind: this.emptyChannelBucket(),
      };

      const pendingByChannel = this.emptyPendingByChannel();
      const failedByChannel = this.emptyFailedByChannel();

      const donationBox: DonationBoxBreakdown = {
        completed: { count: 0, amount: 0 },
        pending: { count: 0, amount: 0 },
      };

      // Initialize project data
      const projectData = new Map<string, any>();

      // Process each donation (online / offline / in-kind)
      for (const donation of allDonations) {
        // Handle null/undefined amounts properly (0 is a valid amount)
        const amount = donation.amount ?? 0;
        // Handle status with proper null checking
        const status = (donation.status || "pending").toLowerCase();
        const donationType = this.getDonationType(donation.donation_type);
        // Priority: project_name (contains ID) > project_id > 'other'
        // User specified that IDs are stored in project_name column
        const projectId =
          donation.project_name || donation.project_id || "other";
        const projectName = this.getProjectName(projectId);
        const channelKey: keyof ChannelBreakdown = this.isInKindDonation(
          donation,
        )
          ? "inKind"
          : this.isOnlineDonation(donation)
            ? "online"
            : "offline";

        // Initialize project if not exists
        if (!projectData.has(projectId)) {
          projectData.set(projectId, {
            projectId,
            projectName,
            received: { count: 0, amount: 0 },
            pending: { count: 0, amount: 0 },
            failed: { count: 0, amount: 0 },
            byType: this.emptyByType(),
          });
        }

        const project = projectData.get(projectId);

        // Update summary and project data based on status
        if (status === "completed") {
          this.bumpSummaryReceived(summary, amount, donationType);
          this.bumpChannel(byChannel[channelKey], amount, donationType);
          if (channelKey === "online") {
            this.bumpCountAmount(
              byChannel.online.gateways[this.getOnlineGateway(donation)],
              amount,
            );
          }

          project.received.count++;
          project.received.amount += amount;
          project.byType[donationType].count++;
          project.byType[donationType].amount += amount;
        } else if (status === "pending" || status === "registered") {
          this.bumpSummaryPending(summary, amount, donationType);

          if (channelKey === "online") {
            this.bumpCountAmount(pendingByChannel.online, amount);
            this.bumpCountAmount(
              pendingByChannel.online.gateways[this.getOnlineGateway(donation)],
              amount,
            );
          } else if (channelKey === "offline") {
            this.bumpCountAmount(pendingByChannel.offline, amount);
          } else if (channelKey === "inKind") {
            this.bumpCountAmount(pendingByChannel.inKind, amount);
          } else {
            this.bumpCountAmount(pendingByChannel.other, amount);
          }

          project.pending.count++;
          project.pending.amount += amount;
          project.byType[donationType].count++;
          project.byType[donationType].amount += amount;
        } else if (status === "failed") {
          summary.totalFailed.count++;
          summary.totalFailed.amount += amount;
          summary.totalFailed.byType[donationType].count++;
          summary.totalFailed.byType[donationType].amount += amount;

          if (channelKey === "online") {
            this.bumpCountAmount(failedByChannel.online, amount);
            this.bumpCountAmount(
              failedByChannel.online.gateways[this.getOnlineGateway(donation)],
              amount,
            );
          } else if (channelKey === "offline") {
            this.bumpCountAmount(failedByChannel.offline, amount);
          }

          project.failed.count++;
          project.failed.amount += amount;
          project.byType[donationType].count++;
          project.byType[donationType].amount += amount;
        }
        // Note: Other statuses (cancelled, etc.) are not counted in any category
      }

      // Paid recurring installments — channel + included in summary Received
      const paidInstallments = await this.recurringDonationRepository
        .createQueryBuilder("inst")
        .where("inst.record_type = :installmentType", {
          installmentType: "installment",
        })
        .andWhere("inst.is_archived = false")
        .andWhere(
          "LOWER(COALESCE(inst.status, '')) IN (:...paidStatuses)",
          { paidStatuses: ["completed", "paid", "success"] },
        )
        .andWhere(
          `${sqlUtcTimestampCoalesceAsPktDate(["inst.paid_at", "inst.created_at"])} BETWEEN :startDate AND :endDate`,
          { startDate: startDateStr, endDate: endDateStr },
        )
        .getMany();

      for (const inst of paidInstallments) {
        const amount = inst.amount ?? 0;
        const donationType = this.getDonationType(inst.donation_type);
        this.bumpChannel(byChannel.recurring, amount, donationType);
        this.bumpSummaryReceived(summary, amount, donationType);
      }

      // Pending recurring installments in the same window
      const pendingInstallments = await this.recurringDonationRepository
        .createQueryBuilder("inst")
        .where("inst.record_type = :installmentTypePending", {
          installmentTypePending: "installment",
        })
        .andWhere("inst.is_archived = false")
        .andWhere("LOWER(COALESCE(inst.status, '')) = :pendingStatus", {
          pendingStatus: "pending",
        })
        .andWhere(
          `${sqlUtcTimestampCoalesceAsPktDate(["inst.paid_at", "inst.created_at"])} BETWEEN :startDate AND :endDate`,
          { startDate: startDateStr, endDate: endDateStr },
        )
        .getMany();

      for (const inst of pendingInstallments) {
        const amount = inst.amount ?? 0;
        const donationType = this.getDonationType(inst.donation_type);
        this.bumpCountAmount(pendingByChannel.recurring, amount);
        this.bumpSummaryPending(summary, amount, donationType);
      }

      // Failed recurring installments in the same window
      const failedInstallments = await this.recurringDonationRepository
        .createQueryBuilder("inst")
        .where("inst.record_type = :installmentTypeFailed", {
          installmentTypeFailed: "installment",
        })
        .andWhere("inst.is_archived = false")
        .andWhere("LOWER(COALESCE(inst.status, '')) = :failedStatus", {
          failedStatus: "failed",
        })
        .andWhere(
          `${sqlUtcTimestampCoalesceAsPktDate(["inst.paid_at", "inst.created_at"])} BETWEEN :startDate AND :endDate`,
          { startDate: startDateStr, endDate: endDateStr },
        )
        .getMany();

      for (const inst of failedInstallments) {
        const amount = inst.amount ?? 0;
        const donationType = this.getDonationType(inst.donation_type);
        this.bumpCountAmount(failedByChannel.recurring, amount);
        summary.totalFailed.count++;
        summary.totalFailed.amount += amount;
        summary.totalFailed.byType[donationType].count++;
        summary.totalFailed.byType[donationType].amount += amount;
      }

      // Donation box collections — completed (verified/deposited) + pending
      const boxCollections = await this.donationBoxDonationRepository
        .createQueryBuilder("box")
        .where("box.is_archived = false")
        .andWhere("box.collection_date BETWEEN :startDate AND :endDate", {
          startDate: startDateStr,
          endDate: endDateStr,
        })
        .andWhere("box.status NOT IN (:...excludedBoxStatuses)", {
          excludedBoxStatuses: [
            CollectionStatus.CANCELLED,
            CollectionStatus.REJECTED,
          ],
        })
        .getMany();

      for (const collection of boxCollections) {
        const amount = Number(collection.collection_amount) || 0;
        const status = String(collection.status || "").toLowerCase();
        if (
          status === CollectionStatus.VERIFIED ||
          status === CollectionStatus.DEPOSITED
        ) {
          donationBox.completed.count++;
          donationBox.completed.amount += amount;
          this.bumpSummaryReceived(summary, amount, "general");
        } else if (status === CollectionStatus.PENDING) {
          donationBox.pending.count++;
          donationBox.pending.amount += amount;
          this.bumpCountAmount(pendingByChannel.other, amount);
          this.bumpSummaryPending(summary, amount, "general");
        }
      }

      // Convert project map to array and sort by project name
      const byProject = Array.from(projectData.values()).sort((a, b) =>
        a.projectName.localeCompare(b.projectName),
      );

      const startTimeLabel =
        period.startTimeLabel || this.formatTimeLabel(period.startDate);
      const endTimeLabel =
        period.endTimeLabel || this.formatTimeLabel(period.endDate);

      const reportData: DonationReportData = {
        period: {
          type: period.type,
          startDate: period.startDate,
          endDate: period.endDate,
          startTimeLabel,
          endTimeLabel,
          label: period.label,
        },
        summary,
        byChannel,
        pendingByChannel,
        failedByChannel,
        donationBox,
        byProject,
      };

      this.logger.log(
        `Report generated successfully: ${summary.totalReceived.count} received, ${summary.totalPending.count} pending, ${summary.totalFailed.count} failed | online=${byChannel.online.amount} (payfast=${byChannel.online.gateways.payfast.amount} alfalah=${byChannel.online.gateways.alfalah.amount} other=${byChannel.online.gateways.other.amount}) offline=${byChannel.offline.amount} recurring=${byChannel.recurring.amount} inKind=${byChannel.inKind.amount} | pending online=${pendingByChannel.online.amount} offline=${pendingByChannel.offline.amount} recurring=${pendingByChannel.recurring.amount} | failed online=${failedByChannel.online.amount} offline=${failedByChannel.offline.amount} recurring=${failedByChannel.recurring.amount} boxCompleted=${donationBox.completed.amount} boxPending=${donationBox.pending.amount}`,
      );

      return reportData;
    } catch (error: any) {
      this.logger.error(
        `Failed to generate report: ${error.message}`,
        error.stack,
      );
      throw error;
    }
  }

  /**
   * Send report via email
   * Supports single email (string) or multiple emails (string[])
   */
  async sendReportEmail(
    reportData: DonationReportData,
    recipientEmail?: string | string[],
  ): Promise<boolean> {
    try {
      const defaultEmails = this.getDefaultEmails();

      // Normalize to array: if string, convert to array; if array, use as-is; if undefined, use default
      let recipients: string[];
      if (!recipientEmail) {
        recipients = defaultEmails;
      } else if (Array.isArray(recipientEmail)) {
        recipients = recipientEmail.length > 0 ? recipientEmail : defaultEmails;
      } else {
        recipients = [recipientEmail];
      }

      // Filter out any empty or invalid emails
      const validRecipients = recipients.filter(
        (email) => email && typeof email === "string" && email.includes("@"),
      );

      if (validRecipients.length === 0) {
        this.logger.warn(
          "No valid email recipients provided, using default emails",
        );
        validRecipients.push(...defaultEmails);
      }

      const recipientsList = validRecipients.join(", ");
      this.logger.log(
        `Sending ${reportData.period.type} report email to ${validRecipients.length} recipient(s): ${recipientsList}`,
      );

      // Generate HTML email
      const htmlContent = this.generateReportEmailHtml(reportData);
      const textContent = this.generateReportEmailText(reportData);

      // Ensure validRecipients is a proper array (not stringified)
      const emailRecipients: string[] = Array.isArray(validRecipients)
        ? [...validRecipients] // Create a new array copy
        : [validRecipients as string];

      // Use email service to send (pass array of recipients)
      const emailSent = await this.emailService.sendReportEmail({
        to: emailRecipients,
        subject: `Donations ${reportData.period.type.charAt(0).toUpperCase() + reportData.period.type.slice(1)} Report - ${reportData.period.label}`,
        html: htmlContent,
        text: textContent,
      });

      if (emailSent) {
        this.logger.log(
          `Report email sent successfully to ${emailRecipients.length} recipient(s): ${recipientsList}`,
        );
      } else {
        this.logger.warn(`Failed to send report email to ${recipientsList}`);
      }

      return emailSent;
    } catch (error: any) {
      this.logger.error(
        `Failed to send report email: ${error.message}`,
        error.stack,
      );
      return false;
    }
  }

  /**
   * Generate and send daily report
   * Supports single email (string) or multiple emails (string[])
   */
  async generateAndSendDailyReport(
    recipientEmail?: string | string[],
  ): Promise<boolean> {
    try {
      const reportData = await this.generateDailyReport();
      return await this.sendReportEmail(reportData, recipientEmail);
    } catch (error: any) {
      this.logger.error(
        `Failed to generate and send daily report: ${error.message}`,
      );
      return false;
    }
  }

  /**
   * Generate and send weekly report
   * Supports single email (string) or multiple emails (string[])
   */
  async generateAndSendWeeklyReport(
    recipientEmail?: string | string[],
  ): Promise<boolean> {
    try {
      const reportData = await this.generateWeeklyReport();
      return await this.sendReportEmail(reportData, recipientEmail);
    } catch (error: any) {
      this.logger.error(
        `Failed to generate and send weekly report: ${error.message}`,
      );
      return false;
    }
  }

  /**
   * Generate and send monthly report
   * Supports single email (string) or multiple emails (string[])
   */
  async generateAndSendMonthlyReport(
    recipientEmail?: string | string[],
  ): Promise<boolean> {
    try {
      const reportData = await this.generateMonthlyReport();
      return await this.sendReportEmail(reportData, recipientEmail);
    } catch (error: any) {
      this.logger.error(
        `Failed to generate and send monthly report: ${error.message}`,
      );
      return false;
    }
  }

  /**
   * Helper: Get donation type category
   */
  private getDonationType(
    type: string | null | undefined,
  ): "zakat" | "sadqa" | "general" {
    if (!type) return "general";
    const lowerType = type.toLowerCase();
    if (lowerType === "zakat") return "zakat";
    if (lowerType === "sadqa" || lowerType === "sadaqah") return "sadqa";
    return "general";
  }

  /**
   * Helper: Get project name from ID
   */
  private getProjectName(projectId: string): string {
    const project = this.PROJECTS.find((p) => p.id === projectId);
    return project ? project.title : projectId;
  }

  /**
   * Generate HTML email content
   */
  private hasAmount(bucket: CountAmount): boolean {
    return (Number(bucket?.amount) || 0) > 0 || (Number(bucket?.count) || 0) > 0;
  }

  private renderMetricCard(opts: {
    title: string;
    amount: number;
    countLabel: string;
    borderColor: string;
    amountColor: string;
  }): string {
    return `
      <td style="background-color: #ffffff; padding: 20px; border-radius: 8px; border-left: 4px solid ${opts.borderColor}; box-shadow: 0 2px 4px rgba(0,0,0,0.1); vertical-align: top;">
        <h3 style="margin: 0 0 12px 0; font-size: 16px; font-weight: 600;">${opts.title}</h3>
        <div style="font-size: 22px; font-weight: bold; color: ${opts.amountColor}; margin: 8px 0;">${new Intl.NumberFormat(
          "en-PK",
          { style: "currency", currency: "PKR", minimumFractionDigits: 0 },
        ).format(opts.amount)}</div>
        <div style="font-size: 14px; color: #666; margin-top: 8px;">${opts.countLabel}</div>
      </td>`;
  }

  /** Smaller nested card for payment-method sub-highlights under Online. */
  private renderSubMetricCard(opts: {
    title: string;
    amount: number;
    countLabel: string;
    borderColor: string;
    amountColor: string;
  }): string {
    return `
      <td style="background-color: #f8fafc; padding: 14px 16px; border-radius: 6px; border: 1px solid #e8eef5; border-left: 3px solid ${opts.borderColor}; vertical-align: top;">
        <h4 style="margin: 0 0 8px 0; font-size: 13px; font-weight: 600; color: #445;">${opts.title}</h4>
        <div style="font-size: 17px; font-weight: bold; color: ${opts.amountColor}; margin: 4px 0;">${new Intl.NumberFormat(
          "en-PK",
          { style: "currency", currency: "PKR", minimumFractionDigits: 0 },
        ).format(opts.amount)}</div>
        <div style="font-size: 12px; color: #777; margin-top: 4px;">${opts.countLabel}</div>
      </td>`;
  }

  /** Email-friendly card rows (3 per row for readability). */
  private renderMetricCardRows(cards: string[], perRow = 3): string {
    if (!cards.length) return "";
    const rows: string[] = [];
    for (let i = 0; i < cards.length; i += perRow) {
      rows.push(`<tr>${cards.slice(i, i + perRow).join("")}</tr>`);
    }
    return rows.join("");
  }

  private generateReportEmailHtml(reportData: DonationReportData): string {
    const {
      period,
      summary,
      byProject,
      byChannel,
      pendingByChannel,
      failedByChannel,
      donationBox,
    } = reportData;

    const formatCurrency = (amount: number) => {
      return new Intl.NumberFormat("en-PK", {
        style: "currency",
        currency: "PKR",
        minimumFractionDigits: 0,
      }).format(amount);
    };

    const summaryCards: string[] = [];
    if (this.hasAmount(summary.totalReceived)) {
      summaryCards.push(
        this.renderMetricCard({
          title: "✅ Received (Completed)",
          amount: summary.totalReceived.amount,
          countLabel: `${summary.totalReceived.count} entries`,
          borderColor: "#28a745",
          amountColor: "#28a745",
        }),
      );
    }
    if (this.hasAmount(summary.totalPending)) {
      summaryCards.push(
        this.renderMetricCard({
          title: "⏳ Pending",
          amount: summary.totalPending.amount,
          countLabel: `${summary.totalPending.count} entries`,
          borderColor: "#ffc107",
          amountColor: "#ffc107",
        }),
      );
    }
    if (this.hasAmount(summary.totalFailed)) {
      summaryCards.push(
        this.renderMetricCard({
          title: "❌ Failed",
          amount: summary.totalFailed.amount,
          countLabel: `${summary.totalFailed.count} donations`,
          borderColor: "#dc3545",
          amountColor: "#dc3545",
        }),
      );
    }

    const summarySection =
      summaryCards.length > 0
        ? `
            <div class="section">
              <h2>Summary</h2>
              <p style="margin: 0 0 12px 0; font-size: 13px; color: #666;">Received includes completed donations, paid recurring installments, verified/deposited donation-box collections, and completed in-kind.</p>
              <table class="summary-grid" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: separate; border-spacing: 15px;">
                <tr>${summaryCards.join("")}</tr>
              </table>
            </div>`
        : "";

    // By Channel: Online / Offline / Recurring are top-level.
    // Payfast / Alfalah are nested sub-highlights under Online only.
    const onlineTotalCards = [
      this.renderMetricCard({
        title: "✅ Online Completed",
        amount: byChannel.online.amount,
        countLabel: `${byChannel.online.count} completed`,
        borderColor: "#17a2b8",
        amountColor: "#17a2b8",
      }),
      this.renderMetricCard({
        title: "⏳ Online Pending",
        amount: pendingByChannel.online.amount,
        countLabel: `${pendingByChannel.online.count} pending`,
        borderColor: "#ffc107",
        amountColor: "#d39e00",
      }),
      this.renderMetricCard({
        title: "❌ Online Failed",
        amount: failedByChannel.online.amount,
        countLabel: `${failedByChannel.online.count} failed`,
        borderColor: "#dc3545",
        amountColor: "#dc3545",
      }),
    ];

    const onlineMethodCards = [
      this.renderSubMetricCard({
        title: "Payfast Completed",
        amount: byChannel.online.gateways.payfast.amount,
        countLabel: `${byChannel.online.gateways.payfast.count} completed`,
        borderColor: "#0d6efd",
        amountColor: "#0d6efd",
      }),
      this.renderSubMetricCard({
        title: "Payfast Pending",
        amount: pendingByChannel.online.gateways.payfast.amount,
        countLabel: `${pendingByChannel.online.gateways.payfast.count} pending`,
        borderColor: "#0d6efd",
        amountColor: "#0d6efd",
      }),
      this.renderSubMetricCard({
        title: "Alfalah Completed",
        amount: byChannel.online.gateways.alfalah.amount,
        countLabel: `${byChannel.online.gateways.alfalah.count} completed`,
        borderColor: "#198754",
        amountColor: "#198754",
      }),
      this.renderSubMetricCard({
        title: "Alfalah Pending",
        amount: pendingByChannel.online.gateways.alfalah.amount,
        countLabel: `${pendingByChannel.online.gateways.alfalah.count} pending`,
        borderColor: "#198754",
        amountColor: "#198754",
      }),
      this.renderSubMetricCard({
        title: "Other Methods Completed",
        amount: byChannel.online.gateways.other.amount,
        countLabel: `${byChannel.online.gateways.other.count} completed`,
        borderColor: "#6610f2",
        amountColor: "#6610f2",
      }),
      this.renderSubMetricCard({
        title: "Other Methods Pending",
        amount: pendingByChannel.online.gateways.other.amount,
        countLabel: `${pendingByChannel.online.gateways.other.count} pending`,
        borderColor: "#6610f2",
        amountColor: "#6610f2",
      }),
    ];

    const offlineCards = [
      this.renderMetricCard({
        title: "✅ Offline Completed",
        amount: byChannel.offline.amount,
        countLabel: `${byChannel.offline.count} completed`,
        borderColor: "#6f42c1",
        amountColor: "#6f42c1",
      }),
      this.renderMetricCard({
        title: "⏳ Offline Pending",
        amount: pendingByChannel.offline.amount,
        countLabel: `${pendingByChannel.offline.count} pending`,
        borderColor: "#ffc107",
        amountColor: "#d39e00",
      }),
      this.renderMetricCard({
        title: "❌ Offline Failed",
        amount: failedByChannel.offline.amount,
        countLabel: `${failedByChannel.offline.count} failed`,
        borderColor: "#dc3545",
        amountColor: "#dc3545",
      }),
    ];

    const recurringCards = [
      this.renderMetricCard({
        title: "✅ Recurring Completed",
        amount: byChannel.recurring.amount,
        countLabel: `${byChannel.recurring.count} paid installments`,
        borderColor: "#fd7e14",
        amountColor: "#fd7e14",
      }),
      this.renderMetricCard({
        title: "⏳ Recurring Pending",
        amount: pendingByChannel.recurring.amount,
        countLabel: `${pendingByChannel.recurring.count} installments`,
        borderColor: "#ffc107",
        amountColor: "#d39e00",
      }),
      this.renderMetricCard({
        title: "❌ Recurring Failed",
        amount: failedByChannel.recurring.amount,
        countLabel: `${failedByChannel.recurring.count} installments`,
        borderColor: "#dc3545",
        amountColor: "#dc3545",
      }),
    ];

    const channelSection = `
            <div class="section">
              <h2>By Channel</h2>

              <h3 style="margin: 8px 0 4px 0; color: #17a2b8;">🌐 Online</h3>
              <table class="summary-grid" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: separate; border-spacing: 15px;">
                ${this.renderMetricCardRows(onlineTotalCards)}
              </table>
              <div style="margin: 4px 0 0 12px; padding: 12px 12px 4px 12px; background-color: #f3f8fb; border-radius: 8px; border-left: 3px solid #17a2b8;">
                <p style="margin: 0 0 4px 4px; font-size: 12px; font-weight: 600; color: #5a7a88; text-transform: uppercase; letter-spacing: 0.03em;">Payment methods (within Online)</p>
                <table class="summary-grid" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: separate; border-spacing: 10px;">
                  ${this.renderMetricCardRows(onlineMethodCards)}
                </table>
              </div>

              <h3 style="margin: 24px 0 4px 0; color: #6f42c1;">🏢 Offline</h3>
              <table class="summary-grid" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: separate; border-spacing: 15px;">
                ${this.renderMetricCardRows(offlineCards)}
              </table>

              <h3 style="margin: 24px 0 4px 0; color: #fd7e14;">🔄 Recurring</h3>
              <table class="summary-grid" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: separate; border-spacing: 15px;">
                ${this.renderMetricCardRows(recurringCards)}
              </table>
            </div>`;

    const boxCards: string[] = [];
    if (this.hasAmount(donationBox.completed)) {
      boxCards.push(
        this.renderMetricCard({
          title: "✅ Completed (Verified / Deposited)",
          amount: donationBox.completed.amount,
          countLabel: `${donationBox.completed.count} collections`,
          borderColor: "#28a745",
          amountColor: "#28a745",
        }),
      );
    }
    if (this.hasAmount(donationBox.pending)) {
      boxCards.push(
        this.renderMetricCard({
          title: "⏳ Pending",
          amount: donationBox.pending.amount,
          countLabel: `${donationBox.pending.count} collections`,
          borderColor: "#ffc107",
          amountColor: "#ffc107",
        }),
      );
    }

    const donationBoxSection =
      boxCards.length > 0
        ? `
            <div class="section">
              <h2>Donation Box Collections</h2>
              <table class="summary-grid" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: separate; border-spacing: 15px;">
                <tr>${boxCards.join("")}</tr>
              </table>
            </div>`
        : "";

    const typeHasData = (key: keyof ByDonationType) =>
      summary.totalReceived.byType[key].amount > 0 ||
      summary.totalReceived.byType[key].count > 0 ||
      summary.totalPending.byType[key].amount > 0 ||
      summary.totalPending.byType[key].count > 0 ||
      summary.totalFailed.byType[key].amount > 0 ||
      summary.totalFailed.byType[key].count > 0;

    const typeCards: string[] = [];
    const typeMeta: Array<{
      key: keyof ByDonationType;
      label: string;
      color: string;
    }> = [
      { key: "zakat", label: "Zakat", color: "#17a2b8" },
      { key: "sadqa", label: "Sadqa", color: "#6f42c1" },
      { key: "general", label: "General", color: "#fd7e14" },
    ];
    for (const meta of typeMeta) {
      if (!typeHasData(meta.key)) continue;
      typeCards.push(`
        <td style="background-color: #ffffff; padding: 20px; border-radius: 8px; border-left: 4px solid ${meta.color}; box-shadow: 0 2px 4px rgba(0,0,0,0.1); vertical-align: top;">
          <strong style="display: block; margin-bottom: 12px; font-size: 18px; color: #2c5aa0; font-weight: 600;">${meta.label}</strong>
          <div style="font-size: 14px; line-height: 1.8; color: #333;">
            <div><span style="font-weight: 600; color: #555;">Received:</span> ${formatCurrency(summary.totalReceived.byType[meta.key].amount)} (${summary.totalReceived.byType[meta.key].count})</div>
            <div><span style="font-weight: 600; color: #555;">Pending:</span> ${formatCurrency(summary.totalPending.byType[meta.key].amount)} (${summary.totalPending.byType[meta.key].count})</div>
            <div><span style="font-weight: 600; color: #555;">Failed:</span> ${formatCurrency(summary.totalFailed.byType[meta.key].amount)} (${summary.totalFailed.byType[meta.key].count})</div>
          </div>
        </td>`);
    }

    const typeSection =
      typeCards.length > 0
        ? `
            <div class="section">
              <h2>By Donation Type</h2>
              <table class="type-breakdown" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: separate; border-spacing: 15px;">
                <tr>${typeCards.join("")}</tr>
              </table>
            </div>`
        : "";

    const projectsWithData = byProject.filter(
      (p) =>
        p.received.amount > 0 ||
        p.pending.amount > 0 ||
        p.failed.amount > 0 ||
        p.received.count > 0 ||
        p.pending.count > 0 ||
        p.failed.count > 0,
    );

    const programsSection =
      projectsWithData.length > 0
        ? `
            <div class="section">
              <h2>By Programs</h2>
              <table>
                <thead>
                  <tr>
                    <th>Project</th>
                    <th>Received</th>
                    <th>Pending</th>
                    <th>Failed</th>
                    <th>Total</th>
                  </tr>
                </thead>
                <tbody>
                  ${projectsWithData
                    .map(
                      (project) => `
                    <tr>
                      <td><strong>${project.projectName}</strong></td>
                      <td>${formatCurrency(project.received.amount)}<br><small>(${project.received.count})</small></td>
                      <td>${formatCurrency(project.pending.amount)}<br><small>(${project.pending.count})</small></td>
                      <td>${formatCurrency(project.failed.amount)}<br><small>(${project.failed.count})</small></td>
                      <td><strong>${formatCurrency(project.received.amount + project.pending.amount + project.failed.amount)}</strong></td>
                    </tr>
                  `,
                    )
                    .join("")}
                </tbody>
              </table>
            </div>`
        : "";

    return `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Donations Report</title>
        <style>
          body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; margin: 0; padding: 0; }
          .container { max-width: 900px; margin: 0 auto; padding: 20px; }
          .header { background-color: #2c5aa0; color: white; padding: 20px; text-align: center; border-radius: 5px 5px 0 0; }
          .content { padding: 20px; background-color: #f9f9f9; }
          .section { background-color: white; padding: 20px; margin: 20px 0; border-radius: 5px; box-shadow: 0 2px 4px rgba(0,0,0,0.1); }
          .section h2 { color: #2c5aa0; margin-top: 0; }
          .summary-grid, .type-breakdown { width: 100%; margin: 20px 0; border-collapse: separate; border-spacing: 15px; }
          .summary-grid td, .type-breakdown td { vertical-align: top; }
          table { width: 100%; border-collapse: collapse; margin: 20px 0; }
          table th, table td { padding: 12px; text-align: left; border-bottom: 1px solid #ddd; }
          table th { background-color: #2c5aa0; color: white; }
          .footer { text-align: center; padding: 20px; font-size: 12px; color: #666; }
          @media only screen and (max-width: 600px) {
            .summary-grid td, .type-breakdown td { display: block !important; width: 100% !important; margin-bottom: 15px !important; }
          }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <h1>📊 Donations Report</h1>
            <p>${period.label}</p>
            <p style="margin: 8px 0 0 0; font-size: 14px; opacity: 0.95;">Window: ${period.startTimeLabel} – ${period.endTimeLabel}</p>
          </div>
          <div class="content">
            ${summarySection}
            ${channelSection}
            ${donationBoxSection}
            ${typeSection}
            ${programsSection}
          </div>
          <div class="footer">
            <p>This is an automated report generated by MTJ Foundation ERP System.</p>
            <p>&copy; ${new Date().getFullYear()} MTJ Foundation. All rights reserved.</p>
          </div>
        </div>
      </body>
      </html>
    `;
  }

  /**
   * Generate text email content
   */
  private generateReportEmailText(reportData: DonationReportData): string {
    const {
      period,
      summary,
      byProject,
      byChannel,
      pendingByChannel,
      failedByChannel,
      donationBox,
    } = reportData;

    const formatCurrency = (amount: number) => {
      return new Intl.NumberFormat("en-PK", {
        style: "currency",
        currency: "PKR",
        minimumFractionDigits: 0,
      }).format(amount);
    };

    let text = `DONATIONS REPORT\n`;
    text += `${period.label}\n`;
    text += `Window: ${period.startTimeLabel} – ${period.endTimeLabel}\n`;
    text += `\n${"=".repeat(50)}\n\n`;

    text += `SUMMARY (includes recurring + donation box + in-kind)\n`;
    text += `--------\n`;
    if (this.hasAmount(summary.totalReceived)) {
      text += `Received: ${formatCurrency(summary.totalReceived.amount)} (${summary.totalReceived.count} entries)\n`;
    }
    if (this.hasAmount(summary.totalPending)) {
      text += `Pending: ${formatCurrency(summary.totalPending.amount)} (${summary.totalPending.count} entries)\n`;
    }
    if (this.hasAmount(summary.totalFailed)) {
      text += `Failed: ${formatCurrency(summary.totalFailed.amount)} (${summary.totalFailed.count} donations)\n`;
    }
    text += `\n`;

    text += `BY CHANNEL\n`;
    text += `----------\n`;
    text += `Online\n`;
    text += `  Completed: ${formatCurrency(byChannel.online.amount)} (${byChannel.online.count})\n`;
    text += `  Pending: ${formatCurrency(pendingByChannel.online.amount)} (${pendingByChannel.online.count})\n`;
    text += `  Failed: ${formatCurrency(failedByChannel.online.amount)} (${failedByChannel.online.count})\n`;
    text += `  Payment methods (within Online):\n`;
    text += `    Payfast Completed: ${formatCurrency(byChannel.online.gateways.payfast.amount)} (${byChannel.online.gateways.payfast.count})\n`;
    text += `    Payfast Pending: ${formatCurrency(pendingByChannel.online.gateways.payfast.amount)} (${pendingByChannel.online.gateways.payfast.count})\n`;
    text += `    Alfalah Completed: ${formatCurrency(byChannel.online.gateways.alfalah.amount)} (${byChannel.online.gateways.alfalah.count})\n`;
    text += `    Alfalah Pending: ${formatCurrency(pendingByChannel.online.gateways.alfalah.amount)} (${pendingByChannel.online.gateways.alfalah.count})\n`;
    text += `    Other Methods Completed: ${formatCurrency(byChannel.online.gateways.other.amount)} (${byChannel.online.gateways.other.count})\n`;
    text += `    Other Methods Pending: ${formatCurrency(pendingByChannel.online.gateways.other.amount)} (${pendingByChannel.online.gateways.other.count})\n`;
    text += `Offline\n`;
    text += `  Completed: ${formatCurrency(byChannel.offline.amount)} (${byChannel.offline.count})\n`;
    text += `  Pending: ${formatCurrency(pendingByChannel.offline.amount)} (${pendingByChannel.offline.count})\n`;
    text += `  Failed: ${formatCurrency(failedByChannel.offline.amount)} (${failedByChannel.offline.count})\n`;
    text += `Recurring\n`;
    text += `  Completed: ${formatCurrency(byChannel.recurring.amount)} (${byChannel.recurring.count})\n`;
    text += `  Pending: ${formatCurrency(pendingByChannel.recurring.amount)} (${pendingByChannel.recurring.count})\n`;
    text += `  Failed: ${formatCurrency(failedByChannel.recurring.amount)} (${failedByChannel.recurring.count})\n\n`;

    const boxLines: string[] = [];
    if (this.hasAmount(donationBox.completed)) {
      boxLines.push(
        `Completed (verified/deposited): ${formatCurrency(donationBox.completed.amount)} (${donationBox.completed.count})`,
      );
    }
    if (this.hasAmount(donationBox.pending)) {
      boxLines.push(
        `Pending: ${formatCurrency(donationBox.pending.amount)} (${donationBox.pending.count})`,
      );
    }
    if (boxLines.length) {
      text += `DONATION BOX COLLECTIONS\n`;
      text += `------------------------\n`;
      text += `${boxLines.join("\n")}\n\n`;
    }

    const typeKeys: Array<keyof ByDonationType> = ["zakat", "sadqa", "general"];
    const typeBlocks: string[] = [];
    for (const key of typeKeys) {
      const hasType =
        summary.totalReceived.byType[key].amount > 0 ||
        summary.totalReceived.byType[key].count > 0 ||
        summary.totalPending.byType[key].amount > 0 ||
        summary.totalPending.byType[key].count > 0 ||
        summary.totalFailed.byType[key].amount > 0 ||
        summary.totalFailed.byType[key].count > 0;
      if (!hasType) continue;
      const label = key.charAt(0).toUpperCase() + key.slice(1);
      typeBlocks.push(
        `${label}:\n` +
          `  Received: ${formatCurrency(summary.totalReceived.byType[key].amount)} (${summary.totalReceived.byType[key].count})\n` +
          `  Pending: ${formatCurrency(summary.totalPending.byType[key].amount)} (${summary.totalPending.byType[key].count})\n` +
          `  Failed: ${formatCurrency(summary.totalFailed.byType[key].amount)} (${summary.totalFailed.byType[key].count})\n`,
      );
    }
    if (typeBlocks.length) {
      text += `BY DONATION TYPE\n`;
      text += `----------------\n`;
      text += `${typeBlocks.join("\n")}\n`;
    }

    const projectsWithData = byProject.filter(
      (p) =>
        p.received.amount > 0 ||
        p.pending.amount > 0 ||
        p.failed.amount > 0 ||
        p.received.count > 0 ||
        p.pending.count > 0 ||
        p.failed.count > 0,
    );
    if (projectsWithData.length) {
      text += `BY PROJECT\n`;
      text += `----------\n`;
      projectsWithData.forEach((project) => {
        text += `${project.projectName}:\n`;
        text += `  Received: ${formatCurrency(project.received.amount)} (${project.received.count})\n`;
        text += `  Pending: ${formatCurrency(project.pending.amount)} (${project.pending.count})\n`;
        text += `  Failed: ${formatCurrency(project.failed.amount)} (${project.failed.count})\n`;
        text += `  Total: ${formatCurrency(project.received.amount + project.pending.amount + project.failed.amount)}\n\n`;
      });
    }

    text += `\n${"=".repeat(50)}\n`;
    text += `This is an automated report generated by MTJ Foundation ERP System.\n`;
    text += `© ${new Date().getFullYear()} MTJ Foundation. All rights reserved.\n`;

    return text;
  }
}
