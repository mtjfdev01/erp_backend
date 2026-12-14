import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Brackets, Repository } from "typeorm";
import { User, UserRole } from "./user.entity";
import { UsersService } from "./users.service";
import { PermissionsService } from "../permissions/permissions.service";
import { Task, TaskStatus } from "../tasks/entities/task.entity";
import { Donor } from "../dms/donor/entities/donor.entity";
import { Donation } from "../donations/entities/donation.entity";
import { DonorFollowup } from "../dms/donor_relationship/entities/donor-followup.entity";
import { DonorInteraction } from "../dms/donor_relationship/entities/donor-interaction.entity";
import { DonationBox } from "../dms/donation_box/entities/donation-box.entity";
import { DonationBoxDonation } from "../dms/donation_box/donation_box_donation/entities/donation_box_donation.entity";
import { OperationalQuery } from "../dms/operational_queries/entities/operational-query.entity";
import { OperationalQueryStatus } from "../dms/operational_queries/operational-query.constants";
import { WorkLog } from "../timesheets/entities/work-log.entity";
import { sqlPktToday } from "../utils/pakistan-time.util";

const COMPLETED_TASK_STATUSES = [
  TaskStatus.COMPLETED,
  TaskStatus.CLOSED,
];

const TERMINAL_TASK_STATUSES = [
  ...COMPLETED_TASK_STATUSES,
  TaskStatus.CANCELLED,
];

type CurrentUser = Pick<User, "id" | "role" | "department">;

@Injectable()
export class UserPerformanceService {
  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(Task)
    private readonly taskRepository: Repository<Task>,
    @InjectRepository(Donor)
    private readonly donorRepository: Repository<Donor>,
    @InjectRepository(Donation)
    private readonly donationRepository: Repository<Donation>,
    @InjectRepository(DonorFollowup)
    private readonly followupRepository: Repository<DonorFollowup>,
    @InjectRepository(DonorInteraction)
    private readonly interactionRepository: Repository<DonorInteraction>,
    @InjectRepository(DonationBox)
    private readonly donationBoxRepository: Repository<DonationBox>,
    @InjectRepository(DonationBoxDonation)
    private readonly boxDonationRepository: Repository<DonationBoxDonation>,
    @InjectRepository(OperationalQuery)
    private readonly operationalQueryRepository: Repository<OperationalQuery>,
    @InjectRepository(WorkLog)
    private readonly workLogRepository: Repository<WorkLog>,
    private readonly usersService: UsersService,
    private readonly permissionsService: PermissionsService,
  ) {}

  private getSixMonthWindowStart() {
    const d = new Date();
    d.setMonth(d.getMonth() - 5, 1);
    d.setHours(0, 0, 0, 0);
    return d;
  }

  private async assertCanView(targetUserId: number, viewer?: CurrentUser) {
    if (!viewer?.id) {
      throw new ForbiddenException("Authentication required");
    }
    if (Number(viewer.id) === Number(targetUserId)) return;

    if (viewer.role === UserRole.SUPER_ADMIN || viewer.role === UserRole.ADMIN) {
      return;
    }

    const canList = await this.permissionsService.hasPermission(
      viewer.id,
      "users.list_view",
    );
    if (canList) return;

    const report = await this.userRepository
      .createQueryBuilder("u")
      .where("u.id = :targetUserId", { targetUserId })
      .andWhere("u.is_archived = false")
      .andWhere(
        `(u.manager_id = :viewerId OR EXISTS (
          SELECT 1 FROM user_managers um
          WHERE um.user_id = u.id AND um.manager_id = :viewerId
        ))`,
        { viewerId: viewer.id },
      )
      .getOne();
    if (report) return;

    throw new ForbiddenException(
      "You can only view your own performance dashboard",
    );
  }

  private applyAssignedToUser(
    qb: ReturnType<Repository<Task>["createQueryBuilder"]>,
    userId: number,
  ) {
    qb.andWhere(
      new Brackets((sub) => {
        sub.where("task.assigned_user_ids @> ARRAY[:userId]::int[]", {
          userId,
        });
        sub.orWhere("task.assigned_users_meta @> :metaObj::jsonb", {
          metaObj: JSON.stringify([{ user_id: userId }]),
        });
      }),
    );
  }

  private getLastMonthRange() {
    const now = new Date();
    const startOfThisMonth = new Date(
      now.getFullYear(),
      now.getMonth(),
      1,
      0,
      0,
      0,
      0,
    );
    const startOfLastMonth = new Date(
      now.getFullYear(),
      now.getMonth() - 1,
      1,
      0,
      0,
      0,
      0,
    );

    return {
      startOfLastMonth,
      startOfThisMonth,
    };
  }

  private async getTaskPerformance(userId: number) {
    const baseQb = this.taskRepository.createQueryBuilder("task");
    this.applyAssignedToUser(baseQb, userId);

    const totalAssigned = await baseQb.clone().getCount();

    const completed = await baseQb
      .clone()
      .andWhere("task.status IN (:...statuses)", {
        statuses: COMPLETED_TASK_STATUSES,
      })
      .getCount();

    const pending = await baseQb
      .clone()
      .andWhere("task.status NOT IN (:...statuses)", {
        statuses: TERMINAL_TASK_STATUSES,
      })
      .getCount();

    const overdue = await baseQb
      .clone()
      .andWhere(`task.due_date < ${sqlPktToday()}`)
      .andWhere("task.status NOT IN (:...statuses)", {
        statuses: TERMINAL_TASK_STATUSES,
      })
      .getCount();

    const statusRows = await baseQb
      .clone()
      .select("task.status", "status")
      .addSelect("COUNT(task.id)", "count")
      .groupBy("task.status")
      .getRawMany();

    const priorityRows = await baseQb
      .clone()
      .select("task.priority", "priority")
      .addSelect("COUNT(task.id)", "count")
      .groupBy("task.priority")
      .getRawMany();

    const avgCompletion = await baseQb
      .clone()
      .select(
        "AVG(EXTRACT(EPOCH FROM (task.completed_date::timestamp - task.created_at::timestamp)) / 86400)",
        "avg_days",
      )
      .andWhere("task.completed_date IS NOT NULL")
      .andWhere("task.status IN (:...statuses)", {
        statuses: COMPLETED_TASK_STATUSES,
      })
      .getRawOne();

    const monthlyRows = await this.taskRepository
      .createQueryBuilder("task")
      .select("TO_CHAR(task.created_at, 'YYYY-MM')", "month")
      .addSelect(
        `SUM(CASE WHEN task.status IN ('${COMPLETED_TASK_STATUSES.join("','")}') THEN 1 ELSE 0 END)`,
        "completed",
      )
      .addSelect(
        `SUM(CASE WHEN task.status NOT IN ('${TERMINAL_TASK_STATUSES.join("','")}') THEN 1 ELSE 0 END)`,
        "pending",
      )
      .addSelect(
        `SUM(CASE WHEN task.due_date < ${sqlPktToday()} AND task.status NOT IN ('${TERMINAL_TASK_STATUSES.join("','")}') THEN 1 ELSE 0 END)`,
        "overdue",
      )
      .where(
        new Brackets((sub) => {
          sub.where("task.assigned_user_ids @> ARRAY[:userId]::int[]", {
            userId,
          });
          sub.orWhere("task.assigned_users_meta @> :metaObj::jsonb", {
            metaObj: JSON.stringify([{ user_id: userId }]),
          });
        }),
      )
      .andWhere("task.created_at >= :since", {
        since: new Date(new Date().setMonth(new Date().getMonth() - 5, 1)),
      })
      .groupBy("month")
      .orderBy("month", "ASC")
      .getRawMany();

    const completionRate =
      totalAssigned > 0 ? Math.round((completed / totalAssigned) * 100) : 0;

    const performanceScore = Math.max(
      0,
      Math.min(
        100,
        Math.round(
          completionRate * 0.65 +
            (totalAssigned > 0
              ? (1 - overdue / totalAssigned) * 35
              : 35),
        ),
      ),
    );

    return {
      total_assigned: totalAssigned,
      completed,
      pending,
      overdue,
      completion_rate: completionRate,
      performance_score: performanceScore,
      avg_completion_days: avgCompletion?.avg_days
        ? Number(Number(avgCompletion.avg_days).toFixed(1))
        : null,
      by_status: statusRows.reduce(
        (acc, row) => ({ ...acc, [row.status]: Number(row.count) }),
        {} as Record<string, number>,
      ),
      by_priority: priorityRows.reduce(
        (acc, row) => ({ ...acc, [row.priority]: Number(row.count) }),
        {} as Record<string, number>,
      ),
      monthly_trend: monthlyRows.map((row) => ({
        month: row.month,
        completed: Number(row.completed || 0),
        pending: Number(row.pending || 0),
        overdue: Number(row.overdue || 0),
      })),
    };
  }

  private async getDmsPerformance(userId: number, department?: string) {
    const isFundRaising =
      String(department || "").toLowerCase() === "fund_raising";

    if (!isFundRaising) {
      return {
        available: false,
        message: "DMS metrics are shown for Fund Raising users",
      };
    }

    const { startOfLastMonth, startOfThisMonth } = this.getLastMonthRange();

    const donorsAdded = await this.donorRepository
      .createQueryBuilder("donor")
      .where("donor.created_by = :userId", { userId })
      .andWhere("donor.is_archived = :archived", { archived: false })
      .getCount();

    const donorsAssigned = await this.donorRepository
      .createQueryBuilder("donor")
      .where("donor.assigned_to = :userId", { userId })
      .andWhere("donor.is_archived = :archived", { archived: false })
      .getCount();

    const donationsEntered = await this.donationRepository
      .createQueryBuilder("donation")
      .where("donation.created_by = :userId", { userId })
      .andWhere("donation.is_archived = :archived", { archived: false })
      .getCount();

    const donationsCompleted = await this.donationRepository
      .createQueryBuilder("donation")
      .where("donation.created_by = :userId", { userId })
      .andWhere("donation.is_archived = :archived", { archived: false })
      .andWhere("LOWER(donation.status) = :status", { status: "completed" })
      .getCount();

    const amountRow = await this.donationRepository
      .createQueryBuilder("donation")
      .select(
        "COALESCE(SUM(COALESCE(donation.paid_amount, donation.amount, 0)), 0)",
        "total",
      )
      .where("donation.created_by = :userId", { userId })
      .andWhere("donation.is_archived = :archived", { archived: false })
      .andWhere("LOWER(donation.status) = :status", { status: "completed" })
      .getRawOne();

    const pendingDonations = await this.donationRepository
      .createQueryBuilder("donation")
      .where("donation.created_by = :userId", { userId })
      .andWhere("donation.is_archived = :archived", { archived: false })
      .andWhere("LOWER(donation.status) IN (:...statuses)", {
        statuses: ["pending", "failed"],
      })
      .getCount();

    const donationBoxesManaged = await this.donationBoxRepository
      .createQueryBuilder("box")
      .innerJoin("box.assignedUsers", "user", "user.id = :userId", { userId })
      .andWhere("box.is_archived = :archived", { archived: false })
      .getCount();

    const donationBoxesAssignedLastMonth = await this.donationBoxRepository
      .createQueryBuilder("box")
      .innerJoin("box.assignedUsers", "user", "user.id = :userId", { userId })
      .andWhere("box.is_archived = :archived", { archived: false })
      .andWhere("box.created_at >= :startOfLastMonth", { startOfLastMonth })
      .andWhere("box.created_at < :startOfThisMonth", { startOfThisMonth })
      .getCount();

    const boxCollections = await this.boxDonationRepository
      .createQueryBuilder("collection")
      .where("collection.created_by = :userId", { userId })
      .andWhere("collection.is_archived = :archived", { archived: false })
      .getCount();

    const boxCollectionAmountRow = await this.boxDonationRepository
      .createQueryBuilder("collection")
      .select("COALESCE(SUM(collection.collection_amount), 0)", "total")
      .where("collection.created_by = :userId", { userId })
      .andWhere("collection.is_archived = :archived", { archived: false })
      .getRawOne();

    const lastMonthBoxCollectionAmountRow = await this.boxDonationRepository
      .createQueryBuilder("collection")
      .select("COALESCE(SUM(collection.collection_amount), 0)", "total")
      .where("collection.created_by = :userId", { userId })
      .andWhere("collection.is_archived = :archived", { archived: false })
      .andWhere("collection.collection_date >= :startOfLastMonth", {
        startOfLastMonth,
      })
      .andWhere("collection.collection_date < :startOfThisMonth", {
        startOfThisMonth,
      })
      .getRawOne();

    const donorsRegisteredLastMonth = await this.donorRepository
      .createQueryBuilder("donor")
      .where("donor.created_by = :userId", { userId })
      .andWhere("donor.is_archived = :archived", { archived: false })
      .andWhere("donor.created_at >= :startOfLastMonth", { startOfLastMonth })
      .andWhere("donor.created_at < :startOfThisMonth", { startOfThisMonth })
      .getCount();

    const donationsAddedLastMonth = await this.donationRepository
      .createQueryBuilder("donation")
      .where("donation.created_by = :userId", { userId })
      .andWhere("donation.is_archived = :archived", { archived: false })
      .andWhere("donation.created_at >= :startOfLastMonth", { startOfLastMonth })
      .andWhere("donation.created_at < :startOfThisMonth", { startOfThisMonth })
      .getCount();

    const donationBoxesRegistered = await this.donationBoxRepository
      .createQueryBuilder("box")
      .where("box.created_by = :userId", { userId })
      .andWhere("box.is_archived = :archived", { archived: false })
      .getCount();

    const donationBoxesRegisteredLastMonth = await this.donationBoxRepository
      .createQueryBuilder("box")
      .where("box.created_by = :userId", { userId })
      .andWhere("box.is_archived = :archived", { archived: false })
      .andWhere("box.created_at >= :startOfLastMonth", { startOfLastMonth })
      .andWhere("box.created_at < :startOfThisMonth", { startOfThisMonth })
      .getCount();

    const followupsCompleted = await this.followupRepository.count({
      where: { completed_by_user_id: userId, status: "completed" },
    });

    const pendingFollowups = await this.followupRepository
      .createQueryBuilder("f")
      .where("f.assigned_to_user_id = :userId", { userId })
      .andWhere("f.status IN (:...statuses)", {
        statuses: ["pending", "rescheduled"],
      })
      .andWhere("f.is_archived = :archived", { archived: false })
      .getCount();

    const totalFollowups = await this.followupRepository
      .createQueryBuilder("f")
      .where("f.assigned_to_user_id = :userId", { userId })
      .andWhere("f.is_archived = :archived", { archived: false })
      .getCount();

    const overdueFollowups = await this.followupRepository
      .createQueryBuilder("f")
      .where("f.assigned_to_user_id = :userId", { userId })
      .andWhere("f.is_archived = :archived", { archived: false })
      .andWhere("f.status IN (:...statuses)", {
        statuses: ["pending", "rescheduled", "need_followup"],
      })
      .andWhere("f.due_datetime < NOW()")
      .getCount();

    const lastMonthFollowups = await this.followupRepository
      .createQueryBuilder("f")
      .where("f.assigned_to_user_id = :userId", { userId })
      .andWhere("f.is_archived = :archived", { archived: false })
      .andWhere("f.created_at >= :startOfLastMonth", { startOfLastMonth })
      .andWhere("f.created_at < :startOfThisMonth", { startOfThisMonth })
      .getCount();

    const lastMonthCompletedFollowups = await this.followupRepository
      .createQueryBuilder("f")
      .where("f.completed_by_user_id = :userId", { userId })
      .andWhere("f.is_archived = :archived", { archived: false })
      .andWhere("f.status = :status", { status: "completed" })
      .andWhere("f.completed_at >= :startOfLastMonth", { startOfLastMonth })
      .andWhere("f.completed_at < :startOfThisMonth", { startOfThisMonth })
      .getCount();

    const lastMonthOverdueFollowups = await this.followupRepository
      .createQueryBuilder("f")
      .where("f.assigned_to_user_id = :userId", { userId })
      .andWhere("f.is_archived = :archived", { archived: false })
      .andWhere("f.status IN (:...statuses)", {
        statuses: ["pending", "rescheduled", "need_followup"],
      })
      .andWhere("f.due_datetime >= :startOfLastMonth", { startOfLastMonth })
      .andWhere("f.due_datetime < :startOfThisMonth", { startOfThisMonth })
      .getCount();

    const interactionsLogged = await this.interactionRepository
      .createQueryBuilder("i")
      .where("i.created_by = :userId", { userId })
      .andWhere("i.is_archived = :archived", { archived: false })
      .getCount();

    const uniqueInteractionDonorsRow = await this.interactionRepository
      .createQueryBuilder("i")
      .select("COUNT(DISTINCT i.donor_id)", "count")
      .where("i.created_by = :userId", { userId })
      .andWhere("i.is_archived = :archived", { archived: false })
      .getRawOne();

    const lastMonthInteractionsLogged = await this.interactionRepository
      .createQueryBuilder("i")
      .where("i.created_by = :userId", { userId })
      .andWhere("i.is_archived = :archived", { archived: false })
      .andWhere("i.activity_datetime >= :startOfLastMonth", { startOfLastMonth })
      .andWhere("i.activity_datetime < :startOfThisMonth", { startOfThisMonth })
      .getCount();

    const lastMonthUniqueInteractionDonorsRow = await this.interactionRepository
      .createQueryBuilder("i")
      .select("COUNT(DISTINCT i.donor_id)", "count")
      .where("i.created_by = :userId", { userId })
      .andWhere("i.is_archived = :archived", { archived: false })
      .andWhere("i.activity_datetime >= :startOfLastMonth", { startOfLastMonth })
      .andWhere("i.activity_datetime < :startOfThisMonth", { startOfThisMonth })
      .getRawOne();

    const since = this.getSixMonthWindowStart();

    const donationMonthlyRows = await this.donationRepository
      .createQueryBuilder("donation")
      .select("TO_CHAR(donation.created_at, 'YYYY-MM')", "month")
      .addSelect("COUNT(donation.id)", "count")
      .addSelect(
        "COALESCE(SUM(COALESCE(donation.paid_amount, donation.amount, 0)), 0)",
        "amount",
      )
      .where("donation.created_by = :userId", { userId })
      .andWhere("donation.is_archived = :archived", { archived: false })
      .andWhere("donation.created_at >= :since", { since })
      .groupBy("month")
      .orderBy("month", "ASC")
      .getRawMany();

    const boxCollectionMonthlyRows = await this.boxDonationRepository
      .createQueryBuilder("collection")
      .select(
        "TO_CHAR(COALESCE(collection.collection_date, collection.created_at), 'YYYY-MM')",
        "month",
      )
      .addSelect("COUNT(collection.id)", "count")
      .addSelect("COALESCE(SUM(collection.collection_amount), 0)", "amount")
      .where("collection.created_by = :userId", { userId })
      .andWhere("collection.is_archived = :archived", { archived: false })
      .andWhere(
        "COALESCE(collection.collection_date, collection.created_at) >= :since",
        { since },
      )
      .groupBy("month")
      .orderBy("month", "ASC")
      .getRawMany();

    const donationStatusRows = await this.donationRepository
      .createQueryBuilder("donation")
      .select("LOWER(COALESCE(donation.status, 'unknown'))", "label")
      .addSelect("COUNT(donation.id)", "count")
      .where("donation.created_by = :userId", { userId })
      .andWhere("donation.is_archived = :archived", { archived: false })
      .groupBy("label")
      .orderBy("count", "DESC")
      .getRawMany();

    const donationMethodRows = await this.donationRepository
      .createQueryBuilder("donation")
      .select(
        "LOWER(COALESCE(NULLIF(donation.donation_method, ''), NULLIF(donation.donation_source, ''), 'unspecified'))",
        "label",
      )
      .addSelect("COUNT(donation.id)", "count")
      .where("donation.created_by = :userId", { userId })
      .andWhere("donation.is_archived = :archived", { archived: false })
      .groupBy("label")
      .orderBy("count", "DESC")
      .limit(8)
      .getRawMany();

    const interactionTypeRows = await this.interactionRepository
      .createQueryBuilder("i")
      .select("COALESCE(NULLIF(i.activity_type, ''), 'other')", "label")
      .addSelect("COUNT(i.id)", "count")
      .where("i.created_by = :userId", { userId })
      .andWhere("i.is_archived = :archived", { archived: false })
      .groupBy("label")
      .orderBy("count", "DESC")
      .getRawMany();

    const recentInteractions = await this.interactionRepository
      .createQueryBuilder("i")
      .leftJoinAndSelect("i.donor", "donor")
      .leftJoinAndSelect("i.csr_donor", "csr_donor")
      .where("i.created_by = :userId", { userId })
      .andWhere("i.is_archived = :archived", { archived: false })
      .orderBy("i.activity_datetime", "DESC")
      .take(25)
      .getMany();

    return {
      available: true,
      donors_added: donorsAdded,
      donors_assigned: donorsAssigned,
      donations_entered: donationsEntered,
      donations_completed: donationsCompleted,
      donations_pending_recovery: pendingDonations,
      donation_amount_handled: Number(amountRow?.total || 0),
      donation_boxes_managed: donationBoxesManaged,
      box_collections_submitted: boxCollections,
      box_collection_amount: Number(boxCollectionAmountRow?.total || 0),
      followups_completed: followupsCompleted,
      pending_followups: pendingFollowups,
      donor_interactions_logged: interactionsLogged,
      approved_donation_allotments: 0,
      pending_allotment_approvals: 0,
      charts: {
        donations_monthly: donationMonthlyRows.map((row) => ({
          month: row.month,
          count: Number(row.count || 0),
          amount: Number(row.amount || 0),
        })),
        box_collections_monthly: boxCollectionMonthlyRows.map((row) => ({
          month: row.month,
          count: Number(row.count || 0),
          amount: Number(row.amount || 0),
        })),
        donations_by_status: donationStatusRows.map((row) => ({
          label: row.label,
          count: Number(row.count || 0),
        })),
        donations_by_method: donationMethodRows.map((row) => ({
          label: row.label,
          count: Number(row.count || 0),
        })),
        interactions_by_type: interactionTypeRows.map((row) => ({
          label: row.label,
          count: Number(row.count || 0),
        })),
      },
      recent_interactions: recentInteractions.map((i) => ({
        id: i.id,
        activity_type: i.activity_type,
        custom_activity_title: i.custom_activity_title,
        activity_datetime: i.activity_datetime,
        status: i.status,
        user_action_text: i.user_action_text,
        donor_id: i.donor_id,
        donor_name:
          i.donor?.name ||
          [i.donor?.first_name, i.donor?.last_name].filter(Boolean).join(" ") ||
          i.csr_donor?.name ||
          null,
        csr_donor_id: i.csr_donor_id,
      })),
      period_summary: {
        total: {
          donation_boxes_assigned: donationBoxesManaged,
          donations_box_collection: Number(boxCollectionAmountRow?.total || 0),
          donations_added: donationsEntered,
          donor_registered: donorsAdded,
          donation_boxes_registered: donationBoxesRegistered,
          followups: totalFollowups,
          followups_completed: followupsCompleted,
          followups_overdue: overdueFollowups,
          interactions: interactionsLogged,
          interaction_donors: Number(uniqueInteractionDonorsRow?.count || 0),
        },
        last_month: {
          donation_boxes_assigned: donationBoxesAssignedLastMonth,
          donations_box_collection: Number(
            lastMonthBoxCollectionAmountRow?.total || 0,
          ),
          donations_added: donationsAddedLastMonth,
          donor_registered: donorsRegisteredLastMonth,
          donation_boxes_registered: donationBoxesRegisteredLastMonth,
          followups: lastMonthFollowups,
          followups_completed: lastMonthCompletedFollowups,
          followups_overdue: lastMonthOverdueFollowups,
          interactions: lastMonthInteractionsLogged,
          interaction_donors: Number(
            lastMonthUniqueInteractionDonorsRow?.count || 0,
          ),
        },
      },
    };
  }

  private async getOperationalQueryPerformance(userId: number) {
    const pendingStatuses = [
      OperationalQueryStatus.PENDING,
      OperationalQueryStatus.AWAITING_RESPONSE,
    ];
    const completedStatuses = [
      OperationalQueryStatus.APPROVED,
      OperationalQueryStatus.REJECTED,
      OperationalQueryStatus.CLOSED,
    ];

    const baseInvolved = this.operationalQueryRepository
      .createQueryBuilder("oq")
      .where("oq.is_archived = false")
      .andWhere(
        new Brackets((qb) => {
          qb.where("oq.requested_by_id = :userId", { userId }).orWhere(
            "oq.approver_id = :userId",
            { userId },
          );
        }),
      );

    const pending = await baseInvolved
      .clone()
      .andWhere("oq.status IN (:...statuses)", { statuses: pendingStatuses })
      .getCount();

    const completed = await this.operationalQueryRepository
      .createQueryBuilder("oq")
      .where("oq.is_archived = false")
      .andWhere("oq.status IN (:...statuses)", { statuses: completedStatuses })
      .andWhere(
        new Brackets((qb) => {
          qb.where("oq.decided_by_id = :userId", { userId })
            .orWhere("oq.requested_by_id = :userId", { userId })
            .orWhere("oq.approver_id = :userId", { userId });
        }),
      )
      .getCount();

    const decidedByMe = await this.operationalQueryRepository
      .createQueryBuilder("oq")
      .where("oq.is_archived = false")
      .andWhere("oq.decided_by_id = :userId", { userId })
      .andWhere("oq.status IN (:...statuses)", {
        statuses: [
          OperationalQueryStatus.APPROVED,
          OperationalQueryStatus.REJECTED,
        ],
      })
      .getCount();

    const requestedByMe = await this.operationalQueryRepository
      .createQueryBuilder("oq")
      .where("oq.is_archived = false")
      .andWhere("oq.requested_by_id = :userId", { userId })
      .getCount();

    const statusRows = await baseInvolved
      .clone()
      .select("oq.status", "status")
      .addSelect("COUNT(oq.id)", "count")
      .groupBy("oq.status")
      .getRawMany();

    const recent = await this.operationalQueryRepository
      .createQueryBuilder("oq")
      .where("oq.is_archived = false")
      .andWhere(
        new Brackets((qb) => {
          qb.where("oq.requested_by_id = :userId", { userId })
            .orWhere("oq.approver_id = :userId", { userId })
            .orWhere("oq.decided_by_id = :userId", { userId });
        }),
      )
      .orderBy("oq.updated_at", "DESC")
      .take(15)
      .getMany();

    return {
      pending,
      completed,
      decided_by_me: decidedByMe,
      requested_by_me: requestedByMe,
      by_status: statusRows.reduce(
        (acc, row) => ({ ...acc, [row.status]: Number(row.count) }),
        {} as Record<string, number>,
      ),
      recent: recent.map((oq) => ({
        id: oq.id,
        title: oq.title,
        status: oq.status,
        action: oq.action,
        subject_type: oq.subject_type,
        query_kind: oq.query_kind,
        requested_by_id: oq.requested_by_id,
        approver_id: oq.approver_id,
        decided_at: oq.decided_at,
        created_at: oq.created_at,
        updated_at: oq.updated_at,
      })),
    };
  }

  private async getTimesheetPerformance(userId: number) {
    const { startOfLastMonth, startOfThisMonth } = this.getLastMonthRange();
    const sixMonthStart = this.getSixMonthWindowStart();
    const now = new Date();

    const baseQb = this.workLogRepository
      .createQueryBuilder("log")
      .where("log.is_archived = false")
      .andWhere("log.user_id = :userId", { userId });

    const totalsRaw = await baseQb
      .clone()
      .select("COUNT(log.id)", "entry_count")
      .addSelect("COALESCE(SUM(log.duration_seconds), 0)", "duration_seconds")
      .getRawOne<{ entry_count: string; duration_seconds: string }>();

    const thisMonthRaw = await baseQb
      .clone()
      .andWhere("log.started_at >= :startOfThisMonth", { startOfThisMonth })
      .andWhere("log.started_at <= :now", { now })
      .select("COUNT(log.id)", "entry_count")
      .addSelect("COALESCE(SUM(log.duration_seconds), 0)", "duration_seconds")
      .getRawOne<{ entry_count: string; duration_seconds: string }>();

    const lastMonthRaw = await baseQb
      .clone()
      .andWhere("log.started_at >= :startOfLastMonth", { startOfLastMonth })
      .andWhere("log.started_at < :startOfThisMonth", { startOfThisMonth })
      .select("COUNT(log.id)", "entry_count")
      .addSelect("COALESCE(SUM(log.duration_seconds), 0)", "duration_seconds")
      .getRawOne<{ entry_count: string; duration_seconds: string }>();

    const taskLinked = await baseQb
      .clone()
      .andWhere("log.task_id IS NOT NULL")
      .getCount();

    const freeText = await baseQb
      .clone()
      .andWhere("log.task_id IS NULL")
      .getCount();

    const monthlyRows = await this.workLogRepository
      .createQueryBuilder("log")
      .select("TO_CHAR(log.started_at, 'YYYY-MM')", "month")
      .addSelect("COUNT(log.id)", "entry_count")
      .addSelect("COALESCE(SUM(log.duration_seconds), 0)", "duration_seconds")
      .where("log.is_archived = false")
      .andWhere("log.user_id = :userId", { userId })
      .andWhere("log.started_at >= :since", { since: sixMonthStart })
      .groupBy("month")
      .orderBy("month", "ASC")
      .getRawMany<{
        month: string;
        entry_count: string;
        duration_seconds: string;
      }>();

    const recent = await this.workLogRepository
      .createQueryBuilder("log")
      .leftJoinAndSelect("log.task", "task")
      .where("log.is_archived = false")
      .andWhere("log.user_id = :userId", { userId })
      .orderBy("log.started_at", "DESC")
      .addOrderBy("log.id", "DESC")
      .take(15)
      .getMany();

    const entryCount = Number(totalsRaw?.entry_count || 0);
    const durationSeconds = Number(totalsRaw?.duration_seconds || 0);

    return {
      entry_count: entryCount,
      duration_seconds: durationSeconds,
      this_month: {
        entry_count: Number(thisMonthRaw?.entry_count || 0),
        duration_seconds: Number(thisMonthRaw?.duration_seconds || 0),
      },
      last_month: {
        entry_count: Number(lastMonthRaw?.entry_count || 0),
        duration_seconds: Number(lastMonthRaw?.duration_seconds || 0),
      },
      task_linked_entries: taskLinked,
      free_text_entries: freeText,
      monthly_trend: monthlyRows.map((row) => ({
        month: row.month,
        entry_count: Number(row.entry_count || 0),
        duration_seconds: Number(row.duration_seconds || 0),
        hours: Number(
          (Number(row.duration_seconds || 0) / 3600).toFixed(1),
        ),
      })),
      recent: recent.map((log) => ({
        id: log.id,
        started_at: log.started_at,
        ended_at: log.ended_at,
        duration_seconds: log.duration_seconds,
        description: log.description,
        task_id: log.task_id,
        task_title: log.task?.title || null,
      })),
    };
  }

  async getPerformanceDashboard(targetUserId: number, viewer?: CurrentUser) {
    await this.assertCanView(targetUserId, viewer);

    const profile = await this.usersService.findOneForView(targetUserId);
    if (!profile) {
      throw new NotFoundException("User not found");
    }

    const [tasks, dms, operational_queries, timesheet] = await Promise.all([
      this.getTaskPerformance(targetUserId),
      this.getDmsPerformance(targetUserId, profile.department),
      this.getOperationalQueryPerformance(targetUserId),
      this.getTimesheetPerformance(targetUserId),
    ]);

    const locationLabel =
      profile.geographic_assignments?.length > 0
        ? profile.geographic_assignments
            .slice(0, 3)
            .map((g: { name?: string }) => g.name)
            .filter(Boolean)
            .join(", ")
        : [profile.address].filter(Boolean).join(", ") || null;

    return {
      profile: {
        id: profile.id,
        name:
          [profile.first_name, profile.last_name].filter(Boolean).join(" ").trim() ||
          profile.email,
        email: profile.email,
        user_code: (profile as any).user_code ?? null,
        role: profile.role,
        department: profile.department,
        branch_location: locationLabel,
        manager: profile.manager,
        managers: (profile as any).managers ?? [],
        is_active: profile.isActive,
        joining_date: profile.joining_date,
        geographic_assignments: profile.geographic_assignments,
      },
      overview: {
        completed_tasks: tasks.completed,
        pending_tasks: tasks.pending,
        overdue_tasks: tasks.overdue,
        total_assigned_tasks: tasks.total_assigned,
        donations_processed: dms.available ? dms.donations_completed : 0,
        donor_followups: dms.available ? dms.followups_completed : 0,
        interactions: dms.available ? dms.donor_interactions_logged : 0,
        donors_added: dms.available ? dms.donors_added : 0,
        box_collections: dms.available ? dms.box_collections_submitted : 0,
        oq_completed: operational_queries.completed,
        oq_pending: operational_queries.pending,
        timesheet_entries: timesheet.entry_count,
        timesheet_hours: Number((timesheet.duration_seconds / 3600).toFixed(1)),
        performance_score: tasks.performance_score,
      },
      tasks,
      dms,
      operational_queries,
      timesheet,
    };
  }

  /**
   * Lightweight direct-report directory for the Team tab.
   * Names/identity only — full performance loads on card click.
   */
  async getManagerTeamCards(
    viewer: CurrentUser,
    opts: { page?: number; pageSize?: number; search?: string } = {},
  ) {
    if (!viewer?.id) {
      throw new ForbiddenException("Authentication required");
    }

    const page = Math.max(1, Number(opts.page) || 1);
    const pageSize = Math.min(20, Math.max(1, Number(opts.pageSize) || 10));
    const search = String(opts.search || "").trim();
    const viewerId = Number(viewer.id);

    const meUser = await this.userRepository.findOne({
      where: { id: viewerId, is_archived: false },
    });
    if (!meUser) {
      throw new NotFoundException("User not found");
    }

    const reportsBase = this.userRepository
      .createQueryBuilder("u")
      .where("u.is_archived = false")
      .andWhere("u.id != :viewerId", { viewerId })
      .andWhere(
        `(u.manager_id = :viewerId OR EXISTS (
          SELECT 1 FROM user_managers um
          WHERE um.user_id = u.id AND um.manager_id = :viewerId
        ))`,
        { viewerId },
      );

    const totalReports = await reportsBase.clone().getCount();

    const qb = reportsBase
      .clone()
      .orderBy("u.first_name", "ASC")
      .addOrderBy("u.last_name", "ASC");

    if (search) {
      qb.andWhere(
        `(LOWER(COALESCE(u.first_name, '')) LIKE :q
          OR LOWER(COALESCE(u.last_name, '')) LIKE :q
          OR LOWER(COALESCE(u.email, '')) LIKE :q
          OR LOWER(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))) LIKE :q)`,
        { q: `%${search.toLowerCase()}%` },
      );
    }

    const totalItems = await qb.clone().getCount();
    const reports = await qb
      .skip((page - 1) * pageSize)
      .take(pageSize)
      .getMany();

    const cards = reports.map((u) => ({
      id: u.id,
      name:
        [u.first_name, u.last_name].filter(Boolean).join(" ").trim() ||
        u.email,
      email: u.email,
      department: u.department,
      role: u.role,
      is_active: u.isActive,
    }));

    return {
      me: {
        id: meUser.id,
        name:
          [meUser.first_name, meUser.last_name].filter(Boolean).join(" ").trim() ||
          meUser.email,
        email: meUser.email,
        department: meUser.department,
        role: meUser.role,
        is_active: meUser.isActive,
      },
      has_direct_reports: totalReports > 0,
      total_reports: totalReports,
      data: cards,
      pagination: {
        page,
        pageSize,
        totalItems,
        totalPages: Math.max(1, Math.ceil(totalItems / pageSize)),
      },
    };
  }
}
