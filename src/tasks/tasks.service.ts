import {
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  BadRequestException,
  Logger,
  OnModuleInit,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository, SelectQueryBuilder, IsNull, Not, Brackets, In } from "typeorm";
import {
  Task,
  TaskPriority,
  TaskStatus,
  TaskWorkflowType,
  TaskType,
  RecurrenceEndType,
} from "./entities/task.entity";
import {
  TaskNotification,
  TaskNotificationType,
} from "./entities/task-notification.entity";
import { TaskSubtask } from "./entities/task-subtask.entity";
import { TaskAttachment } from "./entities/task-attachment.entity";
import { TaskComment } from "./entities/task-comment.entity";
import { TaskActivity } from "./entities/task-activity.entity";
import { TaskTimeEntry } from "./entities/task-time-entry.entity";
import { CreateTaskDto } from "./dto/create-task.dto";
import { UpdateTaskDto } from "./dto/update-task.dto";
import { CreateSubtaskDto } from "./dto/create-subtask.dto";
import { UpdateSubtaskDto } from "./dto/update-subtask.dto";
import { AssignTaskDto } from "./dto/assign-task.dto";
import { ApproveTaskDto } from "./dto/approve-task.dto";
import { AddAttachmentDto } from "./dto/add-attachment.dto";
import { AddCommentDto } from "./dto/add-comment.dto";
import { StatusTransitionDto } from "./dto/status-transition.dto";
import { User, UserRole, Department } from "../users/user.entity";
import { EmailService } from "../email/email.service";
import { TaskExtensionNotificationService } from "../email/taskExtensionNotification.service";
import { applyCommonFilters } from "../utils/filters/common-filter.util";
import { PermissionsService } from "../permissions/permissions.service";
import { DataScopeService } from "../permissions/data-scope/data-scope.service";
import { NotificationsService } from "../notifications/notifications.service";
import { NotificationType } from "../notifications/entities/notification.entity";
import { isNotificationFeatureEnabled } from "../notifications/notification-feature-flags";
import * as fs from "fs";
import * as path from "path";
import { TaskApproval } from "./entities/task-approval.entity";
import { TaskDueReminder } from "./entities/task-due-reminder.entity";
import {
  TaskDueDateExtension,
  TaskDueDateExtensionStatus,
} from "./entities/task-due-date-extension.entity";
import { CreateTaskDueReminderDto } from "./dto/create-task-due-reminder.dto";
import { RequestDueDateExtensionDto } from "./dto/request-due-date-extension.dto";
import { ReviewDueDateExtensionDto } from "./dto/review-due-date-extension.dto";
import {
  computeReminderOffsetDays,
  computeRemindOnDate,
  dueDateToPktDateString,
  formatDateOnlyPkt,
  getPktHour,
  isReminderSlotInPast,
} from "./utils/task-reminder-pkt.util";
import { sqlPktToday } from "../utils/pakistan-time.util";
import {
  LOOKUP_PROFILES,
  listEntityLookup,
  type EntityLookupParams,
  type LookupOption,
} from "../utils/lookup";

@Injectable()
export class TasksService implements OnModuleInit {
  private readonly logger = new Logger(TasksService.name);
  private readonly searchableColumns = ["title", "description", "project_name"];

  async onModuleInit() {
    void this.migrateExistingReportedTo().catch((err) => {
      this.logger.warn(`Task reported_to migration skipped: ${err?.message || err}`);
    });
  }

  private async migrateExistingReportedTo(): Promise<void> {
    try {
      await this.taskRepo.query(`
        ALTER TABLE tasks DROP CONSTRAINT IF EXISTS "FK_7c8b35981277df842e52dd65f61";
      `);

      await this.taskRepo.query(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_name = 'tasks' AND column_name = 'reported_to' AND data_type != 'ARRAY'
          ) THEN
            ALTER TABLE tasks ALTER COLUMN reported_to TYPE integer[] USING CASE 
              WHEN reported_to IS NULL THEN NULL 
              ELSE ARRAY[reported_to]::integer[] 
            END;
          END IF;
        END $$;
      `);

      await this.taskRepo.query(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_name = 'tasks' AND column_name = 'reported_to'
          ) AND EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_name = 'tasks' AND column_name = 'reported_to_ids'
          ) THEN
            UPDATE tasks
            SET reported_to = reported_to_ids
            WHERE (reported_to IS NULL OR cardinality(reported_to) = 0)
              AND reported_to_ids IS NOT NULL AND cardinality(reported_to_ids) > 0;

            UPDATE tasks
            SET reported_to_ids = reported_to
            WHERE (reported_to_ids IS NULL OR cardinality(reported_to_ids) = 0)
              AND reported_to IS NOT NULL AND cardinality(reported_to) > 0;
          END IF;

          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_name = 'tasks' AND column_name = 'subtasks_total_count'
          ) THEN
            ALTER TABLE tasks ADD COLUMN subtasks_total_count integer DEFAULT 0;
          END IF;

          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_name = 'tasks' AND column_name = 'subtasks_completed_count'
          ) THEN
            ALTER TABLE tasks ADD COLUMN subtasks_completed_count integer DEFAULT 0;
          END IF;
        END $$;
      `);
    } catch (err: any) {
      this.logger.warn(`migrateExistingReportedTo query note: ${err?.message || err}`);
    }
  }

  constructor(
    @InjectRepository(Task)
    private readonly taskRepo: Repository<Task>,
    @InjectRepository(TaskAttachment)
    private readonly attachmentRepo: Repository<TaskAttachment>,
    @InjectRepository(TaskComment)
    private readonly commentRepo: Repository<TaskComment>,
    @InjectRepository(TaskActivity)
    private readonly activityRepo: Repository<TaskActivity>,
    @InjectRepository(TaskNotification)
    private readonly notificationRepo: Repository<TaskNotification>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(TaskTimeEntry)
    private readonly timeEntryRepo: Repository<TaskTimeEntry>,
    @InjectRepository(TaskApproval)
    private readonly taskApprovalRepo: Repository<TaskApproval>,
    @InjectRepository(TaskDueReminder)
    private readonly dueReminderRepo: Repository<TaskDueReminder>,
    @InjectRepository(TaskDueDateExtension)
    private readonly extensionRepo: Repository<TaskDueDateExtension>,
    @InjectRepository(TaskSubtask)
    private readonly taskSubtaskRepo: Repository<TaskSubtask>,
    private readonly emailService: EmailService,
    private readonly taskExtensionNotificationService: TaskExtensionNotificationService,
    private readonly permissionsService: PermissionsService,
    private readonly dataScopeService: DataScopeService,
    private readonly notificationsService: NotificationsService,
  ) {}

  /** Tasks may link only to a new initiative that is not Done. */
  private async resolveNewInitiativeId(
    value: unknown,
  ): Promise<number | null> {
    if (value == null || value === "") return null;
    const id = Number(value);
    if (!Number.isInteger(id) || id <= 0) {
      throw new BadRequestException("Invalid initiative");
    }
    const rows = await this.taskRepo.query(
      `SELECT id, type, status FROM initiatives WHERE id = $1 AND is_archived = false`,
      [id],
    );
    const row = rows?.[0];
    if (!row) throw new BadRequestException("Initiative not found");
    if (row.type !== "new_initiative") {
      throw new BadRequestException(
        "Tasks can be linked only to a new initiative",
      );
    }
    return id;
  }

  private normalizeUserIds(ids?: number[] | null): number[] {
    return [
      ...new Set(
        (ids || [])
          .map((id) => Number(id))
          .filter((id) => Number.isFinite(id) && id > 0),
      ),
    ];
  }

  private getNewlyAssignedUserIds(
    previousIds?: number[] | null,
    nextIds?: number[] | null,
  ): number[] {
    const previous = new Set(this.normalizeUserIds(previousIds));
    return this.normalizeUserIds(nextIds).filter((id) => !previous.has(id));
  }

  private async sendTaskAppNotification(params: {
    task: Task;
    userIds: number[];
    title: string;
    message: string;
    event: string;
    actor?: User | null;
    excludeUserIds?: number[];
    extraMetadata?: Record<string, any>;
  }): Promise<void> {
    const exclude = new Set(
      this.normalizeUserIds(params.excludeUserIds).concat(
        params.actor?.id ? [Number(params.actor.id)] : [],
      ),
    );
    const recipients = this.normalizeUserIds(params.userIds).filter(
      (id) => !exclude.has(id),
    );
    if (!recipients.length) return;

    try {
      await this.notificationsService.create(
        {
          title: params.title,
          message: params.message,
          type: NotificationType.TASK,
          link: `/tasks/view/${params.task.id}`,
          metadata: {
            task_id: params.task.id,
            title: params.task.title,
            event: params.event,
            actor_id: params.actor?.id ?? null,
            ...(params.extraMetadata || {}),
          },
        },
        recipients,
        params.actor || undefined,
      );
    } catch (err: any) {
      this.logger.warn(
        `Failed to send task notification (${params.event}): ${err?.message}`,
      );
    }
  }

  private getTaskStakeholderIds(task: Task): number[] {
    return this.normalizeUserIds([
      ...(Array.isArray(task.assigned_user_ids) ? task.assigned_user_ids : []),
      task.created_by_id != null ? Number(task.created_by_id) : 0,
    ]);
  }

  private async sendAssignmentNotifications(
    task: Task,
    userIds: number[],
    actor?: User | null,
  ): Promise<void> {
    const assignerName = this.userDisplayName(actor);
    await this.sendTaskAppNotification({
      task,
      userIds,
      actor,
      event: "assignment",
      title: "New Task Assigned",
      message: assignerName
        ? `${assignerName} assigned you to task: ${task.title}`
        : `You have been assigned to task: ${task.title}`,
      extraMetadata: { assigned_by_id: actor?.id ?? null },
    });
  }

  private async sendApproverNotifications(
    task: Task,
    userIds: number[],
    actor?: User | null,
  ): Promise<void> {
    const actorName = this.userDisplayName(actor);
    await this.sendTaskAppNotification({
      task,
      userIds,
      actor,
      event: "approver",
      title: "Task Approval Required",
      message: actorName
        ? `${actorName} added you as an approver on task: ${task.title}`
        : `You were added as an approver on task: ${task.title}`,
    });
  }

  private async sendStatusUpdateNotifications(
    task: Task,
    oldStatus: string,
    newStatus: string,
    actor?: User | null,
  ): Promise<void> {
    if (!oldStatus || !newStatus || oldStatus === newStatus) return;

    const actorName = this.userDisplayName(actor) || "Someone";
    const stakeholderIds = this.getTaskStakeholderIds(task);
    const isCompleted =
      newStatus === TaskStatus.COMPLETED || newStatus === TaskStatus.CLOSED;

    await this.sendTaskAppNotification({
      task,
      userIds: stakeholderIds,
      actor,
      event: isCompleted ? "completed" : "status",
      title: isCompleted ? "Task Completed" : "Task Status Updated",
      message: isCompleted
        ? `${actorName} completed task "${task.title}"`
        : `${actorName} changed status of "${task.title}" from ${oldStatus} to ${newStatus}`,
      extraMetadata: { from_status: oldStatus, to_status: newStatus },
    });

    // When submitted for approval, also notify configured approvers
    if (newStatus === TaskStatus.PENDING_APPROVAL) {
      await this.sendTaskAppNotification({
        task,
        userIds: task.approval_required_user_ids || [],
        actor,
        event: "status_pending_approval",
        title: "Task Pending Your Approval",
        message: `"${task.title}" is pending your approval`,
        extraMetadata: { from_status: oldStatus, to_status: newStatus },
        excludeUserIds: stakeholderIds, // already notified above if also stakeholder
      });
      await this.sendApprovalRequestEmailsToApprovers(task, actor);
    }
  }

  private async sendApprovalRequestEmailsToApprovers(
    task: Task,
    submitter?: User | null,
  ): Promise<void> {
    try {
      const approverIds = this.normalizeUserIds(task.approval_required_user_ids);
      if (!approverIds.length) return;

      const approvers = await this.userRepo.findBy({
        id: In(approverIds),
      });

      const sentEmails = new Set<string>();

      for (const approver of approvers) {
        if (!approver?.email) continue;
        const normalizedEmail = approver.email.trim().toLowerCase();
        if (sentEmails.has(normalizedEmail)) continue;

        sentEmails.add(normalizedEmail);
        await this.emailService.sendTaskApprovalRequestEmail(
          approver,
          task,
          submitter,
        );
      }
    } catch (err: any) {
      this.logger.error(
        `Failed to send task approval request emails for task ${task.id}: ${err?.message || err}`,
      );
    }
  }

  private async sendCommentNotifications(
    task: Task,
    commentContent: string,
    mentionedUserIds: number[],
    author: User,
  ): Promise<void> {
    const authorName = this.userDisplayName(author) || "A colleague";
    const preview = (commentContent || "").trim().slice(0, 120);

    if (mentionedUserIds.length > 0) {
      await this.sendTaskAppNotification({
        task,
        userIds: mentionedUserIds,
        actor: author,
        event: "mention",
        title: "Mentioned in Task Comment",
        message: `${authorName} mentioned you on "${task.title}"${preview ? `: ${preview}` : ""}`,
      });
    }

    const mentionedSet = new Set(this.normalizeUserIds(mentionedUserIds));
    const stakeholderIds = this.getTaskStakeholderIds(task).filter(
      (id) => !mentionedSet.has(id),
    );

    await this.sendTaskAppNotification({
      task,
      userIds: stakeholderIds,
      actor: author,
      event: "comment",
      title: "New Comment on Task",
      message: `${authorName} commented on "${task.title}"${preview ? `: ${preview}` : ""}`,
    });
  }

  async sendAssignmentEmailsToAssignees(
    task: Task,
    master?: Task,
  ): Promise<void> {
    try {
      if (
        !Array.isArray(task.assigned_user_ids) ||
        task.assigned_user_ids.length === 0
      ) {
        return;
      }

      // Ensure creator user is resolved so the assignment email includes "Created By"
      let creatorUser: User | null = task.created_by || null;
      const creatorId = task.created_by_id || (master && master.created_by_id);
      if (!creatorUser && creatorId) {
        try {
          creatorUser = await this.userRepo.findOne({
            where: { id: creatorId },
          });
          if (creatorUser) {
            task.created_by = creatorUser;
          }
        } catch {}
      }

      for (const userId of task.assigned_user_ids) {
        try {
          const user = await this.userRepo.findOne({
            where: { id: userId },
          });
          if (user && user.email) {
            await this.emailService.sendTaskAssignmentEmail(
              user,
              task,
              master,
              creatorUser,
            );
          }
        } catch (emailErr: any) {
          this.logger.warn(
            `Failed to send assignment email to user ${userId}: ${emailErr?.message}`,
          );
        }
      }
    } catch (err: any) {
      this.logger.error(
        `Error in sendAssignmentEmailsToAssignees: ${err?.message}`,
      );
    }
  }

  private userDisplayName(u?: User | null): string | null {
    if (!u) return null;
    const full = `${u.first_name || ""} ${u.last_name || ""}`.trim() || null;
    return full || u.email || null;
  }

  private assertTaskMutationAllowed(
    task: Task,
    currentUser: User,
    operation: "update" | "delete",
    perms?: { canUpdate?: boolean; canDelete?: boolean },
  ): void {
    const userId = Number(currentUser.id);
    const role = String(currentUser.role || "").toLowerCase();
    const isAdminRole =
      role === UserRole.SUPER_ADMIN.toLowerCase() ||
      role === UserRole.ADMIN.toLowerCase();
    const isCreator =
      task.created_by_id != null && Number(task.created_by_id) === userId;
    const assignedIds = Array.isArray(task.assigned_user_ids)
      ? task.assigned_user_ids.map((v) => Number(v)).filter((v) => !isNaN(v))
      : [];
    const metaIds = Array.isArray(task.assigned_users_meta)
      ? task.assigned_users_meta
          .map((meta: any) => (meta && meta.user_id != null ? Number(meta.user_id) : null))
          .filter((v) => v !== null && !isNaN(v))
      : [];
    const isAssignee = [...assignedIds, ...metaIds].includes(userId);

    if (isAdminRole || isCreator) {
      return;
    }


    const requiredPermission =
      operation === "delete" ? perms?.canDelete : perms?.canUpdate;
    if (!requiredPermission) {
      throw new ForbiddenException(
        `Insufficient permissions to ${operation} this task.`,
      );
    }
  }

  private isTaskAssignee(task: Task, userId: number): boolean {
    // Accept both stored assignment IDs and their metadata representation for multi-assignee tasks.
    const assignedIds = Array.isArray(task.assigned_user_ids)
      ? task.assigned_user_ids.map((value) => Number(value))
      : [];
    const metaIds = Array.isArray(task.assigned_users_meta)
      ? task.assigned_users_meta.map((assignee: any) => Number(assignee?.user_id))
      : [];
    return [...assignedIds, ...metaIds].includes(Number(userId));
  }

  /**
   * Helper to extract all valid reporting manager IDs from a task.
   * Checks `task.reported_to` (array), `task.reported_to_ids` (array), or legacy `task.reported_to_id`.
   * Returns a deduplicated array of positive integers.
   */
  public getReporterIds(task: Task): number[] {
    const raw =
      Array.isArray(task.reported_to) && task.reported_to.length > 0
        ? task.reported_to
        : Array.isArray(task.reported_to_ids) && task.reported_to_ids.length > 0
          ? task.reported_to_ids
          : task.reported_to_id != null
            ? [task.reported_to_id]
            : [];
    return Array.from(
      new Set(
        raw
          .map((id) => Number(id))
          .filter((id) => Number.isInteger(id) && id > 0),
      ),
    );
  }

  /**
   * Centralized Task Workflow State Machine & Transition Validator.
   * Enforces sequence rules, role permissions, mandatory reasons, and administrative overrides.
   */
  public validateStatusTransition(
    task: Task,
    nextStatus: TaskStatus,
    currentUser: User,
    options?: {
      reason?: string;
      notes?: string;
      admin_override?: boolean;
      force_complete?: boolean;
    },
  ): { isOverride: boolean; transitionReason?: string } {
    const oldStatus = task.status;
    if (oldStatus === nextStatus) {
      return { isOverride: false };
    }

    const currentUserId = Number(currentUser.id);
    const role = String(currentUser.role || "").toLowerCase();
    const isAdmin =
      role === UserRole.SUPER_ADMIN.toLowerCase() ||
      role === UserRole.ADMIN.toLowerCase();
    const isAssignee = this.isTaskAssignee(task, currentUserId);
    const isCreator = Number(task.created_by_id) === currentUserId;
    const reporterIds = this.getReporterIds(task);
    const isReporter = reporterIds.includes(currentUserId);
    const approvers = Array.isArray(task.approval_required_user_ids)
      ? task.approval_required_user_ids
          .map((v) => Number(v))
          .filter((v) => !isNaN(v))
      : [];
    const isApprover = approvers.includes(currentUserId);
    const isManagement = isAdmin || isCreator || isReporter;

    const rawReason = (
      options?.reason ||
      options?.notes ||
      (options as any)?.note ||
      ""
    ).trim();

    // 1. Handle Administrative Override
    if (options?.admin_override) {
      if (!isAdmin) {
        throw new ForbiddenException(
          "Administrative status overrides can only be performed by administrators.",
        );
      }
      if (!rawReason) {
        throw new BadRequestException(
          "A mandatory reason is required for administrative status overrides.",
        );
      }
      return { isOverride: true, transitionReason: rawReason };
    }

    // 2. Allowed Transitions Map by Workflow Type
    const isApprovalWorkflow =
      task.workflow_type === TaskWorkflowType.APPROVAL_REQUIRED;

    let allowedTransitions: Record<TaskStatus, TaskStatus[]>;

    if (isApprovalWorkflow) {
      // Approval-Based Workflow:
      // Assigned (Open) -> In Progress -> Pending Approval -> Approved -> Completed -> Closed
      // Rejection: Pending Approval -> Rejected -> In Progress -> Pending Approval
      // Blocked: In Progress -> Blocked -> In Progress
      // Reopening: Closed -> In Progress (or Open)
      // Cancellation: Active states -> Cancelled
      allowedTransitions = {
        [TaskStatus.DRAFT]: [TaskStatus.OPEN],
        [TaskStatus.OPEN]: [TaskStatus.IN_PROGRESS, TaskStatus.CANCELLED],
        [TaskStatus.IN_PROGRESS]: [
          TaskStatus.PENDING_APPROVAL,
          TaskStatus.BLOCKED,
          TaskStatus.CANCELLED,
        ],
        [TaskStatus.BLOCKED]: [TaskStatus.IN_PROGRESS, TaskStatus.CANCELLED],
        [TaskStatus.PENDING_APPROVAL]: [
          TaskStatus.APPROVED,
          TaskStatus.REJECTED,
          TaskStatus.IN_PROGRESS,
        ],
        [TaskStatus.REJECTED]: [TaskStatus.IN_PROGRESS, TaskStatus.CANCELLED],
        [TaskStatus.APPROVED]: [TaskStatus.COMPLETED, TaskStatus.CANCELLED],
        [TaskStatus.COMPLETED]: [TaskStatus.CLOSED, TaskStatus.IN_PROGRESS],
        [TaskStatus.CLOSED]: [TaskStatus.IN_PROGRESS, TaskStatus.OPEN],
        [TaskStatus.CANCELLED]: [],
      };
    } else {
      // Standard Workflow:
      // Assigned (Open) -> In Progress -> Completed -> Closed
      // Blocked: In Progress -> Blocked -> In Progress
      // Reopening: Closed -> In Progress (or Open)
      // Cancellation: Active states -> Cancelled
      allowedTransitions = {
        [TaskStatus.DRAFT]: [TaskStatus.OPEN],
        [TaskStatus.OPEN]: [TaskStatus.IN_PROGRESS, TaskStatus.CANCELLED],
        [TaskStatus.IN_PROGRESS]: [
          TaskStatus.COMPLETED,
          TaskStatus.BLOCKED,
          TaskStatus.CANCELLED,
        ],
        [TaskStatus.BLOCKED]: [TaskStatus.IN_PROGRESS, TaskStatus.CANCELLED],
        [TaskStatus.COMPLETED]: [TaskStatus.CLOSED, TaskStatus.IN_PROGRESS],
        [TaskStatus.CLOSED]: [TaskStatus.IN_PROGRESS, TaskStatus.OPEN],
        [TaskStatus.CANCELLED]: [],
        [TaskStatus.PENDING_APPROVAL]: [],
        [TaskStatus.APPROVED]: [],
        [TaskStatus.REJECTED]: [],
      };
    }

    const validNextList = allowedTransitions[oldStatus] || [];
    if (!validNextList.includes(nextStatus)) {
      throw new ConflictException(
        `Invalid status transition from '${oldStatus}' to '${nextStatus}' in ${task.workflow_type} workflow.`,
      );
    }

    // 3. Permission checks per transition
    // A. Submitting for Approval (IN_PROGRESS -> PENDING_APPROVAL)
    if (nextStatus === TaskStatus.PENDING_APPROVAL) {
      if (!isAssignee && !isAdmin) {
        throw new ForbiddenException(
          "Only assignees assigned to this task can submit it for approval.",
        );
      }
    }

    // B. Approving / Rejecting (PENDING_APPROVAL -> APPROVED, REJECTED, or IN_PROGRESS via rejection)
    if (
      oldStatus === TaskStatus.PENDING_APPROVAL &&
      (nextStatus === TaskStatus.APPROVED ||
        nextStatus === TaskStatus.REJECTED ||
        nextStatus === TaskStatus.IN_PROGRESS)
    ) {
      const canApprove =
        isAdmin || isApprover || (approvers.length === 0 && (isCreator || isReporter));
      if (!canApprove) {
        throw new ForbiddenException(
          "Only authorized approvers or administrators can approve or reject tasks.",
        );
      }
      if (
        (nextStatus === TaskStatus.REJECTED || nextStatus === TaskStatus.IN_PROGRESS) &&
        !rawReason
      ) {
        throw new BadRequestException(
          "A mandatory rejection reason is required when rejecting a task.",
        );
      }
    }

    // Decision #3: Block completing or closing a parent task if any of its subtasks are incomplete
    if (nextStatus === TaskStatus.COMPLETED || nextStatus === TaskStatus.CLOSED) {
      const totalSubtasks = Number(task.subtasks_total_count || 0);
      const completedSubtasks = Number(task.subtasks_completed_count || 0);
      if (totalSubtasks > 0 && completedSubtasks < totalSubtasks) {
        const isAllowedOverride =
          options?.admin_override || (isAdmin && options?.force_complete);
        if (!isAllowedOverride) {
          const incomplete = totalSubtasks - completedSubtasks;
          throw new BadRequestException(
            `Cannot ${nextStatus === TaskStatus.CLOSED ? "close" : "complete"} parent task because ${incomplete} subtask(s) are incomplete. Complete all subtasks first or use administrative override.`,
          );
        }
      }
    }

    // C. Approved to Completed (APPROVED -> COMPLETED)
    if (oldStatus === TaskStatus.APPROVED && nextStatus === TaskStatus.COMPLETED) {
      if (!isAssignee && !isAdmin) {
        throw new ForbiddenException(
          "Only the assigned user or an administrator can move an approved task to completed.",
        );
      }
    }

    // D. In Progress to Completed in Standard Workflow
    if (oldStatus === TaskStatus.IN_PROGRESS && nextStatus === TaskStatus.COMPLETED) {
      if (!isAssignee && !isAdmin) {
        throw new ForbiddenException(
          "Only the assigned user or an administrator can mark tasks as completed.",
        );
      }
    }

    // E. Rejection to In Progress (REJECTED -> IN_PROGRESS)
    if (oldStatus === TaskStatus.REJECTED && nextStatus === TaskStatus.IN_PROGRESS) {
      if (!isAssignee && !isAdmin) {
        throw new ForbiddenException(
          "Only the assigned user or an administrator can return a rejected task to In Progress.",
        );
      }
    }

    // F. Blocking (IN_PROGRESS -> BLOCKED)
    if (nextStatus === TaskStatus.BLOCKED) {
      if (!isAssignee && !isAdmin) {
        throw new ForbiddenException(
          "Only the assigned user or an administrator can block this task.",
        );
      }
      if (!rawReason) {
        throw new BadRequestException(
          "A mandatory blocking reason is required to block a task.",
        );
      }
    }

    // G. Unblocking (BLOCKED -> IN_PROGRESS)
    if (oldStatus === TaskStatus.BLOCKED && nextStatus === TaskStatus.IN_PROGRESS) {
      if (!isAssignee && !isAdmin) {
        throw new ForbiddenException(
          "Only the assigned user or an administrator can unblock this task.",
        );
      }
    }

    // H. Closing (COMPLETED -> CLOSED)
    if (nextStatus === TaskStatus.CLOSED) {
      if (!isCreator && !isAdmin) {
        throw new ForbiddenException(
          "Only the task creator or administrator can formally close completed tasks.",
        );
      }
    }

    // I. Reopening (CLOSED -> IN_PROGRESS / OPEN, or COMPLETED -> IN_PROGRESS)
    if (
      (oldStatus === TaskStatus.CLOSED &&
        (nextStatus === TaskStatus.IN_PROGRESS || nextStatus === TaskStatus.OPEN)) ||
      (oldStatus === TaskStatus.COMPLETED && nextStatus === TaskStatus.IN_PROGRESS)
    ) {
      if (!isCreator && !isAdmin) {
        throw new ForbiddenException(
          "Only the task creator or administrator can reopen tasks.",
        );
      }
      if (!rawReason) {
        throw new BadRequestException(
          "A mandatory reopening reason is required to reopen a task.",
        );
      }
    }

    // J. Cancellation (Any active -> CANCELLED)
    if (nextStatus === TaskStatus.CANCELLED) {
      if (!isManagement) {
        throw new ForbiddenException(
          "Only creators, managers, or administrators can cancel tasks.",
        );
      }
      if (!rawReason) {
        throw new BadRequestException(
          "A mandatory cancellation reason is required to cancel a task.",
        );
      }
    }

    // 4. MoV completeness check when transitioning to COMPLETED (multi-assignee tasks only)
    if (nextStatus === TaskStatus.COMPLETED && !options?.force_complete) {
      const completion = this.getMovCompletionSummary(
        task,
        options?.notes || task.last_progress_notes || "",
      );
      if (completion.isMultiAssignee && completion.incompleteAssigneeCount > 0) {
        throw new ConflictException({
          code: "INCOMPLETE_MOV_CONFIRMATION_REQUIRED",
          message: `${completion.incompleteAssigneeCount} assignees still have incomplete MOVs.`,
          incomplete_assignee_count: completion.incompleteAssigneeCount,
        });
      }
    }

    return { isOverride: false, transitionReason: rawReason || undefined };
  }

  public canChangeTaskStatus(
    task: Task,
    currentUser: User,
    nextStatus: TaskStatus,
    options?: {
      reason?: string;
      notes?: string;
      admin_override?: boolean;
      force_complete?: boolean;
    },
  ): boolean {
    try {
      this.validateStatusTransition(task, nextStatus, currentUser, options);
      return true;
    } catch {
      return false;
    }
  }

  public assertTaskStatusChangeAllowed(
    task: Task,
    currentUser: User,
    nextStatus: TaskStatus,
    options?: {
      reason?: string;
      notes?: string;
      admin_override?: boolean;
      force_complete?: boolean;
    },
  ): { isOverride: boolean; transitionReason?: string } {
    return this.validateStatusTransition(task, nextStatus, currentUser, options);
  }

  private async getTaskScope(
    user: User,
  ): Promise<"org" | "department" | "team" | "self"> {
    const permissions = await this.permissionsService.getUserPermissions(
      Number(user.id),
    );
    const deptKey =
      user.department &&
      permissions?.[user.department] &&
      permissions[user.department]?.tasks
        ? user.department
        : null;
    const modulePermissions =
      (deptKey ? permissions?.[deptKey]?.tasks : null) ||
      permissions?.admin?.tasks ||
      permissions?.tasking?.tasks ||
      permissions?.tasks ||
      {};
    const reports = modulePermissions?.reports || {};
    if (reports.view_all === true) return "org";
    if (reports.view_dept === true) return "department";
    if (reports.view_team === true) return "team";
    if (reports.view_own === true) return "self";

    // Fallback based on role if no explicit scope is defined in reports
    if (user.role === UserRole.SUPER_ADMIN || user.role === UserRole.ADMIN) {
      return "org";
    }
    if (
      (user.role === UserRole.MANAGER || user.role === UserRole.DEPT_HEAD) &&
      user.department
    ) {
      return "department";
    }
    if (user.role === UserRole.TEAM_LEAD) {
      return "team";
    }

    return "self";
  }

  private async getTaskPermissionsForUser(user: User): Promise<{
    canView: boolean;
    canCreate: boolean;
    canUpdate: boolean;
    canDelete: boolean;
    canAssign: boolean;
    canApprove: boolean;
    canComplete: boolean;
    canEditCompleted: boolean;
    reportScope: "org" | "department" | "team" | "self";
  }> {
    const permissions = await this.permissionsService.getUserPermissions(
      Number(user.id),
    );
    const deptKey =
      user.department && permissions?.[user.department]?.tasks
        ? user.department
        : null;
    const modulePermissions =
      (deptKey ? permissions?.[deptKey]?.tasks : null) ||
      permissions?.admin?.tasks ||
      permissions?.tasking?.tasks ||
      permissions?.tasks ||
      {};
    const reports = modulePermissions?.reports || {};
    const actions =
      reports && Object.keys(reports).length > 0 ? reports : modulePermissions;
    let scope: "org" | "department" | "team" | "self" = "self";
    if (reports.view_all === true) {
      scope = "org";
    } else if (reports.view_dept === true) {
      scope = "department";
    } else if (reports.view_team === true) {
      scope = "team";
    } else if (reports.view_own === true) {
      scope = "self";
    } else {
      // Fallback based on role if no explicit scope is defined in reports
      if (user.role === UserRole.SUPER_ADMIN || user.role === UserRole.ADMIN) {
        scope = "org";
      } else if (
        (user.role === UserRole.MANAGER || user.role === UserRole.DEPT_HEAD) &&
        user.department
      ) {
        scope = "department";
      } else if (user.role === UserRole.TEAM_LEAD) {
        scope = "team";
      }
    }
    const canViewBase = actions.view === true;
    const canViewReports =
      reports.view_all === true ||
      reports.view_dept === true ||
      reports.view_team === true ||
      reports.view_own === true;
    const canUpdate =
      actions.update === true || permissions?.super_admin === true;
    const canEditCompleted =
      actions.edit_completed === true ||
      actions.update === true ||
      permissions?.super_admin === true;
    return {
      canView:
        canViewBase || canViewReports || permissions?.super_admin === true,
      canCreate: actions.create === true || permissions?.super_admin === true,
      canUpdate,
      canDelete: actions.delete === true || permissions?.super_admin === true,
      canAssign: actions.assign === true || permissions?.super_admin === true,
      canApprove: actions.approve === true || permissions?.super_admin === true,
      canComplete:
        actions.complete === true || permissions?.super_admin === true,
      canEditCompleted,
      reportScope: scope,
    };
  }

  private async upsertTaskApprovalState(task: Task): Promise<void> {
    if (!task || !task.id) {
      return;
    }
    const approvalStatusCandidates: TaskStatus[] = [
      TaskStatus.PENDING_APPROVAL,
      TaskStatus.APPROVED,
      TaskStatus.REJECTED,
    ];
    const existing = await this.taskApprovalRepo.findOne({
      where: { task_id: task.id },
    });
    let approvalStatus: TaskStatus | null = null;
    if (approvalStatusCandidates.includes(task.status)) {
      approvalStatus = task.status;
    } else if (
      task.status === TaskStatus.CLOSED &&
      existing?.approval_status === TaskStatus.APPROVED
    ) {
      approvalStatus = TaskStatus.APPROVED;
    } else {
      approvalStatus = null;
    }
    const record =
      existing ??
      this.taskApprovalRepo.create({
        task_id: task.id,
      });
    record.approval_required_user_ids =
      task.approval_required_user_ids ??
      record.approval_required_user_ids ??
      null;
    record.approval_due_date = task.approval_due_date ?? null;
    record.approved_by_id =
      task.approved_by_id ?? record.approved_by_id ?? null;
    record.rejected_by_id =
      task.rejected_by_id ?? record.rejected_by_id ?? null;
    record.approval_status = approvalStatus;
    await this.taskApprovalRepo.save(record);
  }

  private async setTaskApprovalMeta(
    taskId: number,
    meta:
      | {
          user_id: number;
          decision: "approved" | "rejected" | "pending";
          decided_at?: Date;
        }[]
      | null,
  ): Promise<void> {
    if (!taskId) return;
    const existing = await this.taskApprovalRepo.findOne({
      where: { task_id: taskId },
    });
    const record =
      existing ??
      this.taskApprovalRepo.create({
        task_id: taskId,
      });
    record.approvals_meta = meta;
    await this.taskApprovalRepo.save(record);
  }

  private async applyRoleFilters(
    qb: SelectQueryBuilder<Task>,
    user?: User,
    reportingUserIds: number[] = [],
  ): Promise<void> {
    if (!user) return;

    qb.andWhere(
      new Brackets((mainQb) => {
        this.applyRoleFiltersWithoutBrackets(mainQb, user, reportingUserIds);
      }),
    );
  }

  private applyRoleFiltersWithoutBrackets(
    qb: any, // Using any for flexibility since it's a query builder sub-query
    user?: User,
    reportingUserIds: number[] = [],
  ): void {
    if (!user) return;

    // A. Super Admin & Admin: Always see all tasks
    const roleStr = String(user.role).toLowerCase();
    if (roleStr === UserRole.SUPER_ADMIN || roleStr === UserRole.ADMIN) {
      qb.where("1=1");
      return;
    }

    // B. Required Approver: See tasks they need to approve (even across departments)
    qb.where(
      "task.approval_required_user_ids @> ARRAY[:userId]::int[]",
      {
        userId: user.id,
      },
    );

    // C. Direct Involvement: See tasks where user is assigned, creator, or reporter (regardless of department)
    qb.orWhere("task.assigned_user_ids @> ARRAY[:userId]::int[]", {
      userId: user.id,
    });
    qb.orWhere("task.created_by_id = :userId", { userId: user.id });
    // Match if user is among any of the multiple reporting managers assigned to this task
    qb.orWhere(
      "(task.reported_to @> ARRAY[:userId]::int[] OR task.reported_to_ids @> ARRAY[:userId]::int[])",
      { userId: user.id },
    );

    // Subtask Assignee Involvement: See tasks where user is assigned to any subtask
    qb.orWhere(
      `EXISTS (
        SELECT 1 FROM task_subtasks sub
        WHERE sub.task_id = task.id
          AND (
            sub.assigned_user_ids @> ARRAY[:userId]::int[]
            OR EXISTS (
              SELECT 1 FROM jsonb_array_elements(COALESCE(sub.assigned_users_meta, '[]'::jsonb)) AS sub_assignee
              WHERE (sub_assignee->>'user_id')::int = :userId
            )
          )
      )`,
      { userId: user.id },
    );

    if (reportingUserIds.length > 0) {
      qb.orWhere("task.assigned_user_ids && :reportingUserIds::int[]", {
        reportingUserIds,
      });
      qb.orWhere(
        `EXISTS (
          SELECT 1
          FROM jsonb_array_elements(COALESCE(task.assigned_users_meta, '[]'::jsonb)) AS report_assignee
          WHERE (report_assignee->>'user_id')::int = ANY(:reportingUserIds::int[])
        )`,
        { reportingUserIds },
      );
    }

    // D. Role-based Department Visibility: Leaders see all tasks within their department
    const leadershipRoles = [
      UserRole.DEPT_HEAD,
      UserRole.MANAGER,
      UserRole.ASSISTANT_MANAGER,
      UserRole.TEAM_LEAD,
      UserRole.COORDINATOR,
      UserRole.SYSTEM_ADMIN,
    ];

    if (
      user.department &&
      roleStr &&
      leadershipRoles.map((r) => r.toLowerCase()).includes(roleStr)
    ) {
      qb.orWhere("task.department = :userDept", {
        userDept: user.department.toLowerCase(),
      });

      // E. Cross-department visibility for Managers:
      // If a task is assigned to a user who belongs to the manager's department,
      // the manager should see it even if the task's primary department is different.
      qb.orWhere("task.assigned_users_meta @> :deptMeta::jsonb", {
        deptMeta: JSON.stringify([
          { department: String(user.department).toLowerCase() },
        ]),
      });
    }
  }

  /**
   * Assigned-to-team = tasks assigned to people in my reporting tree
   * (managers / user_managers), not everyone in my department.
   */
  private async applyAssignedToTeamFilter(
    qb: SelectQueryBuilder<Task>,
    currentUser: User,
    paramSuffix = "",
  ): Promise<void> {
    await this.dataScopeService.applyReportingTeamFilter(qb, currentUser.id, {
      intArrayColumn: "task.assigned_user_ids",
      jsonbUserIdsColumn: "task.assigned_users_meta",
      paramKey: `taskTeam${paramSuffix}`,
    });
  }

  private async applyDirectReportsTaskFilter(
    qb: SelectQueryBuilder<Task>,
    currentUser: User,
    paramSuffix = "",
    directReportIds?: number[],
  ): Promise<number[]> {
    const reportIds =
      directReportIds ??
      (await this.dataScopeService.getDirectReportIds(currentUser.id));
    this.dataScopeService.applyUserIdsFilter(qb, reportIds, {
      intArrayColumn: "task.assigned_user_ids",
      jsonbUserIdsColumn: "task.assigned_users_meta",
      paramKey: `directReports${paramSuffix}`,
    });
    return reportIds;
  }

  /**
   * Excludes tasks assigned to any of the given user IDs (negation of the
   * assignee match used by applyUserIdsFilter). Unassigned tasks always pass.
   * Used by the "Assigned by Me" tab so tasks a manager assigns to their
   * direct reports are classified under the Team tab only.
   */
  private applyNotAssignedToUsersFilter(
    qb: SelectQueryBuilder<Task>,
    userIds: number[],
    paramSuffix = "",
  ): void {
    const ids = Array.from(
      new Set(
        (userIds || [])
          .map((id) => Number(id))
          .filter((id) => Number.isInteger(id) && id > 0),
      ),
    );
    if (ids.length === 0) return;

    const key = `notAssignedUsers${paramSuffix}`;
    const alias = `_notAssignee${paramSuffix}`;
    qb.andWhere(
      `NOT (
        COALESCE(task.assigned_user_ids, '{}'::int[]) && :${key}::int[]
        OR EXISTS (
          SELECT 1
          FROM jsonb_array_elements(COALESCE(task.assigned_users_meta, '[]'::jsonb)) AS ${alias}
          WHERE (${alias}->>'user_id')::int = ANY(:${key}::int[])
        )
      )`,
      { [key]: ids },
    );
  }

  private applyApprovalResponsibilityFilter(
    qb: SelectQueryBuilder<Task>,
    currentUser: User,
    paramSuffix = "",
  ): void {
    const workflowParam = `approvalWorkflow${paramSuffix}`;
    const userParam = `approvalUser${paramSuffix}`;
    const excludedStatusesParam = `excludedApprovalStatuses${paramSuffix}`;
    qb.andWhere(`task.workflow_type = :${workflowParam}`, {
      [workflowParam]: TaskWorkflowType.APPROVAL_REQUIRED,
    });
    qb.andWhere(
      `task.approval_required_user_ids @> ARRAY[:${userParam}]::int[]`,
      { [userParam]: currentUser.id },
    );
    // Approval-based tasks should not appear in the Approver's Approvals tab before an approval request is submitted.
    // Before submission, tasks remain in normal status (open, in_progress, blocked) and are not treated as pending approval.
    qb.andWhere(
      `task.status NOT IN (:...${excludedStatusesParam})`,
      {
        [excludedStatusesParam]: [
          TaskStatus.DRAFT,
          TaskStatus.OPEN,
          TaskStatus.IN_PROGRESS,
          TaskStatus.BLOCKED,
          TaskStatus.CANCELLED,
        ],
      },
    );
  }

  private applyDepartmentReportVisibility(
    qb: any,
    currentUser: User,
    paramSuffix: string,
  ): void {
    // Callers gate this expansion on view_dept; department membership alone is not access.
    const department = String(currentUser.department || "").toLowerCase();
    if (!department) return;

    qb.orWhere(
      new Brackets((departmentQb) => {
        departmentQb.where(`task.department = :reportDepartment${paramSuffix}`, {
          [`reportDepartment${paramSuffix}`]: department,
        });
        departmentQb.orWhere(
          `task.assigned_users_meta @> :reportDepartmentMeta${paramSuffix}::jsonb`,
          {
            [`reportDepartmentMeta${paramSuffix}`]: JSON.stringify([
              { department },
            ]),
          },
        );
      }),
    );
  }

  private async applyViewTypeFilter(
    qb: SelectQueryBuilder<Task>,
    viewType: string | undefined,
    currentUser?: User,
    directReportIds?: number[],
  ): Promise<void> {
    if (!viewType || !currentUser) return;

    if (viewType === "created") {
      qb.andWhere("task.created_by_id = :currentUserId", {
        currentUserId: currentUser.id,
      });
      return;
    }

    if (viewType === "assigned") {
      qb.andWhere(
        new Brackets((dqb) => {
          dqb.where(
            "task.assigned_user_ids @> ARRAY[:currentUserId]::int[]",
            { currentUserId: currentUser.id },
          );
          dqb.orWhere("task.assigned_users_meta @> :metaObj::jsonb", {
            metaObj: JSON.stringify([{ user_id: currentUser.id }]),
          });
        }),
      );
      return;
    }

    if (viewType === "assigned_to_team") {
      await this.applyAssignedToTeamFilter(qb, currentUser, "View");
      return;
    }

    if (viewType === "direct_reports") {
      await this.applyDirectReportsTaskFilter(
        qb,
        currentUser,
        "View",
        directReportIds,
      );
      return;
    }

    if (viewType === "approval_tasks") {
      this.applyApprovalResponsibilityFilter(qb, currentUser, "View");
      return;
    }

    if (viewType === "all") {
      // "All Tasks": view all tasks within the user's role access scope
      return;
    }

    if (viewType === "other_tasks") {
      // "Assigned by Me": tasks created by the current user
      qb.andWhere("task.created_by_id = :currentUserId", {
        currentUserId: currentUser.id,
      });
      return;
    }
  }

  /**
   * Department filter: load users of that department, then match tasks where
   * creator OR any assignee is among those user ids.
   */
  private async applyDepartmentUsersFilter(
    qb: SelectQueryBuilder<Task>,
    department: string | undefined,
    paramSuffix = "",
  ): Promise<void> {
    if (!department || String(department).trim() === "") return;

    const lowerDept = String(department).trim().toLowerCase();
    const rows = await this.userRepo
      .createQueryBuilder("u")
      .select("u.id", "id")
      .where("u.department = :dept", { dept: lowerDept })
      .andWhere("(u.isActive = true OR u.isActive IS NULL)")
      .andWhere("(u.is_archived = false OR u.is_archived IS NULL)")
      .getRawMany();

    const deptUserIds = rows
      .map((r) => Number(r.id))
      .filter((id) => Number.isInteger(id) && id > 0);

    if (deptUserIds.length === 0) {
      qb.andWhere("1=0");
      return;
    }

    const idsKey = `deptUserIds${paramSuffix}`;
    const arrKey = `deptUserIdsArr${paramSuffix}`;

    qb.andWhere(
      new Brackets((dqb) => {
        dqb.where(`task.created_by_id IN (:...${idsKey})`, {
          [idsKey]: deptUserIds,
        });
        dqb.orWhere(`task.assigned_user_ids && :${arrKey}::int[]`, {
          [arrKey]: deptUserIds,
        });
        dqb.orWhere(
          `EXISTS (
            SELECT 1
            FROM jsonb_array_elements(COALESCE(task.assigned_users_meta, '[]'::jsonb)) AS assignee
            WHERE (assignee->>'user_id')::int IN (:...${idsKey})
          )`,
          { [idsKey]: deptUserIds },
        );
      }),
    );
  }

  private async getAssignedUsersMeta(
    userIds?: number[],
  ): Promise<
    { user_id: number; department: Department; name: string }[] | null
  > {
    if (!Array.isArray(userIds) || userIds.length === 0) {
      return null;
    }
    const numericIds = userIds
      .map((id) => Number(id))
      .filter((id) => !isNaN(id));
    if (numericIds.length === 0) {
      return null;
    }
    const users = await this.userRepo
      .createQueryBuilder("user")
      .where("user.id IN (:...ids)", { ids: numericIds })
      .getMany();
    return users.map((u) => ({
      user_id: u.id,
      department: u.department,
      name:
        `${u.first_name || ""} ${u.last_name || ""}`.trim() ||
        u.email ||
        `User #${u.id}`,
    }));
  }

  /**
   * Retrieves all reporting manager IDs for the specified user IDs.
   * Traverses both the DMS User Management many-to-many relation (`assignee.managers` from the `user_managers` table)
   * and the legacy direct `assignee.manager_id` foreign key.
   * Validates that each manager is active (`isActive !== false`) and not archived (`is_archived === false`).
   * Returns a deduplicated array of active reporting manager IDs.
   *
   * @param userIds List of assigned user IDs
   * @returns Array of unique manager IDs
   */
  private async getReportingManagerIds(
    userIds?: number[] | null,
  ): Promise<number[]> {
    if (!Array.isArray(userIds) || userIds.length === 0) return [];
    const numericUserIds = userIds
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id) && id > 0);
    if (numericUserIds.length === 0) return [];

    // Query assignees along with their configured managers from the DMS user management relation
    const assignees = await this.userRepo.find({
      where: { id: In(numericUserIds) },
      relations: ["managers"],
    });

    const managerIds: number[] = [];
    for (const assignee of assignees) {
      // 1. Collect managers from the user_managers join table (configured via DMS Menu)
      if (Array.isArray(assignee.managers) && assignee.managers.length > 0) {
        for (const m of assignee.managers) {
          if (
            m?.id &&
            Number.isInteger(Number(m.id)) &&
            Number(m.id) > 0 &&
            !m.is_archived &&
            m.isActive !== false
          ) {
            managerIds.push(Number(m.id));
          }
        }
      }
      // 2. Collect manager from legacy manager_id column
      if (
        assignee.manager_id &&
        Number.isInteger(Number(assignee.manager_id)) &&
        Number(assignee.manager_id) > 0
      ) {
        managerIds.push(Number(assignee.manager_id));
      }
    }

    if (managerIds.length === 0) return [];

    // Verify all collected managers are valid, active, and not archived in the user table
    const validManagers = await this.userRepo.find({
      where: {
        id: In(Array.from(new Set(managerIds))),
        is_archived: false,
        isActive: true,
      },
      select: ["id"],
    });
    const validIdSet = new Set(validManagers.map((u) => u.id));
    const result: number[] = [];
    for (const id of managerIds) {
      if (validIdSet.has(id) && !result.includes(id)) {
        result.push(id);
      }
    }
    return result;
  }

  /**
   * Helper to retrieve the primary (first) reporting manager ID for a list of user IDs.
   * Used for backward compatibility with systems expecting a single manager ID.
   */
  private async getPrimaryAssigneeManagerId(
    userIds?: number[] | null,
  ): Promise<number | null> {
    const ids = await this.getReportingManagerIds(userIds);
    return ids.length > 0 ? ids[0] : null;
  }

  /**
   * Resolves the reporting manager IDs for a task create/update/assign operation.
   * Priority:
   * 1. Automatically derives all reporting managers configured for the assigned users in DMS.
   * 2. Falls back to explicit DTO reporter IDs if no managers were found or assignees have none.
   * 3. Falls back to existing task reporting managers during update/reassign.
   *
   * Sets both `reported_to` and `reported_to_ids` as arrays of manager IDs, eliminating the need
   * for a separate `reported_to_users_meta` column.
   */
  private async resolveReportingManagers(
    dto: {
      reported_to?: number[] | number;
      reported_to_ids?: number[];
      reported_to_id?: number;
      assigned_users?: number[];
    },
    existingTask?: Task,
  ): Promise<{
    reported_to: number[] | null;
    reported_to_ids: number[] | null;
    reported_to_id: number | null;
  }> {
    let resolvedIds: number[] = [];

    // 1. If assigned users are present, automatically derive reporting managers
    // from the user management relationships configured in DMS.
    if (Array.isArray(dto.assigned_users) && dto.assigned_users.length > 0) {
      resolvedIds = await this.getReportingManagerIds(dto.assigned_users);
    }

    // 2. If no managers were found from assigned users (or assigned users was not provided/had no managers),
    // check explicit reporting managers from DTO
    if (resolvedIds.length === 0) {
      if (Array.isArray(dto.reported_to_ids) && dto.reported_to_ids.length > 0) {
        resolvedIds = dto.reported_to_ids
          .map((id) => Number(id))
          .filter((id) => Number.isInteger(id) && id > 0);
      } else if (Array.isArray(dto.reported_to) && dto.reported_to.length > 0) {
        resolvedIds = dto.reported_to
          .map((id) => Number(id))
          .filter((id) => Number.isInteger(id) && id > 0);
      } else if (dto.reported_to != null && Number(dto.reported_to) > 0) {
        resolvedIds = [Number(dto.reported_to)];
      } else if (dto.reported_to_id != null && Number(dto.reported_to_id) > 0) {
        resolvedIds = [Number(dto.reported_to_id)];
      }
    }

    // 3. Fallback to existing task's reporting managers or existing assignees
    if (resolvedIds.length === 0 && existingTask) {
      if (
        Array.isArray(existingTask.reported_to) &&
        existingTask.reported_to.length > 0
      ) {
        resolvedIds = existingTask.reported_to;
      } else if (
        Array.isArray(existingTask.reported_to_ids) &&
        existingTask.reported_to_ids.length > 0
      ) {
        resolvedIds = existingTask.reported_to_ids;
      } else if (
        existingTask.reported_to_id != null &&
        Number(existingTask.reported_to_id) > 0
      ) {
        resolvedIds = [Number(existingTask.reported_to_id)];
      } else if (
        Array.isArray(existingTask.assigned_user_ids) &&
        existingTask.assigned_user_ids.length > 0
      ) {
        resolvedIds = await this.getReportingManagerIds(existingTask.assigned_user_ids);
      }
    }

    const uniqueIds = Array.from(
      new Set(
        resolvedIds
          .map((id) => Number(id))
          .filter((id) => Number.isInteger(id) && id > 0),
      ),
    );
    const primaryId = uniqueIds.length > 0 ? uniqueIds[0] : null;
    return {
      reported_to: uniqueIds.length > 0 ? uniqueIds : null,
      reported_to_ids: uniqueIds.length > 0 ? uniqueIds : null,
      reported_to_id: primaryId,
    };
  }

  /** System/cron task creation — no permission checks; created_by is null. */
  async createSystemTask(dto: CreateTaskDto): Promise<Task> {
    return this.createInternal(dto, null);
  }

  async create(dto: CreateTaskDto, currentUser: User): Promise<Task> {
    return this.createInternal(dto, currentUser);
  }

  private async createInternal(
    dto: CreateTaskDto,
    currentUser: User | null,
  ): Promise<Task> {
    try {
      const assignedUsersMeta = await this.getAssignedUsersMeta(
        dto.assigned_users,
      );
      const assignedUserIds = new Set(
        (dto.assigned_users || []).map((id) => Number(id)),
      );
      const movAssignments = Array.isArray(dto.mov_assignments)
        ? dto.mov_assignments.filter(
            (item) =>
              Number.isInteger(Number(item.mov_index)) &&
              (item.user_id == null || assignedUserIds.has(Number(item.user_id))),
          )
        : [];

      // Handle MOV checklist - store only in mov_items, not in description
      let movItemsFromDto: string[] = [];
      if (dto.mov_checklist && dto.mov_checklist.length > 0) {
        movItemsFromDto = dto.mov_checklist.map((item) => item.text);
      }

      const { reported_to_ids, reported_to_id, reported_to } =
        await this.resolveReportingManagers(dto);

      const task = this.taskRepo.create({
        title: dto.title,
        description: dto.description || "",
        department: dto.department,
        priority: dto.priority,
        workflow_type: dto.workflow_type || TaskWorkflowType.STANDARD,
        task_type: dto.task_type || TaskType.ONE_TIME,
        start_date: dto.start_date ? new Date(dto.start_date) : null,
        due_date: dto.due_date ? new Date(dto.due_date) : null,
        original_due_date: dto.original_due_date
          ? new Date(dto.original_due_date)
          : dto.due_date
            ? new Date(dto.due_date)
            : null,
        project_id: dto.project_id || null,
        project_name: dto.project_name || null,
        initiative_id: await this.resolveNewInitiativeId(dto.initiative_id),
        recurrence_rule: dto.recurrence_rule || null,
        recurrence_next_date:
          dto.task_type === TaskType.RECURRING &&
          dto.start_date &&
          dto.recurrence_rule
            ? this.getNextOccurrence(
                new Date(dto.start_date),
                dto.recurrence_rule,
              )
            : dto.recurrence_next_date
              ? new Date(dto.recurrence_next_date)
              : null,
        recurrence_end_type: dto.recurrence_end_type || RecurrenceEndType.NEVER,
        recurrence_end_date: dto.recurrence_end_date
          ? new Date(dto.recurrence_end_date)
          : null,
        recurrence_end_occurrences: dto.recurrence_end_occurrences || null,
        reported_to: reported_to_ids,
        reported_to_id,
        reported_to_ids,
        created_by_id: currentUser?.id ?? null,
        assigned_user_ids: Array.isArray(dto.assigned_users)
          ? dto.assigned_users
          : null,
        assigned_users_meta: assignedUsersMeta,
        mov_assignments: movAssignments,
        approval_required_user_ids: Array.isArray(
          dto.approval_required_user_ids,
        )
          ? dto.approval_required_user_ids
          : null,
        approval_due_date:
          dto.workflow_type === TaskWorkflowType.APPROVAL_REQUIRED &&
          dto.approval_due_date
            ? new Date(dto.approval_due_date)
            : null,
        mov_items: movItemsFromDto.length > 0 ? movItemsFromDto : null,
        source: dto.source || null,
        source_id: dto.source_id != null ? Number(dto.source_id) : null,
        // Optional chat linkage — only set when provided (columns are nullable)
        ...(dto.source_chat_id
          ? { source_chat_id: String(dto.source_chat_id).trim() || null }
          : {}),
        ...(dto.source_message_id
          ? {
              source_message_id: String(dto.source_message_id).trim() || null,
            }
          : {}),
      });

      delete (task as any).activities;
      delete (task as any).attachments;
      delete (task as any).comments;
      delete (task as any).time_entries;
      delete (task as any).due_date_extensions;
      const saved = await this.taskRepo.save(task);
      if (saved.workflow_type === TaskWorkflowType.APPROVAL_REQUIRED) {
        await this.upsertTaskApprovalState(saved);
      }
      await this.logActivity(saved, currentUser, "created", {
        title: saved.title,
      });

      await this.sendAssignmentEmailsToAssignees(saved);
      await this.sendAssignmentNotifications(
        saved,
        saved.assigned_user_ids || [],
        currentUser,
      );
      await this.sendApproverNotifications(
        saved,
        saved.approval_required_user_ids || [],
        currentUser,
      );

      return saved;
    } catch (e) {
      throw e;
    }
  }

  /**
   * Calculates the next calendar occurrence date for a recurring task based on its cadence rule.
   *
   * Converts the reference date to 'YYYY-MM-DD' in Asia/Karachi (PKT) time and evaluates date arithmetic
   * in UTC to prevent timezone offsets from shifting dates across day boundaries.
   *
   * Supported cadence rules:
   * - 'daily': advances by +1 day
   * - 'weekly': advances by +7 days
   * - 'monthly': advances by +1 calendar month
   * - 'quarterly': advances by +3 calendar months
   * - 'annually': advances by +1 calendar year
   * - 'N days' / 'N day' (e.g. '3 days'): advances by +N days
   * - Fallback: defaults to +1 day for unrecognized rules
   *
   * @param date - Base reference date (Date instance or 'YYYY-MM-DD' string)
   * @param rule - Recurrence cadence rule string
   * @returns Next occurrence Date object set to UTC midnight
   */
  public getNextOccurrence(date: Date | string, rule: string): Date {
    // Normalize date to YYYY-MM-DD string in PKT timezone
    const dateStr =
      typeof date === "string" ? date.slice(0, 10) : formatDateOnlyPkt(date);
    const [y, m, d] = dateStr.split("-").map(Number);
    // Instantiate Date in UTC to avoid daylight saving or local timezone shift anomalies
    const next = new Date(Date.UTC(y, m - 1, d, 0, 0, 0));
    const ruleLower = (rule || "").toLowerCase().trim();

    if (ruleLower === "daily") {
      next.setUTCDate(next.getUTCDate() + 1);
    } else if (ruleLower === "weekly") {
      next.setUTCDate(next.getUTCDate() + 7);
    } else if (ruleLower === "monthly") {
      next.setUTCMonth(next.getUTCMonth() + 1);
    } else if (ruleLower === "quarterly") {
      next.setUTCMonth(next.getUTCMonth() + 3);
    } else if (ruleLower === "annually") {
      next.setUTCFullYear(next.getUTCFullYear() + 1);
    } else if (ruleLower.includes("days") || ruleLower.includes("day")) {
      const days = parseInt(ruleLower.split(" ")[0]);
      if (!isNaN(days) && days > 0) {
        next.setUTCDate(next.getUTCDate() + days);
      } else {
        next.setUTCDate(next.getUTCDate() + 1);
      }
    } else {
      // Default to daily if rule is unknown
      next.setUTCDate(next.getUTCDate() + 1);
    }
    return next;
  }

  public calculateRecurrenceInfo(task: Task) {
    if (task.task_type !== TaskType.RECURRING || !task.recurrence_rule) {
      return null;
    }

    const upcomingDates: Date[] = [];
    let lastDate: Date | null = null;
    let remainingCount: number | null = null;

    const current = task.recurrence_next_date
      ? new Date(task.recurrence_next_date)
      : new Date();

    if (task.recurrence_end_type === RecurrenceEndType.AFTER_OCCURRENCES) {
      remainingCount = Math.max(
        0,
        (task.recurrence_end_occurrences || 0) - task.recurrence_created_count,
      );

      let tempCurrent = new Date(current);
      for (let i = 0; i < remainingCount; i++) {
        if (i < 5) upcomingDates.push(new Date(tempCurrent));
        lastDate = new Date(tempCurrent);
        tempCurrent = this.getNextOccurrence(tempCurrent, task.recurrence_rule);
      }
    } else if (task.recurrence_end_type === RecurrenceEndType.ON_DATE) {
      const endDate = task.recurrence_end_date
        ? new Date(task.recurrence_end_date)
        : null;
      if (endDate) {
        let tempCurrent = new Date(current);
        let count = 0;
        while (tempCurrent <= endDate) {
          if (count < 5) upcomingDates.push(new Date(tempCurrent));
          lastDate = new Date(tempCurrent);
          tempCurrent = this.getNextOccurrence(
            tempCurrent,
            task.recurrence_rule,
          );
          count++;
        }
        remainingCount = count;
      }
    } else {
      // NEVER
      let tempCurrent = new Date(current);
      for (let i = 0; i < 5; i++) {
        upcomingDates.push(new Date(tempCurrent));
        tempCurrent = this.getNextOccurrence(tempCurrent, task.recurrence_rule);
      }
      remainingCount = null; // Indefinite
      lastDate = null;
    }

    return {
      upcomingDates,
      lastDate,
      remainingCount,
    };
  }

  // Apply the KPI card's category on both row and count queries so pagination totals stay accurate.
  private applyKpiReportCategoryFilter(
    queryBuilder: SelectQueryBuilder<Task>,
    category: string | undefined,
    overdueDate: string | undefined,
    overdueInclusive: boolean,
  ): void {
    // Keep KPI category conditions on both the page query and count query so pagination totals agree.
    const completedStatuses = [
      TaskStatus.COMPLETED,
      TaskStatus.CLOSED,
    ];

    if (category === "pending") {
      queryBuilder.andWhere("task.status NOT IN (:...kpiCompletedStatuses)", {
        kpiCompletedStatuses: completedStatuses,
      });
    } else if (category === "completed") {
      queryBuilder.andWhere("task.status IN (:...kpiCompletedStatuses)", {
        kpiCompletedStatuses: completedStatuses,
      });
    } else if (category === "overdue") {
      const parsedOverdueDate =
        typeof overdueDate === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(overdueDate)
          ? new Date(`${overdueDate}T00:00:00.000Z`)
          : null;
      if (
        !parsedOverdueDate ||
        Number.isNaN(parsedOverdueDate.getTime()) ||
        parsedOverdueDate.toISOString().slice(0, 10) !== overdueDate
      ) {
        throw new BadRequestException("A valid overdue date is required");
      }

      // Match the modal's overdue rule: exclude terminal tasks and check the due date (or recurrence date).
      const operator = overdueInclusive ? "<=" : "<";
      queryBuilder
        .andWhere("task.status NOT IN (:...kpiTerminalStatuses)", {
          kpiTerminalStatuses: [
            ...completedStatuses,
            TaskStatus.CANCELLED,
          ],
        })
        .andWhere(
          new Brackets((dateQb) => {
            dateQb.where(
              `task.due_date ${operator} CAST(:kpiOverdueDate AS date)`,
              { kpiOverdueDate: overdueDate },
            );
            dateQb.orWhere(
              `(task.due_date IS NULL AND task.recurrence_next_date ${operator} CAST(:kpiOverdueDate AS date))`,
              { kpiOverdueDate: overdueDate },
            );
          }),
        );
    } else if (category && category !== "total") {
      throw new BadRequestException("Invalid KPI report category");
    }
  }

  private buildAssignedSubtasksQuery(
    currentUser: User,
    options: {
      assigneeId?: number;
      status?: string;
      priority?: string;
      department?: string;
      projectName?: string;
      search?: string;
      startDate?: string;
      endDate?: string;
      exactDate?: string;
      dueDate?: string;
      scheduledDate?: string;
      dateField?: string;
    },
  ): SelectQueryBuilder<TaskSubtask> {
    const qb = this.taskSubtaskRepo
      .createQueryBuilder("subtask")
      .innerJoin("subtask.task", "parent_task");

    const targetUserId = options.assigneeId
      ? Number(options.assigneeId)
      : Number(currentUser.id);

    // 1. Assignee condition
    qb.where(
      new Brackets((dqb) => {
        dqb.where("subtask.assigned_user_ids @> ARRAY[:subAssigneeId]::int[]", {
          subAssigneeId: targetUserId,
        });
        dqb.orWhere(
          "EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(subtask.assigned_users_meta, '[]'::jsonb)) AS sub_a WHERE (sub_a->>'user_id')::int = :subAssigneeId)",
          { subAssigneeId: targetUserId },
        );
      }),
    );

    // 2. Status filter
    if (options.status && String(options.status).trim() !== "") {
      qb.andWhere("subtask.status = :subStatus", {
        subStatus: String(options.status).trim().toLowerCase(),
      });
    }

    // 3. Priority filter
    if (options.priority && String(options.priority).trim() !== "") {
      qb.andWhere("subtask.priority = :subPriority", {
        subPriority: String(options.priority).trim().toLowerCase(),
      });
    }

    // 4. Department filter (inherited from parent task)
    if (options.department && String(options.department).trim() !== "") {
      qb.andWhere("LOWER(parent_task.department::text) = :subDept", {
        subDept: String(options.department).trim().toLowerCase(),
      });
    }

    // 5. Project filter (inherited from parent task)
    if (options.projectName && String(options.projectName).trim() !== "") {
      qb.andWhere("parent_task.project_name = :subProjectName", {
        subProjectName: String(options.projectName).trim(),
      });
    }

    // 6. Search filter
    if (options.search && String(options.search).trim() !== "") {
      const term = `%${String(options.search).trim().toLowerCase()}%`;
      qb.andWhere(
        new Brackets((searchQb) => {
          searchQb.where("LOWER(subtask.title) LIKE :subTerm", {
            subTerm: term,
          });
          searchQb.orWhere("LOWER(subtask.description) LIKE :subTerm", {
            subTerm: term,
          });
          searchQb.orWhere("LOWER(parent_task.title) LIKE :subTerm", {
            subTerm: term,
          });
          searchQb.orWhere("LOWER(parent_task.project_name) LIKE :subTerm", {
            subTerm: term,
          });
          searchQb.orWhere("LOWER(subtask.priority::text) LIKE :subTerm", {
            subTerm: term,
          });
          searchQb.orWhere("LOWER(subtask.status::text) LIKE :subTerm", {
            subTerm: term,
          });
          searchQb.orWhere("CAST(subtask.id AS TEXT) LIKE :subTerm", {
            subTerm: term,
          });
          searchQb.orWhere("CAST(subtask.task_id AS TEXT) LIKE :subTerm", {
            subTerm: term,
          });
        }),
      );
    }

    // 7. Date filtering
    const { dateField, dueDate, scheduledDate, exactDate, startDate, endDate } =
      options;
    if (dateField === "due_date" || dueDate || scheduledDate) {
      const targetDate = scheduledDate || dueDate || exactDate;
      if (targetDate) {
        qb.andWhere("subtask.due_date = CAST(:subTargetDate AS date)", {
          subTargetDate: targetDate,
        });
      } else {
        if (startDate) {
          qb.andWhere("subtask.due_date >= :subStartDate", {
            subStartDate: startDate,
          });
        }
        if (endDate) {
          qb.andWhere("subtask.due_date <= CAST(:subEndDate AS date)", {
            subEndDate: endDate,
          });
        }
      }
    } else {
      if (startDate) {
        qb.andWhere(
          "(subtask.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Karachi')::date >= :subStartDate",
          { subStartDate: startDate },
        );
      }
      if (endDate) {
        qb.andWhere(
          "(subtask.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Karachi')::date <= :subEndDate",
          { subEndDate: endDate },
        );
      }
      if (exactDate) {
        qb.andWhere(
          "(subtask.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Karachi')::date = :subExactDate",
          { subExactDate: exactDate },
        );
      }
    }

    return qb;
  }

  private mapSubtaskToTaskItem(sub: TaskSubtask): any {
    const parentTask = sub.task;
    return {
      id: `subtask-${sub.id}`,
      raw_id: sub.id,
      subtask_id: sub.id,
      task_id: sub.task_id,
      parent_task_id: sub.task_id,
      parent_task_title: parentTask?.title || "",
      is_subtask: true,
      depth: sub.depth || 1,
      title: sub.title,
      description: sub.description,
      department: parentTask?.department || "",
      priority: sub.priority,
      status: sub.status,
      workflow_type: parentTask?.workflow_type || "standard",
      project_name: parentTask?.project_name || "",
      start_date: sub.start_date,
      due_date: sub.due_date,
      completed_date: sub.completed_date,
      progress: sub.progress || 0,
      mov_items: sub.mov_items || [],
      created_by_id: sub.created_by_id,
      created_by: sub.created_by,
      assigned_user_ids: sub.assigned_user_ids || [],
      assigned_users_meta: sub.assigned_users_meta || [],
      created_at: sub.created_at,
      updated_at: sub.updated_at,
      subtasks_total_count: 0,
      subtasks_completed_count: 0,
      reported_to: null,
      reported_to_ids: null,
      reported_to_id: null,
      reported_to_users: [],
      subtask_raw: sub,
    };
  }

  async findAll(payload: any, currentUser?: User) {
    try {
      const page = +(payload?.pagination?.page || payload?.page || 1);
      const pageSize = +(
        payload?.pagination?.pageSize ||
        payload?.pageSize ||
        10
      );
      const sortField =
        payload?.pagination?.sortField || payload?.sortField || "updated_at";
      const sortOrder =
        payload?.pagination?.sortOrder || payload?.sortOrder || "DESC";

      const requestFilters = payload?.filters || payload || {};
      const teamPerformanceRequest =
        requestFilters.team_performance === true ||
        requestFilters.team_performance === "true";
      const isReportingTeamRequest =
        teamPerformanceRequest ||
        requestFilters.view_type === "direct_reports" ||
        requestFilters.view_type === "assigned_to_team";
      const directReportIds = currentUser
        ? await this.dataScopeService.getDirectReportIds(currentUser.id)
        : [];
      const qb = this.taskRepo.createQueryBuilder("task");
      qb.andWhere(
        "(task.project_id IS NULL OR task.project_id NOT LIKE :pendingDonationPrefix)",
        { pendingDonationPrefix: "donation-pending:%" },
      );
      await this.applyRoleFilters(
        qb,
        currentUser,
        isReportingTeamRequest ? directReportIds : [],
      );

      const safeFilters = { ...payload };
      delete safeFilters.pagination;
      delete safeFilters.page;
      delete safeFilters.pageSize;
      delete safeFilters.sortField;
      delete safeFilters.sortOrder;

      if (safeFilters.filters) {
        Object.assign(safeFilters, safeFilters.filters);
        delete safeFilters.filters;
      }

      // Handle department filter
      let departmentFilter: string | undefined = undefined;
      if (safeFilters.department) {
        departmentFilter = safeFilters.department;
        delete safeFilters.department;
      }

      // Explicit project / program filter (exact match)
      let projectNameFilter: string | undefined = undefined;
      if (
        safeFilters.project_name !== undefined &&
        safeFilters.project_name !== null &&
        String(safeFilters.project_name).trim() !== ""
      ) {
        projectNameFilter = String(safeFilters.project_name).trim();
        delete safeFilters.project_name;
      }

      let viewTypeFilter: string | undefined = undefined;
      if (safeFilters.view_type) {
        viewTypeFilter = safeFilters.view_type;
        delete safeFilters.view_type;
      }

      // Remove modal-only parameters before common filters, then apply the category explicitly below.
      const reportCategory = safeFilters.report_category;
      const overdueDate = safeFilters.overdue_date;
      const overdueInclusive =
        safeFilters.overdue_inclusive === true ||
        safeFilters.overdue_inclusive === "true";
      delete safeFilters.report_category;
      delete safeFilters.overdue_date;
      delete safeFilters.overdue_inclusive;

      delete safeFilters.strictDepartment;

      // Extract date and calendar-related filter parameters before applyCommonFilters
      // to avoid applying standard exact column comparisons on custom-handled date logic.
      const startDate = safeFilters.start_date;
      const endDate = safeFilters.end_date;
      const exactDate = safeFilters.date;
      const dateField = safeFilters.date_field;
      const dueDate = safeFilters.due_date;
      const scheduledDate = safeFilters.scheduled_date;
      delete safeFilters.start_date;
      delete safeFilters.end_date;
      delete safeFilters.date;
      delete safeFilters.date_field;
      delete safeFilters.due_date;
      delete safeFilters.scheduled_date;

      const assigneeIdRaw =
        safeFilters.assignee_id ?? safeFilters.assigned_user_id;
      delete safeFilters.assignee_id;
      delete safeFilters.assigned_user_id;

      const teamPerformance =
        safeFilters.team_performance === true ||
        safeFilters.team_performance === "true";
      delete safeFilters.team_performance;

      if (teamPerformance && currentUser) {
        await this.applyDirectReportsTaskFilter(
          qb,
          currentUser,
          "Search",
          directReportIds,
        );
      }

      const teamFilter = this.dataScopeService.parseTeamFilter(
        safeFilters.team_filter,
        safeFilters.team_filter_user_id,
      );
      delete safeFilters.team_filter;
      delete safeFilters.team_filter_user_id;

      // Declare searchTerm and userNameFilter early
      const searchTerm = safeFilters.search;
      const userNameFilter = safeFilters.user_name;

      // Date filtering: When filtering by due_date or scheduled_date (e.g., from the task calendar
      // or date drill-down), match against both task.due_date and task.recurrence_next_date
      // so recurring tasks are accurately included. Otherwise default to created_at range.
      if (dateField === "due_date" || dueDate || scheduledDate) {
        const targetDate = scheduledDate || dueDate || exactDate;
        if (targetDate) {
          qb.andWhere(
            new Brackets((dqb) => {
              dqb.where("task.due_date = CAST(:targetDate AS date)", { targetDate });
              dqb.orWhere("task.recurrence_next_date = CAST(:targetDate AS date)", { targetDate });
            }),
          );
        } else {
          if (startDate) {
            qb.andWhere(
              new Brackets((dqb) => {
                dqb.where("task.due_date >= :start_date", { start_date: startDate });
                dqb.orWhere("task.recurrence_next_date >= :start_date", { start_date: startDate });
              }),
            );
          }
          if (endDate) {
            qb.andWhere(
              new Brackets((dqb) => {
                dqb.where("task.due_date <= CAST(:end_date AS date)", { end_date: endDate });
                dqb.orWhere("task.recurrence_next_date <= CAST(:end_date AS date)", { end_date: endDate });
              }),
            );
          }
        }
      } else {
        // created_at is UTC wall-clock; filter by Asia/Karachi calendar day
        if (startDate) {
          qb.andWhere(
            "(task.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Karachi')::date >= :start_date",
            { start_date: startDate },
          );
        }
        if (endDate) {
          qb.andWhere(
            "(task.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Karachi')::date <= :end_date",
            { end_date: endDate },
          );
        }
        if (exactDate) {
          qb.andWhere(
            "(task.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Karachi')::date = :exact_date",
            {
              exact_date: exactDate,
            },
          );
        }
      }

      if (
        assigneeIdRaw !== undefined &&
        assigneeIdRaw !== null &&
        assigneeIdRaw !== ""
      ) {
        const assigneeId = Number(assigneeIdRaw);
        if (!isNaN(assigneeId)) {
          qb.andWhere(
            new Brackets((dqb) => {
              dqb.where("task.assigned_user_ids @> ARRAY[:assigneeId]::int[]", {
                assigneeId,
              });
              dqb.orWhere("task.assigned_users_meta @> :metaObj::jsonb", {
                metaObj: JSON.stringify([{ user_id: assigneeId }]),
              });
            }),
          );
        }
      }

      if (
        teamFilter &&
        teamFilter.mode &&
        teamFilter.mode !== "all" &&
        currentUser?.id &&
        viewTypeFilter !== "other_tasks"
      ) {
        // Team filter narrows assignees within reporting tree (list UI).
        // Access-scope ceiling is applied separately via role/visibility filters.
        const baseScope = {
          bypass: false,
          type: "org" as const,
          allowedUserIds: null as number[] | null,
          userId: Number(currentUser.id),
          userDepartment: currentUser.department,
        };
        const narrowed = await this.dataScopeService.narrowScopeWithTeamFilter(
          baseScope,
          teamFilter,
        );
        this.dataScopeService.applyUserIdsFilter(
          qb,
          narrowed.allowedUserIds || [],
          {
            intArrayColumn: "task.assigned_user_ids",
            jsonbUserIdsColumn: "task.assigned_users_meta",
            paramKey: "taskTeamFilter",
          },
        );
      }

      // Handle search filter - extend to include assigned user names
      if (searchTerm && searchTerm.trim() !== "") {
        qb.andWhere(
          new Brackets((searchQb) => {
            // Match the KPI modal's searchable task fields before the database applies pagination.
            searchQb.where("LOWER(task.title) LIKE :searchTerm", {
              searchTerm: `%${searchTerm.toLowerCase()}%`,
            });
            searchQb.orWhere("LOWER(task.description) LIKE :searchTerm", {
              searchTerm: `%${searchTerm.toLowerCase()}%`,
            });
            searchQb.orWhere("LOWER(task.project_name) LIKE :searchTerm", {
              searchTerm: `%${searchTerm.toLowerCase()}%`,
            });
            searchQb.orWhere("LOWER(task.department::text) LIKE :searchTerm", {
              searchTerm: `%${searchTerm.toLowerCase()}%`,
            });
            searchQb.orWhere("LOWER(task.priority::text) LIKE :searchTerm", {
              searchTerm: `%${searchTerm.toLowerCase()}%`,
            });
            searchQb.orWhere("LOWER(task.status::text) LIKE :searchTerm", {
              searchTerm: `%${searchTerm.toLowerCase()}%`,
            });
            searchQb.orWhere("CAST(task.id AS TEXT) LIKE :searchTerm", {
              searchTerm: `%${searchTerm.toLowerCase()}%`,
            });
            // Search in assigned user names from assigned_users_meta
            searchQb.orWhere(
              "EXISTS (SELECT 1 FROM jsonb_array_elements(task.assigned_users_meta) AS assignee WHERE LOWER(assignee->>'name') LIKE :searchTerm OR CAST(assignee->>'user_id' AS TEXT) LIKE :searchTerm)",
              { searchTerm: `%${searchTerm.toLowerCase()}%` },
            );
            // Search in subtasks belonging to this task (Decision #5)
            searchQb.orWhere(
              "EXISTS (SELECT 1 FROM task_subtasks sub WHERE sub.task_id = task.id AND (LOWER(sub.title) LIKE :searchTerm OR LOWER(sub.description) LIKE :searchTerm))",
              { searchTerm: `%${searchTerm.toLowerCase()}%` },
            );
          }),
        );

        // Remove search from safeFilters so applyCommonFilters doesn't duplicate it
        delete safeFilters.search;
      }

      // Handle user name filter - dedicated filter for searching by assigned user name
      if (userNameFilter && userNameFilter.trim() !== "") {
        const userSearchTerm = `%${userNameFilter.toLowerCase()}%`;

        qb.andWhere(
          "EXISTS (SELECT 1 FROM jsonb_array_elements(task.assigned_users_meta) AS assignee WHERE LOWER(assignee->>'name') LIKE :userName)",
          { userName: userSearchTerm },
        );
      }

      delete safeFilters.user_name;
      delete safeFilters.reported_to;
      delete safeFilters.reported_to_id;
      delete safeFilters.reported_to_ids;

      // Now make a copy of safeFilters for count query builder
      const countSafeFilters = { ...safeFilters };
      
      // Clean up countSafeFilters to remove any extra fields we don't want (like reported_to)
      const countExcludeFields = ["reported_to", "reported_to_id", "reported_to_ids"];
      countExcludeFields.forEach(field => delete countSafeFilters[field]);

      applyCommonFilters(qb, safeFilters, this.searchableColumns, "task");

      if (projectNameFilter) {
        qb.andWhere("task.project_name = :projectNameFilter", {
          projectNameFilter,
        });
      }
      this.applyKpiReportCategoryFilter(
        qb,
        reportCategory,
        overdueDate,
        overdueInclusive,
      );

      await this.applyViewTypeFilter(
        qb,
        viewTypeFilter,
        currentUser,
        directReportIds,
      );

      await this.applyDepartmentUsersFilter(qb, departmentFilter);

      const validSort = [
        "title",
        "priority",
        "status",
        "department",
        "due_date",
        "created_at",
        "updated_at",
      ];
      const sortName = validSort.includes(sortField) ? sortField : "updated_at";
      const skip = (page - 1) * pageSize;

      let data: any[] = [];
      let total = 0;

      if (viewTypeFilter === "assigned" && currentUser) {
        // Query assigned subtasks
        const subtaskQb = this.buildAssignedSubtasksQuery(currentUser, {
          assigneeId: assigneeIdRaw ? Number(assigneeIdRaw) : undefined,
          status: safeFilters.status,
          priority: safeFilters.priority,
          department: departmentFilter,
          projectName: projectNameFilter,
          search: searchTerm,
          startDate,
          endDate,
          exactDate,
          dueDate,
          scheduledDate,
          dateField,
        });

        // 1. Get candidate tasks (IDs and sort value)
        const taskSortColumn = `task.${sortName}`;
        const taskRawCandidates = await qb
          .select(["task.id AS id", `${taskSortColumn} AS sort_val`])
          .getRawMany();

        // 2. Get candidate subtasks (IDs and sort value)
        const subtaskSortColumn =
          sortName === "department"
            ? "parent_task.department"
            : `subtask.${sortName}`;
        const subtaskRawCandidates = await subtaskQb
          .select(["subtask.id AS id", `${subtaskSortColumn} AS sort_val`])
          .getRawMany();

        // 3. Combine and sort
        const combinedList: Array<{
          kind: "task" | "subtask";
          id: number;
          sort_val: any;
        }> = [
          ...taskRawCandidates.map((r) => ({
            kind: "task" as const,
            id: Number(r.id),
            sort_val: r.sort_val,
          })),
          ...subtaskRawCandidates.map((r) => ({
            kind: "subtask" as const,
            id: Number(r.id),
            sort_val: r.sort_val,
          })),
        ];

        combinedList.sort((a, b) => {
          let valA = a.sort_val;
          let valB = b.sort_val;

          if (sortName === "priority") {
            const prioWeight: Record<string, number> = {
              critical: 4,
              high: 3,
              medium: 2,
              low: 1,
            };
            valA = prioWeight[String(valA).toLowerCase()] || 0;
            valB = prioWeight[String(valB).toLowerCase()] || 0;
          } else if (
            valA instanceof Date ||
            valB instanceof Date ||
            (typeof valA === "string" && !isNaN(Date.parse(valA))) ||
            (typeof valB === "string" && !isNaN(Date.parse(valB)))
          ) {
            valA = valA ? new Date(valA).getTime() : 0;
            valB = valB ? new Date(valB).getTime() : 0;
          }

          if (valA == null && valB == null) return 0;
          if (valA == null) return 1;
          if (valB == null) return -1;

          if (valA < valB) return sortOrder === "ASC" ? -1 : 1;
          if (valA > valB) return sortOrder === "ASC" ? 1 : -1;
          return a.id - b.id;
        });

        total = combinedList.length;
        const pageSlice =
          pageSize === -1
            ? combinedList
            : combinedList.slice(skip, skip + pageSize);

        const pageTaskIds = pageSlice
          .filter((item) => item.kind === "task")
          .map((item) => item.id);
        const pageSubtaskIds = pageSlice
          .filter((item) => item.kind === "subtask")
          .map((item) => item.id);

        const [loadedTasks, loadedSubtasks] = await Promise.all([
          pageTaskIds.length > 0
            ? this.taskRepo.find({ where: { id: In(pageTaskIds) } })
            : Promise.resolve([]),
          pageSubtaskIds.length > 0
            ? this.taskSubtaskRepo.find({
                where: { id: In(pageSubtaskIds) },
                relations: ["task", "created_by"],
              })
            : Promise.resolve([]),
        ]);

        const taskMap = new Map<number, Task>();
        loadedTasks.forEach((t) => taskMap.set(t.id, t));

        const subtaskMap = new Map<number, any>();
        loadedSubtasks.forEach((s) =>
          subtaskMap.set(s.id, this.mapSubtaskToTaskItem(s)),
        );

        data = pageSlice
          .map((item) => {
            if (item.kind === "task") {
              return taskMap.get(item.id);
            } else {
              return subtaskMap.get(item.id);
            }
          })
          .filter(Boolean);
      } else {
        qb.orderBy(`task.${sortName}`, sortOrder as "ASC" | "DESC");
        if (pageSize !== -1) {
          qb.skip(skip).take(pageSize);
        }
        const [taskData, taskTotal] = await qb.getManyAndCount();
        data = taskData;
        total = taskTotal;
      }

      // Hydrate multi-manager IDs and populate runtime `reported_to_users` array for all returned tasks.
      // This eliminates the need for storing duplicate user metadata in the database.
      const allReporterUserIds = new Set<number>();
      data.forEach((task) => {
        if (!task.is_subtask) {
          const ids = this.getReporterIds(task);
          task.reported_to = ids.length > 0 ? ids : null;
          task.reported_to_ids = ids.length > 0 ? ids : null;
          task.reported_to_id = ids.length > 0 ? ids[0] : null;
          ids.forEach((id) => allReporterUserIds.add(id));
        }
      });
      if (allReporterUserIds.size > 0) {
        const reporterUsers = await this.userRepo.find({
          where: { id: In(Array.from(allReporterUserIds)) },
        });
        const reporterUserMap = new Map<number, User>();
        reporterUsers.forEach((u) => reporterUserMap.set(u.id, u));
        data.forEach((task) => {
          if (!task.is_subtask) {
            const ids = task.reported_to || task.reported_to_ids || [];
            if (Array.isArray(ids) && ids.length > 0) {
              (task as any).reported_to_users = ids
                .map((id) => reporterUserMap.get(Number(id)))
                .filter(Boolean);
            } else {
              (task as any).reported_to_users = [];
            }
          }
        });
      }

      if (currentUser) {
        data.forEach((task) => {
          if (!task.is_subtask && !this.canViewAllMovs(task, currentUser)) {
            this.filterMovItemsForUser(task, currentUser);
          }
        });
      }

      // Calculate category-specific counts
      let assignedToMeCount = 0;
      let assignedToTeamCount = 0;
      let otherTasksCount = 0;
      let approvalTasksCount = 0;

      // Create a separate query builder for counts (without pagination)
      const countQb = this.taskRepo.createQueryBuilder("task");
      countQb.andWhere(
        "(task.project_id IS NULL OR task.project_id NOT LIKE :pendingDonationPrefix)",
        { pendingDonationPrefix: "donation-pending:%" },
      );
      await this.applyRoleFilters(countQb, currentUser, directReportIds);

      if (teamPerformance && currentUser) {
        await this.applyDirectReportsTaskFilter(
          countQb,
          currentUser,
          "SearchCount",
          directReportIds,
        );
      }

      

      // Apply all the same filters to countQb as we did to qb
      // Mirror the scheduled/due date matching on countQb so pagination totals match filtered rows
      if (dateField === "due_date" || dueDate || scheduledDate) {
        const targetDate = scheduledDate || dueDate || exactDate;
        if (targetDate) {
          countQb.andWhere(
            new Brackets((dqb) => {
              dqb.where("task.due_date = CAST(:targetDate AS date)", { targetDate });
              dqb.orWhere("task.recurrence_next_date = CAST(:targetDate AS date)", { targetDate });
            }),
          );
        } else {
          if (startDate) {
            countQb.andWhere(
              new Brackets((dqb) => {
                dqb.where("task.due_date >= :start_date", { start_date: startDate });
                dqb.orWhere("task.recurrence_next_date >= :start_date", { start_date: startDate });
              }),
            );
          }
          if (endDate) {
            countQb.andWhere(
              new Brackets((dqb) => {
                dqb.where("task.due_date <= CAST(:end_date AS date)", { end_date: endDate });
                dqb.orWhere("task.recurrence_next_date <= CAST(:end_date AS date)", { end_date: endDate });
              }),
            );
          }
        }
      } else {
        if (startDate) {
          countQb.andWhere(
            "(task.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Karachi')::date >= :start_date",
            { start_date: startDate },
          );
        }
        if (endDate) {
          countQb.andWhere(
            "(task.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Karachi')::date <= :end_date",
            { end_date: endDate },
          );
        }
        if (exactDate) {
          countQb.andWhere(
            "(task.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Karachi')::date = :exact_date",
            {
              exact_date: exactDate,
            },
          );
        }
      }

      if (
        assigneeIdRaw !== undefined &&
        assigneeIdRaw !== null &&
        assigneeIdRaw !== ""
      ) {
        const assigneeId = Number(assigneeIdRaw);
        if (!isNaN(assigneeId)) {
          countQb.andWhere(
            new Brackets((dqb) => {
              dqb.where("task.assigned_user_ids @> ARRAY[:assigneeId]::int[]", {
                assigneeId,
              });
              dqb.orWhere("task.assigned_users_meta @> :metaObj::jsonb", {
                metaObj: JSON.stringify([{ user_id: assigneeId }]),
              });
            }),
          );
        }
      }

      // Handle search filter
      if (searchTerm && searchTerm.trim() !== "") {
        countQb.andWhere(
          new Brackets((searchQb) => {
            searchQb.where("LOWER(task.title) LIKE :searchTerm", {
              searchTerm: `%${searchTerm.toLowerCase()}%`,
            });
            searchQb.orWhere("LOWER(task.description) LIKE :searchTerm", {
              searchTerm: `%${searchTerm.toLowerCase()}%`,
            });
            searchQb.orWhere("LOWER(task.project_name) LIKE :searchTerm", {
              searchTerm: `%${searchTerm.toLowerCase()}%`,
            });
            searchQb.orWhere("LOWER(task.department::text) LIKE :searchTerm", {
              searchTerm: `%${searchTerm.toLowerCase()}%`,
            });
            searchQb.orWhere("LOWER(task.priority::text) LIKE :searchTerm", {
              searchTerm: `%${searchTerm.toLowerCase()}%`,
            });
            searchQb.orWhere("LOWER(task.status::text) LIKE :searchTerm", {
              searchTerm: `%${searchTerm.toLowerCase()}%`,
            });
            searchQb.orWhere("CAST(task.id AS TEXT) LIKE :searchTerm", {
              searchTerm: `%${searchTerm.toLowerCase()}%`,
            });
            searchQb.orWhere(
              "EXISTS (SELECT 1 FROM jsonb_array_elements(task.assigned_users_meta) AS assignee WHERE LOWER(assignee->>'name') LIKE :searchTerm OR CAST(assignee->>'user_id' AS TEXT) LIKE :searchTerm)",
              { searchTerm: `%${searchTerm.toLowerCase()}%` },
            );
            // Search in subtasks belonging to this task (Decision #5)
            searchQb.orWhere(
              "EXISTS (SELECT 1 FROM task_subtasks sub WHERE sub.task_id = task.id AND (LOWER(sub.title) LIKE :searchTerm OR LOWER(sub.description) LIKE :searchTerm))",
              { searchTerm: `%${searchTerm.toLowerCase()}%` },
            );
          }),
        );
      }

      // Handle user name filter
      if (userNameFilter && userNameFilter.trim() !== "") {
        const userSearchTerm = `%${userNameFilter.toLowerCase()}%`;
        countQb.andWhere(
          "EXISTS (SELECT 1 FROM jsonb_array_elements(task.assigned_users_meta) AS assignee WHERE LOWER(assignee->>'name') LIKE :userName)",
          { userName: userSearchTerm },
        );
      }

      // Apply common filters
      applyCommonFilters(countQb, countSafeFilters, this.searchableColumns, "task");

      if (projectNameFilter) {
        countQb.andWhere("task.project_name = :projectNameFilter", {
          projectNameFilter,
        });
      }
      this.applyKpiReportCategoryFilter(
        countQb,
        reportCategory,
        overdueDate,
        overdueInclusive,
      );

      await this.applyDepartmentUsersFilter(countQb, departmentFilter, "Count");

      // Calculate assigned_to_me count
      if (currentUser) {
        const assignedToMeQb = countQb.clone();
        assignedToMeQb.andWhere(
          new Brackets((dqb) => {
            dqb.where("task.assigned_user_ids @> ARRAY[:currentUserId]::int[]", {
              currentUserId: currentUser.id,
            });
            dqb.orWhere(
              "EXISTS (SELECT 1 FROM jsonb_array_elements(task.assigned_users_meta) AS assignee WHERE (assignee->>'user_id')::int = :currentUserId)",
              { currentUserId: currentUser.id },
            );
          }),
        );
        const rootAssignedCount = await assignedToMeQb.getCount();
        const subtaskAssignedCount = await this.buildAssignedSubtasksQuery(
          currentUser,
          {
            assigneeId: assigneeIdRaw ? Number(assigneeIdRaw) : undefined,
            status: countSafeFilters.status,
            priority: countSafeFilters.priority,
            department: departmentFilter,
            projectName: projectNameFilter,
            search: searchTerm,
            startDate,
            endDate,
            exactDate,
            dueDate,
            scheduledDate,
            dateField,
          },
        ).getCount();
        assignedToMeCount = rootAssignedCount + subtaskAssignedCount;

        // The Task List team tab is limited to direct reports.
        if (currentUser?.id) {
          const assignedToTeamQb = countQb.clone();
          await this.applyDirectReportsTaskFilter(
            assignedToTeamQb,
            currentUser,
            "Count",
            directReportIds,
          );
          assignedToTeamCount = await assignedToTeamQb.getCount();
        }

        // Calculate other_tasks count (assigned by me = created by current user)
        const otherTasksQb = countQb.clone();
        otherTasksQb.andWhere("task.created_by_id = :currentUserId", {
          currentUserId: currentUser.id,
        });
        otherTasksCount = await otherTasksQb.getCount();

        // Calculate approval_tasks count (where current user is required approver)
        const approvalTasksQb = countQb.clone();
        this.applyApprovalResponsibilityFilter(
          approvalTasksQb,
          currentUser,
          "Count",
        );
        approvalTasksCount = await approvalTasksQb.getCount();
      }

      return {
          data,
          pagination: {
          page,
          pageSize,
          total,
          totalPages: pageSize === -1 ? 1 : Math.ceil(total / pageSize),
          hasNext: pageSize === -1 ? false : page < Math.ceil(total / pageSize),
          hasPrev: pageSize === -1 ? false : page > 1,
        },
        categoryCounts: {
            assigned_to_me: assignedToMeCount,
            assigned_to_team: assignedToTeamCount,
            other_tasks: otherTasksCount,
            approval_tasks: approvalTasksCount,
            all: currentUser ? await countQb.getCount() : total,
          },
      };
    } catch (e) {
      throw e;
    }
  }

  async getDashboardStats(filters: any, currentUser?: User) {
    try {
      const qb = this.taskRepo.createQueryBuilder("task");
      qb.andWhere(
        "(task.project_id IS NULL OR task.project_id NOT LIKE :pendingDonationPrefix)",
        { pendingDonationPrefix: "donation-pending:%" },
      );
      
      // Org-wide visibility is granted to:
      // 1. Role-based SUPER_ADMIN / ADMIN
      // 2. Any user with explicit super_admin permission
      // 3. Any user whose task reports permission has view_all === true
      const perms = currentUser
        ? await this.permissionsService.getUserPermissions(Number(currentUser.id))
        : null;
      const deptKey =
        currentUser?.department &&
        perms?.[currentUser.department]?.tasks
          ? currentUser.department
          : null;
      const modulePermissions =
        (deptKey ? perms?.[deptKey]?.tasks : null) ||
        perms?.admin?.tasks ||
        perms?.tasking?.tasks ||
        perms?.tasks ||
        {};
      const reports = modulePermissions?.reports || {};
      const isSuperAdminOrAdmin =
        currentUser &&
        (currentUser.role === UserRole.SUPER_ADMIN ||
          currentUser.role === UserRole.ADMIN ||
          (perms && (perms as any).super_admin === true) ||
          reports.view_all === true);

      // Calendar Mode & Single-Day Scheduled View:
      // - calendarMode: aggregates task counts and status breakdowns per calendar day for the month view.
      // - isSingleDayDueDate: drill-down query for a specific day (start_date === end_date with date_field=due_date).
      // Both modes gather candidate tasks and expand recurring occurrences so daily metrics match 1:1.
      const calendarMode = filters.calendar === true || filters.calendar === "true";
      const useDueDateFilter = calendarMode || filters.date_field === "due_date";
      const isSingleDayDueDate =
        !calendarMode &&
        useDueDateFilter &&
        filters.start_date &&
        filters.start_date === filters.end_date;
      const filterDateField = useDueDateFilter ? "task.due_date" : "task.created_at";

      if (calendarMode || isSingleDayDueDate) {
        // Query candidate tasks whose static due_date or recurrence_next_date falls in the window,
        // or active recurring tasks whose recurrence rules can generate occurrences within this range.
        qb.andWhere(
          new Brackets((cqb) => {
            cqb.where(
              "(task.due_date >= :calStartDate AND task.due_date <= CAST(:calEndDate AS date))",
              { calStartDate: filters.start_date, calEndDate: filters.end_date },
            );
            cqb.orWhere(
              "(task.recurrence_next_date >= :calStartDate AND task.recurrence_next_date <= CAST(:calEndDate AS date))",
              { calStartDate: filters.start_date, calEndDate: filters.end_date },
            );
            cqb.orWhere(
              "(task.task_type = :calRecType AND (task.recurrence_end_date IS NULL OR task.recurrence_end_date >= :calStartDate) AND task.status != :calCancelled)",
              {
                calRecType: TaskType.RECURRING,
                calStartDate: filters.start_date,
                calCancelled: TaskStatus.CANCELLED,
              },
            );
          }),
        );
      } else {
        if (filters.start_date) {
          qb.andWhere(`${filterDateField} >= :start_date`, {
            start_date: filters.start_date,
          });
        }
        if (filters.end_date) {
          qb.andWhere(
            useDueDateFilter
              ? `${filterDateField} <= CAST(:end_date AS date)`
              : `${filterDateField} < (CAST(:end_date AS date) + INTERVAL '1 day')`,
            {
              end_date: filters.end_date,
            },
          );
        }
      }
      if (filters.project_id) {
        qb.andWhere("task.project_id = :project_id", {
          project_id: filters.project_id,
        });
      }

      const teamPerformance =
        filters.team_performance === true ||
        filters.team_performance === "true";
      // Match the Task List's direct-report scope; All includes team tasks only with view_team permission.
      const directReportIds =
        currentUser &&
        (teamPerformance ||
          filters.view_type === "assigned_to_team" ||
          (filters.view_type === "all" && reports.view_team === true))
          ? await this.dataScopeService.getDirectReportIds(currentUser.id)
          : [];

      if (teamPerformance && currentUser) {
        await this.applyDirectReportsTaskFilter(
          qb,
          currentUser,
          "Dash",
          directReportIds,
        );
      }

      if (filters.view_type === "created" && currentUser) {
        qb.andWhere("task.created_by_id = :currentUserId", {
          currentUserId: currentUser.id,
        });
      } else if (filters.view_type === "assigned" && currentUser) {
        qb.andWhere(
          new Brackets((dqb) => {
            dqb.where(
              "task.assigned_user_ids @> ARRAY[:currentUserId]::int[]",
              { currentUserId: currentUser.id },
            );
            dqb.orWhere("task.assigned_users_meta @> :metaObj::jsonb", {
              metaObj: JSON.stringify([{ user_id: currentUser.id }]),
            });
          }),
        );
      } else if (filters.view_type === "assigned_to_team" && currentUser) {
        // Apply the same direct-report assignment filter used by /tasks/search.
        await this.applyDirectReportsTaskFilter(
          qb,
          currentUser,
          "DashView",
          directReportIds,
        );
      } else if (filters.view_type === "approval_tasks" && currentUser) {
        this.applyApprovalResponsibilityFilter(qb, currentUser, "Dash");
      }

      // Apply visibility filters last, in a single bracket to ensure correct logic
      if (!isSuperAdminOrAdmin) {
        qb.andWhere(
          new Brackets((mainQb) => {
            // Keep role visibility as the access boundary for non-admin users.
            this.applyRoleFiltersWithoutBrackets(
              mainQb,
              currentUser,
              directReportIds,
            );
            if (reports.view_dept === true) {
              // Expand only users explicitly granted department-wide report visibility.
              this.applyDepartmentReportVisibility(
                mainQb,
                currentUser,
                "DashScope",
              );
            }
          }),
        );

        // Keep this as an AND: OR-ing department membership with role visibility exposed unrelated tasks.
        if (filters.department) {
          const lowerDept = String(filters.department).toLowerCase();
          qb.andWhere(
            new Brackets((dqb) => {
              if (
                filters.strictDepartment === true ||
                filters.strictDepartment === "true"
              ) {
                dqb.where("task.department = :filterDept", {
                  filterDept: lowerDept,
                });
              } else {
                dqb.where("task.assigned_users_meta @> :deptMeta::jsonb", {
                  deptMeta: JSON.stringify([{ department: lowerDept }]),
                });
                dqb.orWhere("task.department = :filterDept", {
                  filterDept: lowerDept,
                });
              }
            }),
          );
        }
      } else {
        // Admin/super admin: just apply department filter if present
        if (filters.department) {
          const lowerDept = String(filters.department).toLowerCase();
          if (
            filters.strictDepartment === true ||
            filters.strictDepartment === "true"
          ) {
            qb.andWhere("task.department = :filterDept", {
              filterDept: lowerDept,
            });
          } else {
            qb.andWhere(
              new Brackets((dqb) => {
                dqb.where("task.assigned_users_meta @> :deptMeta::jsonb", {
                  deptMeta: JSON.stringify([{ department: lowerDept }]),
                });
                dqb.orWhere("task.department = :filterDept", {
                  filterDept: lowerDept,
                });
              }),
            );
          }
        }
      }

      if (calendarMode || isSingleDayDueDate) {
        // Retrieve candidate tasks matching role and scope filters.
        // We use Postgres TO_CHAR(..., 'YYYY-MM-DD') directly in SQL to format dates as calendar strings.
        // This avoids JavaScript Date object timezone conversions which could shift dates across day boundaries.
        const rawTasks = await qb
          .clone()
          .select([
            "task.id",
            "task.title",
            "task.status",
            "task.priority",
            "task.department",
            "task.project_name",
            "task.task_type",
            "task.recurrence_rule",
            "task.recurrence_end_type",
            "task.recurrence_end_occurrences",
            "task.recurrence_created_count",
            "task.assigned_users_meta",
          ])
          .addSelect("TO_CHAR(task.due_date, 'YYYY-MM-DD')", "due_date")
          .addSelect("TO_CHAR(task.recurrence_next_date, 'YYYY-MM-DD')", "recurrence_next_date")
          .addSelect("TO_CHAR(task.recurrence_end_date, 'YYYY-MM-DD')", "recurrence_end_date")
          .addSelect("TO_CHAR(task.start_date, 'YYYY-MM-DD')", "start_date")
          .getRawMany();

        const startDateStr = String(filters.start_date || "");
        const endDateStr = String(filters.end_date || "");
        const calendarDays = new Map<string, any>();

        // Helper to retrieve or initialize a calendar day entry
        const getOrCreateDay = (dateStr: string) => {
          let day = calendarDays.get(dateStr);
          if (!day) {
            day = {
              date: dateStr,
              total_tasks: 0,
              completed_tasks: 0,
              in_progress_tasks: 0,
              status_counts: {},
              tasks: [],
            };
            calendarDays.set(dateStr, day);
          }
          return day;
        };

        // Helper to register a task under a specific calendar date (dateStr: 'YYYY-MM-DD').
        // Ensures deduplication by task ID and accumulates total counts, status breakdowns, and task items.
        const addTaskToDay = (dateStr: string, row: any) => {
          if (!dateStr) return;
          if (startDateStr && dateStr < startDateStr) return;
          if (endDateStr && dateStr > endDateStr) return;

          const day = getOrCreateDay(dateStr);
          const taskId = Number(row.task_id);
          // Avoid duplicate entry if task qualifies via multiple date conditions (e.g., due_date & recurrence_next_date)
          if (day.tasks.some((t: any) => t.id === taskId)) return;

          const status = String(row.task_status || "open");
          day.total_tasks += 1;
          day.status_counts[status] = (day.status_counts[status] || 0) + 1;

          // Categorize completed/terminal positive statuses for completion rate metrics
          if ([TaskStatus.COMPLETED, TaskStatus.CLOSED].includes(status as TaskStatus)) {
            day.completed_tasks += 1;
          }
          if (status === TaskStatus.IN_PROGRESS) {
            day.in_progress_tasks += 1;
          }

          let meta = row.task_assigned_users_meta;
          if (typeof meta === "string") {
            try {
              meta = JSON.parse(meta);
            } catch {
              meta = [];
            }
          }

          day.tasks.push({
            id: taskId,
            title: row.task_title,
            status: status,
            priority: row.task_priority,
            department: row.task_department,
            project_name: row.task_project_name,
            task_type: row.task_task_type,
            due_date: row.due_date,
            recurrence_next_date: row.recurrence_next_date,
            assigned_users_meta: Array.isArray(meta) ? meta : [],
          });
        };

        // Map tasks to their scheduled calendar day(s):
        // 1. Scheduled on due_date
        // 2. Scheduled on recurrence_next_date
        // 3. For recurring tasks with recurrence_rule, project future occurrences across the date window
        // 4. Fallback to start_date if neither due_date nor recurrence_next_date is set
        rawTasks.forEach((row) => {
          // 1. Scheduled on due_date
          if (row.due_date) {
            addTaskToDay(row.due_date, row);
          }
          // 2. Scheduled on recurrence_next_date
          if (row.recurrence_next_date) {
            addTaskToDay(row.recurrence_next_date, row);
          }
          // 3. If recurring task with recurrence_rule, project future occurrences in date range
          if (
            row.task_task_type === TaskType.RECURRING &&
            row.task_recurrence_rule &&
            row.task_status !== TaskStatus.CANCELLED
          ) {
            const anchorDateStr = row.recurrence_next_date || row.due_date || row.start_date;
            if (anchorDateStr) {
              let currentOccurrence = new Date(`${anchorDateStr}T00:00:00`);
              let count = row.task_recurrence_created_count || 0;
              const maxOccurrences =
                row.task_recurrence_end_type === RecurrenceEndType.AFTER_OCCURRENCES
                  ? row.task_recurrence_end_occurrences || Infinity
                  : Infinity;
              const recEndDate = row.recurrence_end_date ? new Date(`${row.recurrence_end_date}T23:59:59`) : null;

              for (let i = 0; i < 60; i++) {
                currentOccurrence = this.getNextOccurrence(currentOccurrence, row.task_recurrence_rule);
                count++;
                if (count > maxOccurrences) break;
                if (recEndDate && currentOccurrence > recEndDate) break;

                const y = currentOccurrence.getFullYear();
                const m = String(currentOccurrence.getMonth() + 1).padStart(2, "0");
                const d = String(currentOccurrence.getDate()).padStart(2, "0");
                const occStr = `${y}-${m}-${d}`;

                if (endDateStr && occStr > endDateStr) break;
                if (!startDateStr || occStr >= startDateStr) {
                  addTaskToDay(occStr, row);
                }
              }
            }
          }
          // 4. Fallback: if task has no due_date and no recurrence_next_date, but has start_date
          if (!row.due_date && !row.recurrence_next_date && row.start_date) {
            addTaskToDay(row.start_date, row);
          }
        });

        if (calendarMode) {
          // Calendar month mode: return all active calendar days sorted chronologically
          return {
            calendar_days: Array.from(calendarDays.values()).sort((a, b) => a.date.localeCompare(b.date)),
          };
        }

        if (isSingleDayDueDate) {
          // Single-day drilldown mode (Task Nested Dashboard):
          // When a user clicks a calendar day, the nested dashboard fetches dashboard stats with:
          // { start_date: 'YYYY-MM-DD', end_date: 'YYYY-MM-DD', date_field: 'due_date' }.
          // We compute full dashboard metrics (status breakdown, priority, department distributions,
          // overdue count, completion rate, and task items) directly from the day's tasks so that
          // the numbers in the nested dashboard match the calendar day's indicator badge exactly.
          const targetDayStr = String(filters.start_date);
          const singleDay = calendarDays.get(targetDayStr) || {
            date: targetDayStr,
            total_tasks: 0,
            completed_tasks: 0,
            in_progress_tasks: 0,
            status_counts: {},
            tasks: [],
          };

          const pBreakdown: Record<string, number> = { low: 0, medium: 0, high: 0, critical: 0 };
          const deptCountMap: Record<string, number> = {};
          const deptStatusMap: Record<string, Record<string, { count: number; tasks: any[] }>> = {};

          Object.values(Department).forEach((dept) => {
            deptCountMap[dept] = 0;
            deptStatusMap[dept] = {};
          });

          const todayIso = formatDateOnlyPkt(new Date());
          let overdueCount = 0;

          for (const task of singleDay.tasks) {
            const p = String(task.priority || "medium").toLowerCase();
            if (pBreakdown[p] !== undefined) pBreakdown[p]++;
            else pBreakdown.medium++;

            const st = String(task.status || "open").toLowerCase();
            if (
              targetDayStr < todayIso &&
              ![TaskStatus.COMPLETED, TaskStatus.CLOSED, TaskStatus.APPROVED, TaskStatus.CANCELLED].includes(st as TaskStatus)
            ) {
              overdueCount++;
            }

            const taskAssigneeDepartments = new Set<string>();
            if (Array.isArray(task.assigned_users_meta) && task.assigned_users_meta.length > 0) {
              task.assigned_users_meta.forEach((meta: any) => {
                if (meta.department) taskAssigneeDepartments.add(meta.department.toLowerCase());
              });
            }
            if (taskAssigneeDepartments.size === 0 && task.department) {
              taskAssigneeDepartments.add(task.department.toLowerCase());
            }

            taskAssigneeDepartments.forEach((dept) => {
              deptCountMap[dept] = (deptCountMap[dept] || 0) + 1;
              if (!deptStatusMap[dept]) deptStatusMap[dept] = {};
              if (!deptStatusMap[dept][st]) {
                deptStatusMap[dept][st] = { count: 0, tasks: [] };
              }
              deptStatusMap[dept][st].count++;
              deptStatusMap[dept][st].tasks.push({ id: task.id, title: task.title });
            });
          }

          const deptBreakdown = Object.values(Department)
            .map((dept) => ({
              department: dept,
              count: deptCountMap[dept] || 0,
            }))
            .filter((item) => item.count > 0);

          const deptStatusBreakdown: Record<string, any> = {};
          Object.values(Department).forEach((dept) => {
            deptStatusBreakdown[dept] = deptStatusMap[dept] || {};
          });

          const completionRate =
            singleDay.total_tasks > 0
              ? parseFloat(((singleDay.completed_tasks / singleDay.total_tasks) * 100).toFixed(2))
              : 0;

          return {
            total_tasks: singleDay.total_tasks,
            status_breakdown: {
              open: singleDay.status_counts.open || 0,
              in_progress: singleDay.status_counts.in_progress || 0,
              pending_approval: singleDay.status_counts.pending_approval || 0,
              approved: singleDay.status_counts.approved || 0,
              completed: singleDay.status_counts.completed || 0,
              closed: singleDay.status_counts.closed || 0,
              rejected: singleDay.status_counts.rejected || 0,
              cancelled: singleDay.status_counts.cancelled || 0,
              draft: singleDay.status_counts.draft || 0,
              blocked: singleDay.status_counts.blocked || 0,
              ...singleDay.status_counts,
            },
            priority_breakdown: pBreakdown,
            department_breakdown: deptBreakdown.reduce(
              (acc, item) => ({ ...acc, [item.department]: +item.count }),
              {},
            ),
            department_status_breakdown: deptStatusBreakdown,
            overdue_tasks: overdueCount,
            completion_rate: completionRate,
            tasks: singleDay.tasks,
          };
        }
      }

      const totalTasks = await qb.getCount();

      const statusBreakdown = await qb
        .clone()
        .select("task.status", "status")
        .addSelect("COUNT(task.id)", "count")
        .groupBy("task.status")
        .getRawMany();

      const priorityBreakdown = await qb
        .clone()
        .select("task.priority", "priority")
        .addSelect("COUNT(task.id)", "count")
        .groupBy("task.priority")
        .getRawMany();

      // Get all tasks first to process assignee departments
      const allTasks = await qb.clone().getMany();
      
      // Aggregate department breakdown by assignees
      const deptCountMap: Record<string, number> = {};
      const deptStatusMap: Record<string, Record<string, { count: number; tasks: any[] }>> = {};
      
      // Initialize department maps
      Object.values(Department).forEach((dept) => {
        deptCountMap[dept] = 0;
        deptStatusMap[dept] = {};
      });
      
      // Process each task
      for (const task of allTasks) {
        const taskAssigneeDepartments = new Set<string>();
        
        // Get unique departments from assigned_users_meta
        if (Array.isArray(task.assigned_users_meta) && task.assigned_users_meta.length > 0) {
          task.assigned_users_meta.forEach((meta) => {
            if (meta.department) {
              taskAssigneeDepartments.add(meta.department.toLowerCase());
            }
          });
        }
        
        // If no assignees, use task.department as fallback
        if (taskAssigneeDepartments.size === 0 && task.department) {
          taskAssigneeDepartments.add(task.department.toLowerCase());
        }
        
        // Count task for each relevant department
        taskAssigneeDepartments.forEach((dept) => {
          // Increment count
          deptCountMap[dept] = (deptCountMap[dept] || 0) + 1;
          
          // Update status breakdown
          const status = task.status || "open";
          if (!deptStatusMap[dept][status]) {
            deptStatusMap[dept][status] = { count: 0, tasks: [] };
          }
          deptStatusMap[dept][status].count++;
          deptStatusMap[dept][status].tasks.push({
            id: task.id,
            title: task.title,
          });
        });
      }

      // Build department breakdown, only including departments with tasks
      const departmentBreakdown = Object.values(Department)
        .map((dept) => ({
          department: dept,
          count: deptCountMap[dept] || 0,
        }))
        .filter((item) => item.count > 0);

      // Build department_status_breakdown including ALL departments from enum
      const departmentStatusBreakdown: Record<string, any> = {};
      Object.values(Department).forEach((dept) => {
        departmentStatusBreakdown[dept] = deptStatusMap[dept] || {};
      });

      const overdueTasks = await qb
        .clone()
        .andWhere(`task.due_date < ${sqlPktToday()}`)
        .andWhere("task.status NOT IN (:...completedStatuses)", {
          completedStatuses: [
            TaskStatus.COMPLETED,
            TaskStatus.CLOSED,
            TaskStatus.CANCELLED,
          ],
        })
        .getCount();

      const completedTasks = await qb
        .clone()
        .andWhere("task.status IN (:...completedStatuses)", {
          completedStatuses: [
            TaskStatus.CLOSED,
            TaskStatus.COMPLETED,
          ],
        })
        .getCount();

      const completionRate =
        totalTasks > 0 ? ((completedTasks / totalTasks) * 100).toFixed(2) : 0;

      return {
        total_tasks: totalTasks,
        status_breakdown: statusBreakdown.reduce(
          (acc, item) => ({ ...acc, [item.status]: +item.count }),
          {},
        ),
        priority_breakdown: priorityBreakdown.reduce(
          (acc, item) => ({ ...acc, [item.priority]: +item.count }),
          {},
        ),
        // departmentBreakdown is already { dept: count } object from our map, so convert array to object
        department_breakdown: departmentBreakdown.reduce(
          (acc, item) => ({ ...acc, [item.department]: +item.count }),
          {},
        ),
        // departmentStatusBreakdown is already an object, no need to reduce!
        department_status_breakdown: departmentStatusBreakdown,
        overdue_tasks: overdueTasks,
        completion_rate: parseFloat(completionRate as string),
        // Format task dates as timezone-neutral 'YYYY-MM-DD' strings for the dashboard task list
        tasks: allTasks.map((t) => {
          const formatDate = (d: any) => {
            if (!d) return null;
            if (typeof d === "string") return d.slice(0, 10);
            if (d instanceof Date) {
              const y = d.getFullYear();
              const m = String(d.getMonth() + 1).padStart(2, "0");
              const day = String(d.getDate()).padStart(2, "0");
              return `${y}-${m}-${day}`;
            }
            return null;
          };
          return {
            id: t.id,
            title: t.title,
            status: t.status,
            priority: t.priority,
            department: t.department,
            project_name: t.project_name,
            task_type: t.task_type,
            due_date: formatDate(t.due_date),
            recurrence_next_date: formatDate(t.recurrence_next_date),
            assigned_users_meta: t.assigned_users_meta || [],
          };
        }),
      };
    } catch (e) {
      throw e;
    }
  }

  async getReports(query: any, currentUser?: User) {
    try {
      const dateField =
        query?.date_field === "completed"
          ? "task.completed_date"
          : query?.date_field === "due_date"
            ? "task.due_date"
            : "task.created_at";
      const qb = this.taskRepo.createQueryBuilder("task");
      qb.andWhere(
        "(task.project_id IS NULL OR task.project_id NOT LIKE :pendingDonationPrefix)",
        { pendingDonationPrefix: "donation-pending:%" },
      );
      
      // Org-wide visibility mirrors getDashboardStats logic above (role + perms)
      const perms = currentUser
        ? await this.permissionsService.getUserPermissions(Number(currentUser.id))
        : null;
      const deptKey =
        currentUser?.department &&
        perms?.[currentUser.department]?.tasks
          ? currentUser.department
          : null;
      const modulePermissions =
        (deptKey ? perms?.[deptKey]?.tasks : null) ||
        perms?.admin?.tasks ||
        perms?.tasking?.tasks ||
        perms?.tasks ||
        {};
      const reportsPerm = modulePermissions?.reports || {};
      const isSuperAdminOrAdmin =
        currentUser &&
        (currentUser.role === UserRole.SUPER_ADMIN ||
          currentUser.role === UserRole.ADMIN ||
          (perms && (perms as any).super_admin === true) ||
          reportsPerm.view_all === true);

      // Single-day drill-down by due date: match due_date, recurrence_next_date,
      // or active recurring tasks to ensure reports mirror the calendar view and nested dashboard task lists.
      if (query.date_field === "due_date" && query.start_date && query.start_date === query.end_date) {
        qb.andWhere(
          new Brackets((dqb) => {
            dqb.where("task.due_date = CAST(:singleDate AS date)", { singleDate: query.start_date });
            dqb.orWhere("task.recurrence_next_date = CAST(:singleDate AS date)", { singleDate: query.start_date });
            dqb.orWhere(
              "(task.task_type = :recType AND (task.recurrence_end_date IS NULL OR task.recurrence_end_date >= CAST(:singleDate AS date)) AND task.status != :recCancelled)",
              {
                recType: TaskType.RECURRING,
                singleDate: query.start_date,
                recCancelled: TaskStatus.CANCELLED,
              },
            );
          }),
        );
      } else {
        if (query.start_date) {
          qb.andWhere(`${dateField} >= :start_date`, {
            start_date: query.start_date,
          });
        }
        if (query.end_date) {
          // Use an exclusive next-day bound so the whole end date is included.
          qb.andWhere(
            query.date_field === "due_date"
              ? `${dateField} <= CAST(:end_date AS date)`
              : `${dateField} < (CAST(:end_date AS date) + INTERVAL '1 day')`,
            {
              end_date: query.end_date,
            },
          );
        }
      }
      if (query.project_id) {
        qb.andWhere("task.project_id = :project_id", {
          project_id: query.project_id,
        });
      }

      const teamPerformance =
        query.team_performance === true || query.team_performance === "true";
      // Keep report aggregates on the Task List's direct-report scope; All uses it only with view_team.
      const directReportIds =
        currentUser &&
        (teamPerformance ||
          query.view_type === "assigned_to_team" ||
          (query.view_type === "all" && reportsPerm.view_team === true))
          ? await this.dataScopeService.getDirectReportIds(currentUser.id)
          : [];

      if (teamPerformance && currentUser) {
        await this.applyDirectReportsTaskFilter(
          qb,
          currentUser,
          "Rpt",
          directReportIds,
        );
      }

      if (query.view_type === "created" && currentUser) {
        qb.andWhere("task.created_by_id = :currentUserId", {
          currentUserId: currentUser.id,
        });
      } else if (query.view_type === "assigned" && currentUser) {
        qb.andWhere(
          new Brackets((dqb) => {
            dqb.where(
              "task.assigned_user_ids @> ARRAY[:currentUserId]::int[]",
              { currentUserId: currentUser.id },
            );
            dqb.orWhere("task.assigned_users_meta @> :metaObj::jsonb", {
              metaObj: JSON.stringify([{ user_id: currentUser.id }]),
            });
          }),
        );
      } else if (query.view_type === "assigned_to_team" && currentUser) {
        // Keep report aggregates aligned with the Task List's team tab.
        await this.applyDirectReportsTaskFilter(
          qb,
          currentUser,
          "RptView",
          directReportIds,
        );
      } else if (query.view_type === "approval_tasks" && currentUser) {
        this.applyApprovalResponsibilityFilter(qb, currentUser, "Rpt");
      }

      // Apply visibility filters last, in a single bracket to ensure correct logic
      if (!isSuperAdminOrAdmin) {
        qb.andWhere(
          new Brackets((mainQb) => {
            // Keep role visibility as the access boundary for non-admin users.
            this.applyRoleFiltersWithoutBrackets(
              mainQb,
              currentUser,
              directReportIds,
            );
            if (reportsPerm.view_dept === true) {
              // Keep chart and aggregate visibility consistent with stats and role permissions.
              this.applyDepartmentReportVisibility(
                mainQb,
                currentUser,
                "ReportScope",
              );
            }
          }),
        );

        // Keep this as an AND: OR-ing department membership with role visibility exposed unrelated tasks.
        if (query.department) {
          const lowerDept = String(query.department).toLowerCase();
          qb.andWhere(
            new Brackets((dqb) => {
              if (
                query.strictDepartment === true ||
                query.strictDepartment === "true"
              ) {
                dqb.where("task.department = :filterDept", {
                  filterDept: lowerDept,
                });
              } else {
                dqb.where("task.assigned_users_meta @> :deptMeta::jsonb", {
                  deptMeta: JSON.stringify([{ department: lowerDept }]),
                });
                dqb.orWhere("task.department = :filterDept", {
                  filterDept: lowerDept,
                });
              }
            }),
          );
        }
      } else {
        // Admin/super admin: just apply department filter if present
        if (query.department) {
          const lowerDept = String(query.department).toLowerCase();
          if (
            query.strictDepartment === true ||
            query.strictDepartment === "true"
          ) {
            qb.andWhere("task.department = :filterDept", {
              filterDept: lowerDept,
            });
          } else {
            qb.andWhere(
              new Brackets((dqb) => {
                dqb.where("task.assigned_users_meta @> :deptMeta::jsonb", {
                  deptMeta: JSON.stringify([{ department: lowerDept }]),
                });
                dqb.orWhere("task.department = :filterDept", {
                  filterDept: lowerDept,
                });
              }),
            );
          }
        }
      }

      const tasks = await qb.getMany();

      const userCountsMap: Record<
        string,
        {
          label: string;
          name: string; // Added name property
          count: number;
          statuses: Record<string, number>;
          tasks: any[];
          in_progress_count: number;
          completed_count: number;
          overdue_count: number;
          role: string;
        }
      > = {};
      const projectCountsMap: Record<
        string,
        { count: number; statuses: Record<string, number>; tasks: any[] }
      > = {};
      let totalDays = 0;
      let completedCount = 0;

      // Collect all user IDs from tasks FIRST
      const allUserIds = new Set<number>();
      for (const t of tasks) {
        if (Array.isArray(t.assigned_user_ids)) {
          t.assigned_user_ids.forEach((id) => allUserIds.add(Number(id)));
        }
        if (teamPerformance && Array.isArray(t.assigned_users_meta)) {
          t.assigned_users_meta.forEach((meta) => {
            const id = Number(meta?.user_id);
            if (id > 0) allUserIds.add(id);
          });
        }
      }

      // Fetch all users that are assigned to any of the filtered tasks
      const usersListQuery = this.userRepo
        .createQueryBuilder("user")
        .where("(user.isActive = true OR user.isActive IS NULL)");

      // If there are user IDs in allUserIds, filter to include only those users
      if (directReportIds) {
        if (directReportIds.length > 0) {
          usersListQuery.andWhere("user.id IN (:...userIds)", {
            userIds: directReportIds,
          });
        } else {
          usersListQuery.andWhere("1 = 0");
        }
      } else if (allUserIds.size > 0) {
        usersListQuery.andWhere("user.id IN (:...userIds)", { 
          userIds: Array.from(allUserIds) 
        });
      }

      const usersList = await usersListQuery.getMany();

      // Build user names map
      const userNamesMap = new Map<
        number,
        { name: string; role: string; id: number }
      >();
      usersList.forEach((u) => {
        const name =
          `${u.first_name || ""} ${u.last_name || ""}`.trim() ||
          u.email ||
          `User #${u.id}`;
        userNamesMap.set(Number(u.id), { name, role: u.role, id: u.id });
      });

      // Initialize userCountsMap only with users in usersList
      usersList.forEach((u) => {
        const userId = Number(u.id);
        const name =
          `${u.first_name || ""} ${u.last_name || ""}`.trim() ||
          u.email ||
          `User #${u.id}`;
        userCountsMap[userId] = {
          label: name,
          name: name, // Explicit name field
          role: u.role,
          count: 0,
          statuses: {},
          tasks: [],
          in_progress_count: 0,
          completed_count: 0,
          overdue_count: 0,
        };
      });

      const now = new Date();
      now.setHours(0, 0, 0, 0);

      for (const t of tasks) {
        const isOverdue =
          t.due_date &&
          new Date(t.due_date) < now &&
          ![
            TaskStatus.CLOSED,
            TaskStatus.COMPLETED,
            TaskStatus.CANCELLED,
            TaskStatus.APPROVED,
          ].includes(t.status);

        const taskAssigneeIds = new Set<number>(
          Array.isArray(t.assigned_user_ids)
            ? t.assigned_user_ids.map((id) => Number(id))
            : [],
        );
        if (teamPerformance && Array.isArray(t.assigned_users_meta)) {
          t.assigned_users_meta.forEach((meta) => {
            const id = Number(meta?.user_id);
            if (id > 0) taskAssigneeIds.add(id);
          });
        }

        if (taskAssigneeIds.size > 0) {
          for (const userId of taskAssigneeIds) {
            // Only include users that are in our filtered usersList
            if (userCountsMap[userId]) {
              userCountsMap[userId].count++;

              // Track status breakdown
              const status = t.status || "open";
              userCountsMap[userId].statuses[status] =
                (userCountsMap[userId].statuses[status] || 0) + 1;

              // Store task details for tooltip
              const projectName = t.project_name || null;
              userCountsMap[userId].tasks.push({
                title: t.title,
                status: t.status,
                project: projectName,
                department: t.department,
              });

              if (t.status === TaskStatus.IN_PROGRESS) {
                userCountsMap[userId].in_progress_count++;
              }
              if (
                t.status === TaskStatus.CLOSED ||
                t.status === TaskStatus.COMPLETED
              ) {
                userCountsMap[userId].completed_count++;
              }
              if (isOverdue) {
                userCountsMap[userId].overdue_count++;
              }
            }
          }
        } else {
          const label = "Unassigned";
          if (!userCountsMap[label]) {
            userCountsMap[label] = {
              label: "Unassigned",
              name: "Unassigned",
              count: 0,
              statuses: {},
              tasks: [],
              in_progress_count: 0,
              completed_count: 0,
              overdue_count: 0,
              role: "",
            };
          }
          userCountsMap[label].count++;

          // Track status breakdown
          const status = t.status || "open";
          userCountsMap[label].statuses[status] =
            (userCountsMap[label].statuses[status] || 0) + 1;

          // Store task details for tooltip
          const projectName = t.project_name || null;
          userCountsMap[label].tasks.push({
            title: t.title,
            status: t.status,
            project: projectName,
            department: t.department,
          });

          if (t.status === TaskStatus.IN_PROGRESS) {
            userCountsMap[label].in_progress_count++;
          }
          if (
            t.status === TaskStatus.CLOSED ||
            t.status === TaskStatus.COMPLETED
          ) {
            userCountsMap[label].completed_count++;
          }
          if (isOverdue) {
            userCountsMap[label].overdue_count++;
          }
        }

        const projectKey = t.project_name || "No Project";
        if (!projectCountsMap[projectKey]) {
          projectCountsMap[projectKey] = {
            count: 0,
            statuses: {},
            tasks: [],
          };
        }
        projectCountsMap[projectKey].count++;

        // Track status breakdown
        const status = t.status || "open";
        projectCountsMap[projectKey].statuses[status] =
          (projectCountsMap[projectKey].statuses[status] || 0) + 1;

        // Store task details for tooltip
        const assignees = t.assigned_user_ids
          ? t.assigned_user_ids
              .map((id) => userNamesMap.get(Number(id))?.name)
              .filter(Boolean)
          : [];

        projectCountsMap[projectKey].tasks.push({
          title: t.title,
          department: t.department,
          status: t.status,
          assignees: assignees,
          assignee_names: assignees.join(", ") || "Unassigned",
        });

        if (t.start_date && t.completed_date) {
          const start = new Date(t.start_date);
          const completed = new Date(t.completed_date);
          const diffMs = completed.getTime() - start.getTime();
          const days = diffMs / (1000 * 60 * 60 * 24);
          if (!isNaN(days) && days >= 0) {
            totalDays += days;
            completedCount += 1;
          }
        }
      }

      const users = Object.entries(userCountsMap)
        .filter(([id, item]: [string, any]) => item.count > 0) // Only include users with tasks
        .filter(([id, item]: [string, any]) => {
          // Exclude logged-in user when "Created by Me" filter is active
          if (query.view_type === "created" && currentUser) {
            return Number(id) !== Number(currentUser.id);
          }
          return true;
        })
        .map(([id, item]: [string, any]) => ({
          id: isNaN(Number(id)) ? null : Number(id),
          label: item.label,
          name: item.label, // Add name field as well for compatibility
          count: item.count,
          statuses: item.statuses,
          tasks: item.tasks.slice(0, 100), // Limit to 100 tasks for performance
          in_progress_count: item.in_progress_count,
          completed_count: item.completed_count,
          overdue_count: item.overdue_count,
          role: item.role,
          rate:
            item.count > 0
              ? parseFloat(
                  ((item.completed_count / item.count) * 100).toFixed(1),
                )
              : 0,
        }));
      const projects = Object.entries(projectCountsMap).map(
        ([label, data]) => ({
          label,
          count: data.count,
          statuses: data.statuses,
          tasks: data.tasks.slice(0, 100), // Limit to 100 tasks for performance
        }),
      );
      const avgCompletionDays =
        completedCount > 0 ? +(totalDays / completedCount).toFixed(2) : null;

      const stats = await this.getDashboardStats(
        {
          start_date: query.start_date,
          end_date: query.end_date,
          department: query.department,
          project_id: query.project_id,
          view_type: query.view_type,
        },
        currentUser,
      );

      return {
        users,
        projects,
        avgCompletionDays,
        stats,
      };
    } catch (e) {
      throw e;
    }
  }

  public resolveSubtaskId(id: number | string): number | null {
    if (typeof id === "string") {
      if (id.startsWith("subtask-")) {
        const parsed = parseInt(id.replace("subtask-", ""), 10);
        return isNaN(parsed) ? null : parsed;
      }
    }
    return null;
  }

  async findOneSubtask(
    subtaskId: number,
    currentUser?: User,
    options: { filterMov?: boolean } = {},
  ): Promise<any> {
    const subtask = await this.taskSubtaskRepo.findOne({
      where: { id: subtaskId },
      relations: [
        "task",
        "task.created_by",
        "task.attachments",
        "task.comments",
        "task.comments.author",
        "task.activities",
        "task.activities.performed_by",
        "parent_subtask",
        "children",
        "created_by",
        "updated_by",
      ],
    });

    if (!subtask) {
      throw new NotFoundException("Subtask not found");
    }

    const parentTask = subtask.task;
    if (!parentTask) {
      throw new NotFoundException("Parent task for subtask not found");
    }

    const reporterIds = this.getReporterIds(parentTask);
    let reportedToUsers: User[] = [];
    if (reporterIds.length > 0) {
      reportedToUsers = await this.userRepo.find({
        where: { id: In(reporterIds) },
      });
    }

    if (currentUser) {
      const perms = await this.getTaskPermissionsForUser(currentUser);
      const userId = Number(currentUser.id);
      const isSuperAdmin =
        currentUser.role === UserRole.SUPER_ADMIN ||
        currentUser.role === UserRole.ADMIN;
      const isParentCreator =
        parentTask.created_by_id != null &&
        Number(parentTask.created_by_id) === userId;
      const isSubtaskCreator =
        subtask.created_by_id != null &&
        Number(subtask.created_by_id) === userId;
      const isSubtaskAssignee = this.isSubtaskAssignee(subtask, currentUser, parentTask);
      const isParentAssignee = this.isSubtaskTaskAssignee(parentTask, currentUser);
      const isReporter = reporterIds.includes(userId);

      if (
        !perms.canView &&
        !isSuperAdmin &&
        !isParentCreator &&
        !isSubtaskCreator &&
        !isSubtaskAssignee &&
        !isParentAssignee &&
        !isReporter
      ) {
        throw new ForbiddenException("You do not have access to view this subtask");
      }
    }

    const allComments = parentTask.comments || [];
    const subtaskTag = `[Subtask #${subtask.id}`;
    const comments = allComments.map((c) => ({
      ...c,
      is_subtask_comment: typeof c.content === "string" && c.content.includes(subtaskTag),
    }));

    const attachments = parentTask.attachments || [];

    const activities = (parentTask.activities || []).filter((act: any) => {
      const meta = act.metadata || {};
      return !meta.subtask_id || Number(meta.subtask_id) === subtaskId;
    });

    const taskView: any = {
      id: `subtask-${subtask.id}`,
      raw_subtask_id: subtask.id,
      title: subtask.title,
      description: subtask.description || "",
      status: subtask.status,
      priority: subtask.priority,
      depth: subtask.depth,
      progress: subtask.progress || 0,
      mov_items: subtask.mov_items || [],
      start_date: subtask.start_date,
      due_date: subtask.due_date,
      completed_date: subtask.completed_date,
      last_progress_notes: subtask.last_progress_notes,
      created_at: subtask.created_at,
      updated_at: subtask.updated_at,
      created_by_id: subtask.created_by_id || parentTask.created_by_id,
      created_by: subtask.created_by || parentTask.created_by,
      updated_by_id: subtask.updated_by_id,
      updated_by: subtask.updated_by,
      assigned_user_ids:
        Array.isArray(subtask.assigned_user_ids) && subtask.assigned_user_ids.length > 0
          ? subtask.assigned_user_ids
          : parentTask.assigned_user_ids || [],
      assigned_users_meta:
        Array.isArray(subtask.assigned_users_meta) && subtask.assigned_users_meta.length > 0
          ? subtask.assigned_users_meta
          : parentTask.assigned_users_meta || [],
      department: parentTask.department,
      project_id: parentTask.project_id,
      project: (parentTask as any).project,
      workflow_type: parentTask.workflow_type || TaskWorkflowType.APPROVAL_REQUIRED,
      approval_required_user_ids:
        parentTask.approval_required_user_ids ||
        (parentTask.created_by_id ? [parentTask.created_by_id] : []),
      reported_to: reporterIds.length > 0 ? reporterIds : null,
      reported_to_ids: reporterIds.length > 0 ? reporterIds : null,
      reported_to_id: reporterIds.length > 0 ? reporterIds[0] : null,
      reported_to_users: reportedToUsers,
      is_subtask: true,
      parent_task_id: parentTask.id,
      parent_task: {
        id: parentTask.id,
        title: parentTask.title,
        status: parentTask.status,
        department: parentTask.department,
        created_by_id: parentTask.created_by_id,
        created_by: parentTask.created_by,
        assigned_user_ids: parentTask.assigned_user_ids || [],
        assigned_users_meta: parentTask.assigned_users_meta || [],
      },
      parent_subtask_id: subtask.parent_subtask_id,
      parent_subtask: subtask.parent_subtask
        ? {
            id: subtask.parent_subtask.id,
            title: subtask.parent_subtask.title,
            status: subtask.parent_subtask.status,
          }
        : null,
      comments,
      attachments,
      activities,
      subtasks: subtask.children || [],
    };

    return taskView;
  }

  async findOne(
    id: number | string,
    currentUser?: User,
    options: { filterMov?: boolean } = {},
  ): Promise<Task> {
    try {
      const subtaskId = this.resolveSubtaskId(id);
      if (subtaskId) {
        return (await this.findOneSubtask(subtaskId, currentUser, options)) as any;
      }

      const numericId = typeof id === "number" ? id : parseInt(id, 10);
      if (isNaN(numericId)) {
        throw new NotFoundException("Assignee cannot be appproved and rejected");
      }

      const qb = this.taskRepo
        .createQueryBuilder("task")
        .where("task.id = :id", { id: numericId })
        .leftJoinAndSelect("task.attachments", "attachments")
        .leftJoin("attachments.uploaded_by", "attachment_uploaded_by")
        .addSelect("attachment_uploaded_by.id")
        .leftJoinAndSelect("task.comments", "comments")
        .leftJoinAndSelect("comments.author", "comment_author")
        .leftJoinAndSelect("task.activities", "activities")
        .leftJoinAndSelect("activities.performed_by", "activity_performed_by")
        .leftJoinAndSelect("task.created_by", "created_by")
        .leftJoinAndSelect("task.updated_by", "updated_by");

      const task = await qb.getOne();
      if (!task) {
        const subtask = await this.taskSubtaskRepo.findOne({
          where: { id: numericId },
        });
        if (subtask) {
          return (await this.findOneSubtask(numericId, currentUser, options)) as any;
        }
        throw new NotFoundException("Task not found");
      }

      // Retrieve all reporting manager IDs for the task and hydrate full User entities
      // into `reported_to_users` for frontend display (without requiring `reported_to_users_meta` column).
      const reporterIds = this.getReporterIds(task);

      task.reported_to = reporterIds.length > 0 ? reporterIds : null;
      task.reported_to_ids = reporterIds.length > 0 ? reporterIds : null;
      task.reported_to_id = reporterIds.length > 0 ? reporterIds[0] : null;

      if (reporterIds.length > 0) {
        const reporterUsers = await this.userRepo.find({
          where: { id: In(reporterIds) },
        });
        (task as any).reported_to_users = reporterUsers;
      } else {
        (task as any).reported_to_users = [];
      }

      if (currentUser) {
        const perms = await this.getTaskPermissionsForUser(currentUser);
        const userId = Number(currentUser.id);
        const assignedIds = Array.isArray(task.assigned_user_ids)
          ? task.assigned_user_ids
              .map((v) => Number(v))
              .filter((v) => !isNaN(v))
          : [];
        const approverIds = Array.isArray(task.approval_required_user_ids)
          ? task.approval_required_user_ids
              .map((v) => Number(v))
              .filter((v) => !isNaN(v))
          : [];
        const isMetaAssignee =
          Array.isArray(task.assigned_users_meta) &&
          task.assigned_users_meta.some(
            (meta: any) => Number(meta.user_id) === userId,
          );
        const isAssignee = assignedIds.includes(userId) || isMetaAssignee;
        const isApprover = approverIds.includes(userId);
        const isReporterOrCreator =
          reporterIds.includes(userId) ||
          (task.created_by_id != null && Number(task.created_by_id) === userId);

        // E. Check if user is a manager of any assigned user's department
        const isManagerOfAssignee =
          currentUser.department &&
          (currentUser.role === UserRole.DEPT_HEAD ||
            currentUser.role === UserRole.MANAGER ||
            currentUser.role === UserRole.TEAM_LEAD) &&
          Array.isArray(task.assigned_users_meta) &&
          task.assigned_users_meta.some(
            (meta) => meta.department === currentUser.department,
          );

        const isAdminRole =
          currentUser.role === UserRole.SUPER_ADMIN ||
          currentUser.role === UserRole.ADMIN;

        let isSubtaskAssignee = false;
        if (
          !perms.canView &&
          !isAdminRole &&
          !isAssignee &&
          !isApprover &&
          !isReporterOrCreator &&
          !isManagerOfAssignee
        ) {
          isSubtaskAssignee =
            (await this.taskSubtaskRepo
              .createQueryBuilder("sub")
              .where("sub.task_id = :taskId", { taskId: task.id })
              .andWhere(
                new Brackets((sb) => {
                  sb.where("sub.assigned_user_ids @> ARRAY[:userId]::int[]", {
                    userId,
                  });
                  sb.orWhere(
                    "EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(sub.assigned_users_meta, '[]'::jsonb)) AS s_assignee WHERE (s_assignee->>'user_id')::int = :userId)",
                    { userId },
                  );
                }),
              )
              .getCount()) > 0;
        }

        if (
          !perms.canView &&
          !isAdminRole &&
          !isAssignee &&
          !isApprover &&
          !isReporterOrCreator &&
          !isManagerOfAssignee &&
          !isSubtaskAssignee
        ) {
          throw new ForbiddenException(
            "Insufficient permissions to view this task",
          );
        }
      }

      // Add recurrence info if applicable
      const recurrence_info = this.calculateRecurrenceInfo(task);
      if (recurrence_info) {
        (task as any).recurrence_info = recurrence_info;
      }

      // Backward compatibility: extract MOV items from description and clean up description
      const movHeader = "[MOV CHECKLIST]";
      if (!Array.isArray(task.mov_items) || task.mov_items.length === 0) {
        const desc = task.description || "";
        const movStartIndex = desc.indexOf(movHeader);
        if (movStartIndex !== -1) {
          // Extract MOV items
          const extractedMovItems = desc
            .substring(movStartIndex + movHeader.length)
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.startsWith("-"))
            .map((line) => line.substring(1).trim());
          
          // Set extracted MOV items to task.mov_items
          if (extractedMovItems.length > 0) {
            task.mov_items = extractedMovItems;
          }
          
          // Clean up description by removing MOV checklist
          task.description = desc.substring(0, movStartIndex).trim();
        }
      } else {
        // If we already have mov_items, make sure description is clean
        const desc = task.description || "";
        const movStartIndex = desc.indexOf(movHeader);
        if (movStartIndex !== -1) {
          task.description = desc.substring(0, movStartIndex).trim();
        }
      }

      if (
        currentUser &&
        options.filterMov !== false &&
        !this.canViewAllMovs(task, currentUser)
      ) {
        this.filterMovItemsForUser(task, currentUser);
      }

      task.due_date_extensions = await this.extensionRepo.find({
        where: { task_id: task.id },
        relations: ["requested_by", "reviewed_by"],
        order: { created_at: "DESC" },
      });

      return task;
    } catch (e) {
      throw e;
    }
  }

  private canViewAllMovs(task: Task, currentUser: User): boolean {
    const userId = Number(currentUser.id);
    const approverIds = Array.isArray(task.approval_required_user_ids)
      ? task.approval_required_user_ids.map(Number)
      : [];
    // Allow any of the task's reporting managers full visibility of MOV checklist items
    const reporterIds = this.getReporterIds(task);
    return (
      Number(task.created_by_id) === userId ||
      reporterIds.includes(userId) ||
      approverIds.includes(userId)
    );
  }

  private filterMovItemsForUser(task: Task, currentUser: User): void {
    const assignments = Array.isArray(task.mov_assignments)
      ? task.mov_assignments
      : [];

    // Older tasks have no per-MOV assignments, so retain their existing visibility.
    if (assignments.length === 0) return;

    const userId = Number(currentUser.id);
    const visibleIndices = new Set(
      assignments
        .filter((item) => Number(item.user_id) === userId)
        .map((item) => Number(item.mov_index))
        .filter((index) => Number.isInteger(index) && index >= 0),
    );

    (task as any).mov_item_count = Array.isArray(task.mov_items)
      ? task.mov_items.length
      : 0;
    (task as any).mov_item_indices = Array.from(visibleIndices).sort(
      (a, b) => a - b,
    );
    task.mov_items = (task.mov_items || []).filter((_item, index) =>
      visibleIndices.has(index),
    );
    task.mov_assignments = assignments.filter((item) =>
      visibleIndices.has(Number(item.mov_index)),
    );
  }

  async update(
    id: number,
    dto: UpdateTaskDto,
    currentUser: User,
  ): Promise<Task> {
    try {
      const task = await this.findOne(id, currentUser, { filterMov: false });
      const perms = await this.getTaskPermissionsForUser(currentUser);

      const assignedIds = Array.isArray(task.assigned_user_ids)
        ? task.assigned_user_ids.map((v) => Number(v)).filter((v) => !isNaN(v))
        : [];
      const metaIds = Array.isArray(task.assigned_users_meta)
        ? task.assigned_users_meta
            .map((meta: any) =>
              meta && meta.user_id != null ? Number(meta.user_id) : null,
            )
            .filter((v) => v !== null && !isNaN(v as number))
        : [];
      const isCurrentUserAssignee = [...assignedIds, ...metaIds].includes(
        Number(currentUser.id),
      );
      const statusChanged = dto.status !== undefined && dto.status !== task.status;
      const statusOptions = {
        reason: (dto as any).reason,
        notes: (dto as any).notes || (dto as any).note,
        admin_override: (dto as any).admin_override,
        force_complete: (dto as any).force_complete,
      };
      if (statusChanged) {
        // Protect direct PATCH requests as well as the dedicated transition endpoint.
        this.assertTaskStatusChangeAllowed(task, currentUser, dto.status, statusOptions);
      }
      const isApprovalSubmission =
        dto.status === TaskStatus.PENDING_APPROVAL &&
        task.workflow_type === TaskWorkflowType.APPROVAL_REQUIRED &&
        isCurrentUserAssignee;
      const isAuthorizedStatusOnlyChange =
        statusChanged &&
        Object.keys(dto).every((key) =>
          [
            "status",
            "reason",
            "notes",
            "note",
            "admin_override",
            "force_complete",
          ].includes(key),
        ) &&
        ((isCurrentUserAssignee &&
          (perms.canUpdate ||
            perms.canComplete ||
            (isApprovalSubmission && perms.canView))) ||
          (dto.status === TaskStatus.CLOSED &&
            this.canChangeTaskStatus(task, currentUser, dto.status, statusOptions)));

      if (!isApprovalSubmission && !isAuthorizedStatusOnlyChange) {
        this.assertTaskMutationAllowed(task, currentUser, "update", perms);
      }
      // If user is trying to CLOSE a COMPLETED task, allow it if they are the creator or reporter
      if (
        task.status === TaskStatus.COMPLETED &&
        dto.status === TaskStatus.CLOSED
      ) {
        const currentUserId = Number(currentUser.id);
        const isCreator = Number(task.created_by_id) === currentUserId;
        // Verify if user is any of the multiple reporting managers configured for this task
        const reporterIds = this.getReporterIds(task);
        const isReporter = reporterIds.includes(currentUserId);
        const isAdmin =
          currentUser.role === UserRole.SUPER_ADMIN ||
          currentUser.role === UserRole.ADMIN;

        if (!isCreator && !isAdmin) {
          throw new ForbiddenException(
            "Only the task creator or administrator can close this task.",
          );
        }
      }

      const oldStatus = task.status;

      if (!statusChanged) {
        if (
          oldStatus === TaskStatus.CLOSED ||
          oldStatus === TaskStatus.CANCELLED
        ) {
          throw new ConflictException("Cannot edit Closed/Cancelled tasks without reopening");
        }
      }

      let newCompletedDate = task.completed_date;
      let shouldResetApprovalWorkflow = false;
      let shouldResetApprovalsForRework = false;
      let newProgress = task.progress;
      const nextStatus = dto.status ?? oldStatus;

      let assignedUsersMeta = task.assigned_users_meta;
      const previousAssignedUserIds = Array.isArray(task.assigned_user_ids)
        ? [...task.assigned_user_ids]
        : [];
      const previousApproverIds = Array.isArray(task.approval_required_user_ids)
        ? [...task.approval_required_user_ids]
        : [];
      const previousStatus = task.status;
      if (Array.isArray(dto.assigned_users)) {
        assignedUsersMeta = await this.getAssignedUsersMeta(dto.assigned_users);
      }

      if (dto.status && dto.status !== oldStatus) {
        const workflowType =
          dto.workflow_type !== undefined
            ? dto.workflow_type
            : task.workflow_type;

        if (dto.status === TaskStatus.COMPLETED) {
          newCompletedDate = newCompletedDate ?? new Date();
        }
      }

      const isApprovalWorkflow =
        task.workflow_type === TaskWorkflowType.APPROVAL_REQUIRED ||
        dto.workflow_type === TaskWorkflowType.APPROVAL_REQUIRED;
      if (
        isApprovalWorkflow &&
        nextStatus === TaskStatus.OPEN &&
        task.completed_date
      ) {
        shouldResetApprovalWorkflow = true;
        newCompletedDate = null;
        newProgress = 0;
      }
      if (
        isApprovalWorkflow &&
        ((oldStatus === TaskStatus.REJECTED && nextStatus === TaskStatus.IN_PROGRESS) ||
          (nextStatus === TaskStatus.PENDING_APPROVAL &&
            (oldStatus === TaskStatus.IN_PROGRESS ||
              (task.rejected_by_id && task.rejected_by_id.length > 0))))
      ) {
        shouldResetApprovalsForRework = true;
      }

      let updatedApprovedByIds = task.approved_by_id;
      let updatedRejectedByIds = task.rejected_by_id;

      if (shouldResetApprovalWorkflow || shouldResetApprovalsForRework) {
        const approvers = Array.isArray(task.approval_required_user_ids)
          ? task.approval_required_user_ids
              .map((v) => Number(v))
              .filter((v) => !isNaN(v))
          : [];
        if (approvers.length > 0) {
          await this.setTaskApprovalMeta(
            task.id,
            approvers.map((userId) => ({
              user_id: userId,
              decision: "pending" as const,
            })),
          );
        } else {
          await this.setTaskApprovalMeta(task.id, null);
        }
        updatedApprovedByIds = null;
        updatedRejectedByIds = null;
      }

      // Determine final MOV items (use dto.mov_items if provided, else existing)
      let finalMovItems = Array.isArray(dto.mov_items)
        ? dto.mov_items
        : task.mov_items;
      const assignedUserIds = new Set(
        (Array.isArray(dto.assigned_users)
          ? dto.assigned_users
          : task.assigned_user_ids || []
        ).map((id) => Number(id)),
      );
      const movAssignments = Array.isArray(dto.mov_assignments)
        ? dto.mov_assignments.filter(
            (item) =>
              Number.isInteger(Number(item.mov_index)) &&
              (item.user_id == null || assignedUserIds.has(Number(item.user_id))),
          )
        : dto.mov_items !== undefined && dto.mov_items.length === 0
          ? []
          : task.mov_assignments;

      // Determine final description: only the actual task description, no MOV items
      let finalDescription = task.description;
      if (dto.description != null) {
        finalDescription = dto.description;
      }

      // Backward compatibility: if we don't have mov_items but do have MOV checklist in description, extract it
      if (
        dto.mov_items === undefined &&
        (!Array.isArray(finalMovItems) || finalMovItems.length === 0)
      ) {
        const movHeader = "[MOV CHECKLIST]";
        const movStartIndex = finalDescription.indexOf(movHeader);
        if (movStartIndex !== -1) {
          // Extract MOV items from description
          const extractedMovItems = finalDescription
            .substring(movStartIndex + movHeader.length)
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.startsWith("-"))
            .map((line) => line.substring(1).trim());
          
          // Update finalDescription to remove MOV checklist
          finalDescription = finalDescription.substring(0, movStartIndex).trim();
          
          // Set extracted items as final mov_items if we have any
          if (extractedMovItems.length > 0) {
            finalMovItems = extractedMovItems;
          }
        }
      }

      const oldDueDate = task.due_date ? new Date(task.due_date).getTime() : null;
      const newDueDate = dto.due_date ? new Date(dto.due_date).getTime() : oldDueDate;

      if (dto.due_date !== undefined && newDueDate !== oldDueDate) {
        const isAdminRole =
          currentUser.role === UserRole.SUPER_ADMIN ||
          currentUser.role === UserRole.ADMIN;
        const isCreator =
          task.created_by_id != null &&
          Number(task.created_by_id) === Number(currentUser.id);
        const reporterIds = this.getReporterIds(task);
        const isReporter = reporterIds.includes(Number(currentUser.id));

        if (!isAdminRole && !isCreator && !isReporter && isCurrentUserAssignee) {
          throw new ForbiddenException(
            "Assignees cannot directly modify the due date. Please request a deadline extension via Quick Actions.",
          );
        }

        // Preserve original_due_date permanently
        if (!task.original_due_date && task.due_date) {
          task.original_due_date = task.due_date;
        }

        task.overdue_email_sent = false;
        task.last_escalated_at = null;
        task.last_escalation_level = 0;

        await this.logActivity(task, currentUser, "due_date_changed", {
          previous_due_date: task.due_date,
          new_due_date: new Date(dto.due_date),
          original_due_date: task.original_due_date || task.due_date,
        });
      }

      const { reported_to_ids, reported_to_id } =
        await this.resolveReportingManagers(dto, task);

      const oldProgress = task.progress;
      Object.assign(task, {
        title: dto.title ?? task.title,
        description: finalDescription,
        department: dto.department ?? task.department,
        priority: dto.priority ?? task.priority,
        status: dto.status ?? task.status,
        workflow_type: dto.workflow_type ?? task.workflow_type,
        task_type: dto.task_type ?? task.task_type,
        start_date: dto.start_date ? new Date(dto.start_date) : task.start_date,
        due_date: dto.due_date ? new Date(dto.due_date) : task.due_date,
        completed_date: newCompletedDate,
        project_id: dto.project_id ?? task.project_id,
        project_name: dto.project_name ?? task.project_name,
        initiative_id:
          dto.initiative_id === undefined
            ? task.initiative_id
            : await this.resolveNewInitiativeId(dto.initiative_id),
        assigned_user_ids: Array.isArray(dto.assigned_users)
          ? dto.assigned_users
          : task.assigned_user_ids,
        assigned_users_meta: assignedUsersMeta,
        recurrence_rule: dto.recurrence_rule ?? task.recurrence_rule,
        recurrence_next_date: dto.recurrence_next_date
          ? new Date(dto.recurrence_next_date)
          : task.recurrence_next_date,
        recurrence_end_type:
          dto.recurrence_end_type ?? task.recurrence_end_type,
        recurrence_end_date: dto.recurrence_end_date
          ? new Date(dto.recurrence_end_date)
          : task.recurrence_end_date,
        recurrence_end_occurrences:
          dto.recurrence_end_occurrences ?? task.recurrence_end_occurrences,
        progress: newProgress,
        // Save reporting manager IDs (supports multiple managers from DMS; no reported_to_users_meta needed)
        reported_to: reported_to_ids,
        reported_to_id,
        reported_to_ids,
        approval_required_user_ids: Array.isArray(
          dto.approval_required_user_ids,
        )
          ? dto.approval_required_user_ids
          : task.approval_required_user_ids,
        approval_due_date:
          (dto.workflow_type && dto.workflow_type !== TaskWorkflowType.APPROVAL_REQUIRED)
            ? null
            : dto.approval_due_date !== undefined
              ? (dto.approval_due_date ? new Date(dto.approval_due_date) : null)
              : task.approval_due_date,
        approved_by_id: updatedApprovedByIds,
        rejected_by_id: updatedRejectedByIds,
        updated_by_id: currentUser?.id ?? task.updated_by_id,
        mov_items: Array.isArray(finalMovItems) && finalMovItems.length > 0
          ? finalMovItems
          : dto.mov_items !== undefined
            ? null
            : task.mov_items,
        mov_assignments: movAssignments,
      });
      delete (task as any).activities;
      delete (task as any).attachments;
      delete (task as any).comments;
      delete (task as any).time_entries;
      delete (task as any).due_date_extensions;
      const saved = await this.taskRepo.save(task);

      if (saved.progress !== oldProgress) {
        await this.logActivity(saved, currentUser, "progress_updated", {
          from_progress: oldProgress,
          progress: saved.progress,
          notes: "Progress reset due to task reopening/rework.",
        });
      }
      await this.upsertTaskApprovalState(saved);
      if (shouldResetApprovalWorkflow) {
        await this.logActivity(
          saved,
          currentUser,
          "Task reopened – approval workflow reset",
          {},
        );

        const approverIds = Array.isArray(saved.approval_required_user_ids)
          ? saved.approval_required_user_ids
              .map((v) => Number(v))
              .filter((v) => !isNaN(v))
          : [];
        if (approverIds.length > 0) {
          const approvers = await this.userRepo
            .createQueryBuilder("user")
            .where("user.id IN (:...ids)", { ids: approverIds })
            .getMany();
          for (const u of approvers) {
            await this.createNotification(
              saved,
              u,
              TaskNotificationType.ASSIGNED,
            );
          }
        }
      }
      await this.logActivity(saved, currentUser, "updated", { changes: dto });

      if (newDueDate !== oldDueDate || dto.due_date === null || dto.due_date === "") {
        await this.deleteDueRemindersForTask(saved.id);
      }

      const terminalStatuses = [
        TaskStatus.COMPLETED,
        TaskStatus.CLOSED,
        TaskStatus.CANCELLED,
      ];
      if (terminalStatuses.includes(saved.status)) {
        await this.deleteDueRemindersForTask(saved.id);
      }

      if (Array.isArray(dto.assigned_users)) {
        const oldIds = new Set(
          previousAssignedUserIds.map((v) => Number(v)),
        );
        const newIds = new Set(
          (saved.assigned_user_ids || []).map((v) => Number(v)),
        );
        for (const uid of oldIds) {
          if (!newIds.has(uid)) {
            await this.deleteDueRemindersForTaskUser(saved.id, uid);
          }
        }

        await this.sendAssignmentNotifications(
          saved,
          this.getNewlyAssignedUserIds(
            previousAssignedUserIds,
            saved.assigned_user_ids,
          ),
          currentUser,
        );
      }

      if (Array.isArray(dto.approval_required_user_ids)) {
        await this.sendApproverNotifications(
          saved,
          this.getNewlyAssignedUserIds(
            previousApproverIds,
            saved.approval_required_user_ids,
          ),
          currentUser,
        );
      }

      if (dto.status !== undefined && previousStatus !== saved.status) {
        await this.sendStatusUpdateNotifications(
          saved,
          previousStatus,
          saved.status,
          currentUser,
        );
      }

      return this.findOne(saved.id, currentUser);
    } catch (e) {
      throw e;
    }
  }

  async transitionStatus(
    id: number | string,
    dto: StatusTransitionDto,
    currentUser: User,
  ): Promise<Task> {
    const subtaskId = this.resolveSubtaskId(id);
    if (subtaskId) {
      const subtask = await this.taskSubtaskRepo.findOne({
        where: { id: subtaskId },
      });
      if (!subtask) throw new NotFoundException("Subtask not found");
      await this.transitionSubtaskStatus(
        subtask.task_id,
        subtask.id,
        dto,
        currentUser,
      );
      return (await this.findOneSubtask(subtaskId, currentUser)) as any;
    }

    const task = await this.findOne(id, currentUser, { filterMov: false });
    if ((task as any).is_subtask) {
      const stId = (task as any).raw_subtask_id;
      const pId = (task as any).parent_task_id;
      await this.transitionSubtaskStatus(pId, stId, dto, currentUser);
      return (await this.findOneSubtask(stId, currentUser)) as any;
    }
    
    // Centralized validation for transition, permissions, mandatory reasons, and overrides
    const validation = this.validateStatusTransition(
      task,
      dto.status,
      currentUser,
      dto,
    );

    const oldStatus = task.status;
    const isApprovalWorkflow =
      task.workflow_type === TaskWorkflowType.APPROVAL_REQUIRED;

    let targetStatus = dto.status;
    const isRejection = dto.status === TaskStatus.REJECTED;
    if (isRejection && isApprovalWorkflow) {
      targetStatus = TaskStatus.IN_PROGRESS;
    }

    const updated = await this.update(
      task.id,
      {
        status: targetStatus,
        reason: dto.reason || dto.notes,
        notes: dto.notes,
        admin_override: dto.admin_override,
        force_complete: dto.force_complete,
      } as any,
      currentUser,
    );

    const transitionReason = dto.reason || dto.notes;

    if (
      isApprovalWorkflow &&
      dto.status === TaskStatus.PENDING_APPROVAL &&
      transitionReason
    ) {
      const approval = await this.taskApprovalRepo.findOne({
        where: { task_id: updated.id },
      });
      if (approval) {
        const existingNotes = Array.isArray(approval.submission_note)
          ? approval.submission_note
          : [];
        const noteEntry = {
          user_id: Number(currentUser.id),
          note: transitionReason.slice(0, 500),
          created_at: new Date(),
        };
        approval.submission_note = [...existingNotes, noteEntry];
        await this.taskApprovalRepo.save(approval);
      }
    }

    if (
      isApprovalWorkflow &&
      (dto.status === TaskStatus.REJECTED || isRejection) &&
      transitionReason
    ) {
      const approval = await this.taskApprovalRepo.findOne({
        where: { task_id: updated.id },
      });
      if (approval) {
        const existingNotes = Array.isArray(approval.rejected_note)
          ? approval.rejected_note
          : [];
        const noteEntry = {
          user_id: Number(currentUser.id),
          note: transitionReason.slice(0, 500),
          decided_at: new Date(),
        };
        approval.rejected_note = [...existingNotes, noteEntry];
        approval.approval_status = TaskStatus.REJECTED;
        approval.rejected_by_id = [Number(currentUser.id)];
        await this.taskApprovalRepo.save(approval);
      }
      updated.rejected_by_id = [Number(currentUser.id)];
      await this.taskRepo.save(updated);
    }

    if (
      isApprovalWorkflow &&
      dto.status === TaskStatus.APPROVED
    ) {
      const approval = await this.taskApprovalRepo.findOne({
        where: { task_id: updated.id },
      });
      if (approval) {
        const existingNotes = Array.isArray(approval.approved_note)
          ? approval.approved_note
          : [];
        const noteEntry = {
          user_id: Number(currentUser.id),
          note: (transitionReason || "Approved").slice(0, 500),
          decided_at: new Date(),
        };
        approval.approved_note = [...existingNotes, noteEntry];
        await this.taskApprovalRepo.save(approval);
      }
    }

    await this.logActivity(updated, currentUser, "status_transition", {
      from_status: oldStatus,
      to_status: updated.status,
      notes: transitionReason ? transitionReason.slice(0, 500) : undefined,
      reason: transitionReason,
      admin_override: validation.isOverride,
    });

    const terminalStatuses = [
      TaskStatus.COMPLETED,
      TaskStatus.CLOSED,
      TaskStatus.CANCELLED,
    ];
    if (terminalStatuses.includes(updated.status)) {
      await this.deleteDueRemindersForTask(updated.id);
    }
    return this.findOne(id, currentUser);
  }

  async assign(
    id: number,
    dto: AssignTaskDto,
    currentUser: User,
  ): Promise<Task> {
    try {
      const task = await this.findOne(id, currentUser, { filterMov: false });
      const oldAssignedUserIds = Array.isArray(task.assigned_user_ids)
        ? [...task.assigned_user_ids]
        : [];
      task.status =
        task.status === TaskStatus.DRAFT ? TaskStatus.OPEN : task.status;

      if (Array.isArray(dto.assigned_users)) {
        task.assigned_user_ids = dto.assigned_users;
        task.assigned_users_meta = await this.getAssignedUsersMeta(
          dto.assigned_users,
        );
        // Automatically derive all configured reporting managers from the new assignees (DMS user_managers & manager_id)
        const { reported_to_ids, reported_to_id } =
          await this.resolveReportingManagers(dto, task);
        task.reported_to = reported_to_ids;
        task.reported_to_id = reported_to_id;
        task.reported_to_ids = reported_to_ids;
      } else if (
        dto.reported_to !== undefined ||
        dto.reported_to_ids !== undefined ||
        dto.reported_to_id !== undefined
      ) {
        // Explicit reporting manager updates (without changing assignees)
        const { reported_to_ids, reported_to_id } =
          await this.resolveReportingManagers(dto, task);
        task.reported_to = reported_to_ids;
        task.reported_to_id = reported_to_id;
        task.reported_to_ids = reported_to_ids;
      }

      if (
        Array.isArray(task.assigned_users_meta) &&
        task.assigned_users_meta.length > 0
      ) {
        const firstMeta = task.assigned_users_meta[0] as any;
        if (firstMeta && firstMeta.department) {
          task.department = firstMeta.department as any;
        }
      }

      const saved = await this.taskRepo.save(task);

      if (Array.isArray(dto.assigned_users) && oldAssignedUserIds.length > 0) {
        const oldSet = new Set(oldAssignedUserIds.map((v) => Number(v)));
        const newSet = new Set(
          (saved.assigned_user_ids || []).map((v) => Number(v)),
        );
        for (const uid of oldSet) {
          if (!newSet.has(uid)) {
            await this.deleteDueRemindersForTaskUser(saved.id, uid);
          }
        }
      }

      await this.logActivity(saved, currentUser, "assigned", {
        assigned_user_ids: saved.assigned_user_ids,
      });

      await this.sendAssignmentEmailsToAssignees(saved);
      await this.sendAssignmentNotifications(
        saved,
        this.getNewlyAssignedUserIds(oldAssignedUserIds, saved.assigned_user_ids),
        currentUser,
      );

      return saved;
    } catch (e) {
      throw e;
    }
  }

  async reassign(
    id: number,
    dto: AssignTaskDto,
    currentUser: User,
  ): Promise<Task> {
    try {
      const task = await this.findOne(id, currentUser);
      const currRole = String(currentUser.role).toLowerCase();
      if (
        currRole !== UserRole.SUPER_ADMIN &&
        currRole !== UserRole.ADMIN &&
        currRole !== UserRole.MANAGER &&
        currRole !== UserRole.ASSISTANT_MANAGER &&
        currRole !== UserRole.TEAM_LEAD &&
        currRole !== UserRole.DEPT_HEAD
      ) {
        throw new ForbiddenException(
          "Only Admin/Manager/Lead roles can reassign tasks",
        );
      }
      const oldAssignedUserIds = Array.isArray(task.assigned_user_ids)
        ? [...task.assigned_user_ids]
        : null;
      const oldAssignedUsersMeta = Array.isArray(task.assigned_users_meta)
        ? [...task.assigned_users_meta]
        : null;

      if (Array.isArray(dto.assigned_users)) {
        task.assigned_user_ids = dto.assigned_users;
        task.assigned_users_meta = await this.getAssignedUsersMeta(
          dto.assigned_users,
        );
        // Automatically derive all configured reporting managers for the reassigned users
        const { reported_to_ids, reported_to_id } =
          await this.resolveReportingManagers(dto, task);
        task.reported_to = reported_to_ids;
        task.reported_to_id = reported_to_id;
        task.reported_to_ids = reported_to_ids;
      }

      const saved = await this.taskRepo.save(task);

      if (Array.isArray(dto.assigned_users) && oldAssignedUserIds) {
        const oldSet = new Set(oldAssignedUserIds.map((v) => Number(v)));
        const newSet = new Set(
          (saved.assigned_user_ids || []).map((v) => Number(v)),
        );
        for (const uid of oldSet) {
          if (!newSet.has(uid)) {
            await this.deleteDueRemindersForTaskUser(saved.id, uid);
          }
        }
      }

      const fromItems: any[] = [];
      const toItems: any[] = [];

      if (
        Array.isArray(oldAssignedUsersMeta) &&
        oldAssignedUsersMeta.length > 0
      ) {
        for (const m of oldAssignedUsersMeta) {
          if (!m) continue;
          fromItems.push({
            type: "from",
            user_id:
              typeof m.user_id === "number"
                ? m.user_id
                : Number(m.user_id) || null,
            department: m.department || null,
          });
        }
      } else if (
        Array.isArray(oldAssignedUserIds) &&
        oldAssignedUserIds.length > 0
      ) {
        for (const id of oldAssignedUserIds) {
          fromItems.push({
            type: "from",
            user_id: id,
            department: null,
          });
        }
      }

      if (
        Array.isArray(saved.assigned_users_meta) &&
        saved.assigned_users_meta.length > 0
      ) {
        for (const m of saved.assigned_users_meta as any[]) {
          if (!m) continue;
          toItems.push({
            type: "to",
            user_id:
              typeof m.user_id === "number"
                ? m.user_id
                : Number(m.user_id) || null,
            department: m.department || null,
          });
        }
      } else if (
        Array.isArray(saved.assigned_user_ids) &&
        saved.assigned_user_ids.length > 0
      ) {
        for (const id of saved.assigned_user_ids) {
          toItems.push({
            type: "to",
            user_id: id,
            department: null,
          });
        }
      }

      const details = [...fromItems, ...toItems];

      await this.logActivity(saved, currentUser, "reassigned", details);

      await this.sendAssignmentEmailsToAssignees(saved);
      await this.sendAssignmentNotifications(
        saved,
        this.getNewlyAssignedUserIds(
          oldAssignedUserIds,
          saved.assigned_user_ids,
        ),
        currentUser,
      );

      if (
        Array.isArray(saved.assigned_user_ids) &&
        saved.assigned_user_ids.length > 0
      ) {
        const users = await this.userRepo
          .createQueryBuilder("user")
          .where("user.id IN (:...ids)", { ids: saved.assigned_user_ids })
          .getMany();
        for (const u of users) {
          await this.createNotification(
            saved,
            u,
            TaskNotificationType.ASSIGNED,
          );
        }
      }

      return saved;
    } catch (e) {
      throw e;
    }
  }

  async approve(
    id: number,
    dto: ApproveTaskDto,
    currentUser: User,
  ): Promise<Task> {
    try {
      const task = await this.findOne(id, currentUser);
      if (task.workflow_type !== TaskWorkflowType.APPROVAL_REQUIRED) {
        throw new ConflictException("Task does not require approval");
      }
      if (task.status !== TaskStatus.PENDING_APPROVAL) {
        throw new ConflictException("Only tasks in 'pending_approval' status can be approved or rejected.");
      }
      const rejectionReason = (dto.reason || dto.note || "").trim();
      if (!dto.approve && !rejectionReason) {
        throw new BadRequestException("A mandatory rejection reason is required when rejecting a task.");
      }
      const approvers = Array.isArray(task.approval_required_user_ids)
        ? task.approval_required_user_ids
            .map((v) => Number(v))
            .filter((v) => !isNaN(v))
        : [];
      const isAdminRole =
        currentUser.role === UserRole.SUPER_ADMIN ||
        currentUser.role === UserRole.ADMIN;
      if (approvers.length > 0 && !isAdminRole) {
        const isConfiguredApprover = approvers.includes(Number(currentUser.id));
        if (!isConfiguredApprover) {
          throw new ForbiddenException(
            "You are not configured as an approver for this task",
          );
        }
      } else if (approvers.length === 0 && !isAdminRole) {
        const reporterIds = this.getReporterIds(task);
        const isManagement =
          Number(task.created_by_id) === Number(currentUser.id) ||
          reporterIds.includes(Number(currentUser.id));
        if (!isManagement) {
          throw new ForbiddenException(
            "Only configured approvers or task managers can approve or reject this task",
          );
        }
      }

      const now = new Date();
      const approvalState = await this.taskApprovalRepo.findOne({
        where: { task_id: task.id },
      });
      const existingMeta = Array.isArray(approvalState?.approvals_meta)
        ? (approvalState!.approvals_meta as {
            user_id: number;
            decision: "approved" | "rejected" | "pending";
            decided_at?: Date;
          }[])
        : [];
      const normalizedMeta = approvers.length
        ? approvers.map((userId) => {
            const existing = existingMeta.find(
              (m) => m && Number(m.user_id) === Number(userId),
            );
            if (existing) {
              return existing;
            }
            return {
              user_id: userId,
              decision: "pending" as const,
            };
          })
        : existingMeta;

      const updatedMeta: {
        user_id: number;
        decision: "approved" | "rejected" | "pending";
        decided_at?: Date;
      }[] = normalizedMeta.map((entry) => {
        if (Number(entry.user_id) !== Number(currentUser.id)) {
          return entry;
        }
        return {
          user_id: entry.user_id,
          decision: dto.approve ? "approved" : "rejected",
          decided_at: now,
        };
      });

      let newStatus: TaskStatus = task.status;
      if (dto.approve) {
        if (approvers.length > 0) {
          const approverMeta = updatedMeta.filter((e) =>
            approvers.includes(Number(e.user_id)),
          );
          const allApproved =
            approverMeta.length > 0 &&
            approverMeta.every((e) => e.decision === "approved");
          const anyRejected =
            approverMeta.length > 0 &&
            approverMeta.some((e) => e.decision === "rejected");
          if (allApproved) {
            newStatus = TaskStatus.APPROVED;
          } else if (anyRejected) {
            newStatus = TaskStatus.IN_PROGRESS;
          } else {
            newStatus = TaskStatus.PENDING_APPROVAL;
          }
        } else {
          newStatus = TaskStatus.APPROVED;
        }
      } else {
        newStatus = TaskStatus.IN_PROGRESS;
      }

      const oldStatus = task.status;
      task.status = newStatus;
      const normalizedMetaForSave = updatedMeta.length > 0 ? updatedMeta : null;
      if (newStatus === TaskStatus.APPROVED) {
        const approvedUserIds = updatedMeta
          .filter((m) => m && m.decision === "approved")
          .map((m) => Number(m.user_id))
          .filter((n) => Number.isInteger(n) && n > 0);
        task.approved_by_id =
          approvedUserIds.length > 0 ? approvedUserIds : null;
        task.rejected_by_id = null;
      } else if (!dto.approve || updatedMeta.some((m) => m.decision === "rejected")) {
        const rejectedUserIds = updatedMeta
          .filter((m) => m && m.decision === "rejected")
          .map((m) => Number(m.user_id))
          .filter((n) => Number.isInteger(n) && n > 0);
        task.rejected_by_id =
          rejectedUserIds.length > 0 ? rejectedUserIds : [Number(currentUser.id)];
      }
      const saved = await this.taskRepo.save(task);
      await this.setTaskApprovalMeta(task.id, normalizedMetaForSave);
      await this.upsertTaskApprovalState(saved);
      const approvalNote = (dto.reason || dto.note || "").trim();
      if (approvalNote) {
        const approvalRecord = await this.taskApprovalRepo.findOne({
          where: { task_id: task.id },
        });
        if (approvalRecord) {
          const trimmed = approvalNote.slice(0, 500);
          if (dto.approve) {
            const existingApproved = Array.isArray(approvalRecord.approved_note)
              ? approvalRecord.approved_note
              : [];
            const entry = {
              user_id: Number(currentUser.id),
              note: trimmed,
              decided_at: now,
            };
            approvalRecord.approved_note = [...existingApproved, entry];
          } else {
            const existingRejected = Array.isArray(approvalRecord.rejected_note)
              ? approvalRecord.rejected_note
              : [];
            const entry = {
              user_id: Number(currentUser.id),
              note: trimmed,
              decided_at: now,
            };
            approvalRecord.rejected_note = [...existingRejected, entry];
          }
          await this.taskApprovalRepo.save(approvalRecord);
        }
      }
      await this.logActivity(
        saved,
        currentUser,
        dto.approve ? "approved" : "rejected",
        {
          note: approvalNote,
          reason: approvalNote,
          action: dto.approve
            ? "Approved deliverables"
            : "Rejected deliverables and returned task to In Progress for corrections",
        },
      );
      await this.sendStatusUpdateNotifications(
        saved,
        oldStatus,
        saved.status,
        currentUser,
      );
      return saved;
    } catch (e) {
      throw e;
    }
  }

  async complete(id: number, currentUser: User): Promise<Task> {
    try {
      const task = await this.findOne(id, currentUser);
      // The standalone completion route must follow the same assignment rule.
      this.assertTaskStatusChangeAllowed(task, currentUser, TaskStatus.COMPLETED);
      const oldStatus = task.status;
      task.status = TaskStatus.COMPLETED;
      task.completed_date = task.completed_date ?? new Date();
      const saved = await this.taskRepo.save(task);
      await this.deleteDueRemindersForTask(saved.id);
      await this.logActivity(saved, currentUser, "completed", {});
      await this.sendStatusUpdateNotifications(
        saved,
        oldStatus,
        saved.status,
        currentUser,
      );
      return saved;
    } catch (e) {
      throw e;
    }
  }

  async getApprovalStateForTask(
    taskId: number | string,
    currentUser: User,
  ): Promise<TaskApproval | null> {
    const subtaskId = this.resolveSubtaskId(taskId);
    if (subtaskId) {
      const subtask = await this.taskSubtaskRepo.findOne({
        where: { id: subtaskId },
        relations: ["task"],
      });
      if (!subtask) return null;
      return {
        id: subtask.id,
        task_id: subtask.task_id,
        approval_status:
          subtask.status === TaskStatus.PENDING_APPROVAL
            ? "pending"
            : subtask.status === TaskStatus.APPROVED ||
              subtask.status === TaskStatus.COMPLETED
            ? "approved"
            : null,
        approved_by_id: subtask.updated_by_id || null,
        approval_required_user_ids:
          subtask.task?.approval_required_user_ids ||
          (subtask.task?.created_by_id ? [subtask.task.created_by_id] : []),
        approvals_meta: [],
      } as any;
    }

    const task = await this.findOne(taskId, currentUser);
    if ((task as any).is_subtask) {
      const rawSubtaskId = (task as any).raw_subtask_id;
      return this.getApprovalStateForTask(`subtask-${rawSubtaskId}`, currentUser);
    }
    const numericId = typeof taskId === "number" ? taskId : parseInt(taskId, 10);
    const approval = await this.taskApprovalRepo.findOne({
      where: { task_id: numericId },
    });
    return approval || null;
  }

  async getApprovalsForUserDashboard(
    currentUser: User,
  ): Promise<TaskApproval[]> {
    const userId = Number(currentUser.id);
    if (!Number.isFinite(userId)) {
      return [];
    }
    const qb = this.taskApprovalRepo
      .createQueryBuilder("ta")
      .innerJoinAndSelect("ta.task", "task")
      .where("ta.approval_required_user_ids @> ARRAY[:userId]::int[]", {
        userId,
      })
      .andWhere("ta.approval_status IS NOT NULL")
      .andWhere("task.workflow_type = :wf", {
        wf: TaskWorkflowType.APPROVAL_REQUIRED,
      })
      .andWhere("task.status NOT IN (:...excludedStatuses)", {
        excludedStatuses: [
          TaskStatus.DRAFT,
          TaskStatus.OPEN,
          TaskStatus.IN_PROGRESS,
          TaskStatus.BLOCKED,
          TaskStatus.CANCELLED,
        ],
      });

    const approvals = await qb.getMany();
    return approvals;
  }

  async addAttachment(
    id: number | string,
    dto: AddAttachmentDto,
    currentUser: User,
  ): Promise<TaskAttachment> {
    try {
      const subtaskId = this.resolveSubtaskId(id);
      let targetTaskId: number;
      let description = dto.description;

      if (subtaskId) {
        const subtask = await this.taskSubtaskRepo.findOne({
          where: { id: subtaskId },
        });
        if (!subtask) throw new NotFoundException("Subtask not found");
        targetTaskId = subtask.task_id;
        description = `[Subtask #${subtask.id}] ${dto.description || dto.file_name}`;
      } else {
        const numericId = typeof id === "number" ? id : parseInt(id, 10);
        targetTaskId = numericId;
      }

      const task = await this.findOne(targetTaskId, currentUser);
      const att = this.attachmentRepo.create({
        task,
        file_name: dto.file_name,
        file_url: dto.file_url,
        file_type: dto.file_type,
        description: description,
        is_initial: dto.is_initial || false,
        uploaded_by: currentUser,
      });
      const saved = await this.attachmentRepo.save(att);
      await this.logActivity(task, currentUser, "attachment_added", {
        file_name: dto.file_name,
      });
      return saved;
    } catch (e) {
      throw e;
    }
  }

  async removeAttachment(
    taskId: number,
    attachmentId: number,
    currentUser: User,
  ): Promise<{ deleted: boolean }> {
    try {
      const task = await this.findOne(taskId, currentUser);

      const attachment = await this.attachmentRepo.findOne({
        where: { id: attachmentId },
        relations: ["task", "uploaded_by"],
      });

      if (!attachment || !attachment.task || attachment.task.id !== task.id) {
        throw new NotFoundException("Attachment not found for this task");
      }

      // Attachment ownership, not task role, determines who may remove it.
      if (Number(attachment.uploaded_by?.id) !== Number(currentUser.id)) {
        throw new ForbiddenException(
          "You can only remove attachments you uploaded",
        );
      }

      if (attachment.file_url && attachment.file_url.startsWith("/files/")) {
        const relative = attachment.file_url.replace("/files/", "");
        const filePath = path.join(process.cwd(), "uploads", relative);
        try {
          await fs.promises.unlink(filePath);
        } catch {
          // ignore filesystem errors - metadata removal is still valid
        }
      }

      await this.attachmentRepo.remove(attachment);
      await this.logActivity(task, currentUser, "attachment_removed", {
        file_name: attachment.file_name,
      });

      return { deleted: true };
    } catch (e) {
      throw e;
    }
  }

  async addComment(
    id: number | string,
    dto: AddCommentDto,
    currentUser: User,
  ): Promise<TaskComment> {
    try {
      const subtaskId = this.resolveSubtaskId(id);
      let targetTaskId: number;
      let content = dto.content;

      if (subtaskId) {
        const subtask = await this.taskSubtaskRepo.findOne({
          where: { id: subtaskId },
        });
        if (!subtask) throw new NotFoundException("Subtask not found");
        targetTaskId = subtask.task_id;
        content = `[Subtask #${subtask.id}: ${subtask.title}]\n${dto.content}`;
      } else {
        const numericId = typeof id === "number" ? id : parseInt(id, 10);
        targetTaskId = numericId;
      }

      const task = await this.findOne(targetTaskId, currentUser);
      const mentionedUserIds = Array.from(
        new Set(
          (dto.mentioned_user_ids || [])
            .map((v) => Number(v))
            .filter((v) => Number.isInteger(v) && v > 0),
        ),
      );
      const comment = this.commentRepo.create({
        task,
        content: content,
        author: currentUser,
        mentioned_user_ids:
          mentionedUserIds.length > 0 ? mentionedUserIds : null,
      });
      const saved = await this.commentRepo.save(comment);
      const withAuthor = await this.commentRepo.findOne({
        where: { id: saved.id },
        relations: ["author"],
      });
      await this.logActivity(task, currentUser, "comment_added", {
        content: dto.content?.slice(0, 120),
        mentioned_user_ids: mentionedUserIds,
      });

      if (mentionedUserIds.length > 0) {
        await this.notifyMentionedUsersOnComment(
          task,
          dto.content,
          mentionedUserIds,
          currentUser,
        );
      }

      await this.sendCommentNotifications(
        task,
        dto.content,
        mentionedUserIds,
        currentUser,
      );

      return withAuthor || saved;
    } catch (e) {
      throw e;
    }
  }

  private async notifyMentionedUsersOnComment(
    task: Task,
    commentContent: string,
    mentionedUserIds: number[],
    author: User,
  ): Promise<void> {
    const authorId = Number(author.id);
    const recipientIds = mentionedUserIds.filter((uid) => uid !== authorId);
    if (recipientIds.length === 0) return;

    const users = await this.userRepo.find({
      where: { id: In(recipientIds) },
    });

    const authorName = this.userDisplayName(author) || "A colleague";

    for (const user of users) {
      if (!user?.email) continue;
      try {
        await this.emailService.sendTaskCommentMentionEmail(
          user,
          task,
          commentContent,
          authorName,
        );
      } catch (emailErr: any) {
        this.logger.warn(
          `Failed to send comment mention email to user ${user.id}: ${emailErr?.message}`,
        );
      }
    }
  }

  async getWorkHistory(
    id: number,
    currentUser: User,
  ): Promise<{
    entries: {
      id: number;
      seconds: number;
      created_at: Date;
      notes?: string | null;
    }[];
    total_seconds: number;
    active_entry: {
      id: number;
      started_at: Date;
    } | null;
  }> {
    const task = await this.findOne(id, currentUser);

    const entries = await this.timeEntryRepo.find({
      where: { task: { id: task.id } },
      order: { created_at: "DESC" },
    });

    const totalSeconds = entries.reduce(
      (acc, e) => acc + (Number(e.seconds) || 0),
      0,
    );

    const active = await this.timeEntryRepo.findOne({
      where: {
        task: { id: task.id },
        user: { id: currentUser.id },
        started_at: Not(IsNull()),
        stopped_at: IsNull(),
      },
      order: { created_at: "DESC" },
    });

    return {
      entries: entries.map((e) => ({
        id: e.id,
        seconds: e.seconds,
        created_at: e.created_at,
        notes: e.notes,
      })),
      total_seconds: totalSeconds,
      active_entry: active
        ? {
            id: active.id,
            started_at: active.started_at,
          }
        : null,
    };
  }

  async addTimeEntry(
    id: number,
    payload: { action: string; seconds?: number; notes?: string },
    currentUser: User,
  ): Promise<TaskTimeEntry | null> {
    const task = await this.findOne(id, currentUser);
    const action = (payload.action || "").toLowerCase();
    const now = new Date();

    if (action === "start") {
      const existing = await this.timeEntryRepo.findOne({
        where: {
          task: { id: task.id },
          user: { id: currentUser.id },
          started_at: Not(IsNull()),
          stopped_at: IsNull(),
        },
      });
      if (existing) {
        return existing;
      }
      const entry = this.timeEntryRepo.create({
        task,
        user: currentUser,
        seconds: 0,
        notes: payload.notes || null,
        started_at: now,
        stopped_at: null,
      });
      const saved = await this.timeEntryRepo.save(entry);
      await this.logActivity(task, currentUser, "time_started", {});
      return saved;
    }

    if (action === "stop") {
      const existing = await this.timeEntryRepo.findOne({
        where: {
          task: { id: task.id },
          user: { id: currentUser.id },
          started_at: Not(IsNull()),
          stopped_at: IsNull(),
        },
      });
      if (!existing || !existing.started_at) {
        return null;
      }
      const diffMs = now.getTime() - existing.started_at.getTime();
      const seconds = Math.max(0, Math.floor(diffMs / 1000));
      existing.seconds = seconds;
      existing.stopped_at = now;
      const saved = await this.timeEntryRepo.save(existing);
      await this.logActivity(task, currentUser, "time_stopped", {
        seconds,
      });
      return saved;
    }

    if (action === "manual") {
      const seconds = Math.max(0, Math.floor(Number(payload.seconds) || 0));
      if (!seconds) {
        return null;
      }
      const entry = this.timeEntryRepo.create({
        task,
        user: currentUser,
        seconds,
        notes: payload.notes || null,
        started_at: null,
        stopped_at: null,
      });
      const saved = await this.timeEntryRepo.save(entry);
      await this.logActivity(task, currentUser, "time_manual", {
        seconds,
      });
      return saved;
    }

    return null;
  }

  private async updateSubtaskProgress(
    subtaskId: number,
    payload: { progress: number; notes?: string },
    currentUser: User,
  ): Promise<Task> {
    const subtask = await this.taskSubtaskRepo.findOne({
      where: { id: subtaskId },
    });
    if (!subtask) throw new NotFoundException("Subtask not found");

    const task = await this.findOne(subtask.task_id, currentUser);
    this.validateSubtaskMovProgressAccess(
      subtask,
      task,
      payload.notes,
      currentUser,
    );

    let mergedNotes = subtask.last_progress_notes;
    if (payload.notes !== undefined) {
      const indicesMatch = payload.notes.match(/\[indices:([^\]]*)\]/);
      if (indicesMatch) {
        const indices = indicesMatch[1]
          .split(",")
          .filter(Boolean)
          .map(Number);
        const parseOwnership = (value: string | null | undefined) => {
          const match = value?.match(/\[ownership:([^\]]+)\]/);
          if (!match) return {};
          return Object.fromEntries(
            match[1]
              .split(",")
              .map((pair) => pair.split("="))
              .filter(
                ([index, userId]) =>
                  Number.isInteger(Number(index)) &&
                  Number.isInteger(Number(userId)),
              )
              .map(([index, userId]) => [Number(index), Number(userId)]),
          ) as Record<number, number>;
        };
        const existingOwnership = parseOwnership(subtask.last_progress_notes);
        const incomingOwnership = parseOwnership(payload.notes);
        indices.forEach((index) => {
          if (incomingOwnership[index] === undefined) {
            incomingOwnership[index] =
              existingOwnership[index] || Number(currentUser.id);
          }
        });
        const ownershipText = Object.entries(incomingOwnership)
          .filter(([index]) => indices.includes(Number(index)))
          .sort(([left], [right]) => Number(left) - Number(right))
          .map(([index, userId]) => `${index}=${userId}`)
          .join(",");
        const noteText = payload.notes
          .replace(/\s*\[indices:[^\]]*\]/, "")
          .replace(/\s*\[ownership:[^\]]*\]/, "")
          .trim();
        const normalizedNotes =
          `${noteText}${noteText ? " " : ""}[indices:${indices.join(",")}]` +
          (ownershipText ? `[ownership:${ownershipText}]` : "");
        mergedNotes = this.mergeMovProgressNotes(
          subtask.last_progress_notes,
          normalizedNotes,
          currentUser,
        );
      } else {
        mergedNotes = payload.notes;
      }
    }

    let progress = Math.min(100, Math.max(0, Number(payload.progress) || 0));
    if (
      mergedNotes &&
      Array.isArray(subtask.mov_items) &&
      subtask.mov_items.length > 0
    ) {
      const indicesMatch = mergedNotes.match(/\[indices:([^\]]*)\]/);
      const checkedCount = indicesMatch && indicesMatch[1]
        ? indicesMatch[1].split(",").filter(Boolean).length
        : 0;
      progress = Math.round((checkedCount / subtask.mov_items.length) * 100);
    }

    subtask.progress = progress;
    if (mergedNotes !== undefined) subtask.last_progress_notes = mergedNotes;
    subtask.updated_by_id = Number(currentUser.id);
    await this.taskSubtaskRepo.save(subtask);
    await this.recalculateSubtaskCounts(subtask.task_id);
    return (await this.findOneSubtask(subtaskId, currentUser)) as any;
  }

  async updateProgress(
    id: number | string,
    payload: { progress: number; notes?: string },
    currentUser: User,
  ): Promise<Task> {
    const subtaskId = this.resolveSubtaskId(id);
    if (subtaskId) {
      return this.updateSubtaskProgress(subtaskId, payload, currentUser);
    }

    const task = await this.findOne(id, currentUser, { filterMov: false });
    if ((task as any).is_subtask) {
      const stId = (task as any).raw_subtask_id;
      return this.updateSubtaskProgress(stId, payload, currentUser);
    }
    this.validateMovProgressAccess(task, payload.notes, currentUser);
    const mergedNotes = this.mergeMovProgressNotes(
      task.last_progress_notes,
      payload.notes,
      currentUser,
    );
    let value = Math.min(100, Math.max(0, Number(payload.progress) || 0));

    if (mergedNotes && Array.isArray(task.mov_items) && task.mov_items.length > 0) {
      const indicesMatch = mergedNotes.match(/\[indices:([^\]]*)\]/);
      const checkedCount = indicesMatch && indicesMatch[1]
        ? indicesMatch[1].split(',').filter(Boolean).length
        : 0;
      value = Math.round((checkedCount / task.mov_items.length) * 100);
    }

    // Donation pending follow-up: two mutually exclusive MOV items — one check = done.
    if (
      typeof task.project_id === "string" &&
      task.project_id.startsWith("donation-pending:") &&
      Array.isArray(task.mov_items) &&
      task.mov_items.length === 2 &&
      value >= 50 &&
      value < 100
    ) {
      value = 100;
    }

    const oldProgress = task.progress;
    const oldStatus = task.status;

    const completion = this.getMovCompletionSummary(task, mergedNotes);
    let nextStatus = oldStatus;
    if (completion.hasAssignedMovs && completion.allMovsCompleted) {
      if (task.workflow_type === TaskWorkflowType.STANDARD) {
        nextStatus = TaskStatus.COMPLETED;
      }
    }
    if (
      value > 0 &&
      (nextStatus === TaskStatus.OPEN || nextStatus === TaskStatus.DRAFT)
    ) {
      nextStatus = TaskStatus.IN_PROGRESS;
    }
    if (nextStatus !== oldStatus) {
      // MOV completion can change status implicitly, so authorize before saving progress.
      this.assertTaskStatusChangeAllowed(task, currentUser, nextStatus, {
        notes: mergedNotes,
        force_complete: completion.allMovsCompleted,
      });
    }

    task.progress = value;
    task.last_progress_notes = mergedNotes || payload.notes || null;
    task.status = nextStatus;
    if (
      nextStatus === TaskStatus.COMPLETED &&
      task.workflow_type === TaskWorkflowType.STANDARD
    ) {
      task.completed_date = task.completed_date ?? new Date();
    }

    await this.taskRepo.save(task);

    // Log status transition if it happened automatically
    if (task.status !== oldStatus) {
      await this.logActivity(task, currentUser, "status_transition", {
        from_status: oldStatus,
        to_status: task.status,
        notes:
          "Status automatically updated to In Progress due to MOV checklist activity.",
      });
    }

    // Only log activity if progress increased (i.e., an item was checked)
    if (value > oldProgress) {
      await this.logActivity(task, currentUser, "progress_updated", {
        progress: value,
        notes: payload.notes?.slice(0, 120),
      });

      // Feature-flagged: notify task creator when MOV progress advances
      if (isNotificationFeatureEnabled("NOTIFY_ON_MOV_COMPLETE")) {
        const creatorId = Number(task.created_by_id);
        if (Number.isFinite(creatorId) && creatorId > 0) {
          const actorName = this.userDisplayName(currentUser) || "Someone";
          await this.sendTaskAppNotification({
            task,
            userIds: [creatorId],
            actor: currentUser,
            event: "mov_complete",
            title: "MOV Updated",
            message: `${actorName} completed MOV progress on "${task.title}" (${value}%)`,
            extraMetadata: {
              progress: value,
              previous_progress: oldProgress,
            },
          });
        }
      }
    }

    if (nextStatus !== oldStatus) {
      await this.sendStatusUpdateNotifications(
        task,
        oldStatus,
        nextStatus,
        currentUser,
      );
    }

    const refreshed = await this.findOne(id, currentUser);
    return refreshed;
  }

  private getMovCompletionSummary(
    task: Task,
    notes = task.last_progress_notes || "",
  ): {
    hasAssignedMovs: boolean;
    allMovsCompleted: boolean;
    incompleteAssigneeCount: number;
    isMultiAssignee: boolean;
  } {
    const movItems = Array.isArray(task.mov_items) ? task.mov_items : [];
    const assignments = Array.isArray(task.mov_assignments)
      ? task.mov_assignments.filter((item) => Number.isInteger(Number(item.mov_index)))
      : [];
    const uniqueTaskAssignees = new Set(
      (Array.isArray(task.assigned_user_ids) ? task.assigned_user_ids : [])
        .map((uid) => Number(uid))
        .filter((uid) => Number.isInteger(uid) && uid > 0),
    );
    const checkedMatch = String(notes || "").match(/\[indices:([^\]]*)\]/);
    const checkedIndices = new Set(
      checkedMatch && checkedMatch[1]
        ? checkedMatch[1].split(",").filter(Boolean).map(Number)
        : [],
    );

    if (assignments.length === 0) {
      const allCompleted = movItems.length === 0 || movItems.every((_item, index) => checkedIndices.has(index));
      return {
        hasAssignedMovs: false,
        allMovsCompleted: allCompleted,
        incompleteAssigneeCount: 0,
        isMultiAssignee: uniqueTaskAssignees.size > 1,
      };
    }

    const userCompletion = new Map<number, boolean>();
    assignments.forEach((item) => {
      const userId = Number(item.user_id);
      const movIndex = Number(item.mov_index);
      const complete = checkedIndices.has(movIndex);
      userCompletion.set(userId, (userCompletion.get(userId) ?? true) && complete);
    });

    const incompleteAssigneeCount = Array.from(userCompletion.values()).filter(
      (complete) => !complete,
    ).length;
    const isMultiAssignee = uniqueTaskAssignees.size > 1 || userCompletion.size > 1;
    return {
      hasAssignedMovs: true,
      allMovsCompleted: incompleteAssigneeCount === 0,
      incompleteAssigneeCount,
      isMultiAssignee,
    };
  }

  private validateMovProgressAccess(
    task: Task,
    notes: string | undefined,
    currentUser: User,
  ): void {
    const assignments = Array.isArray(task.mov_assignments)
      ? task.mov_assignments
      : [];
    if (assignments.length === 0) return;

    const isTaskCreator =
      Number(task.created_by_id) === Number(currentUser.id);
    const isAssignedToTask = Array.isArray(task.assigned_user_ids)
      && task.assigned_user_ids.some(
        (userId) => Number(userId) === Number(currentUser.id),
      );
    if (isTaskCreator && !isAssignedToTask) {
      throw new ForbiddenException(
        "The task creator must be assigned to the task to update MOVs.",
      );
    }
    if (!notes) return;

    const match = notes.match(/\[indices:([^\]]*)\]/);
    if (!match) return;

    const assignedIndices = new Set(
      assignments
        .filter((item) => Number(item.user_id) === Number(currentUser.id))
        .map((item) => Number(item.mov_index)),
    );
    const requestedIndices = match[1]
      .split(',')
      .filter(Boolean)
      .map(Number);

    if (requestedIndices.some((index) => !assignedIndices.has(index))) {
      throw new ForbiddenException(
        "You cannot access a MOV assigned to another user.",
      );
    }
  }

  private mergeMovProgressNotes(
    existingNotes: string | null | undefined,
    incomingNotes: string | undefined,
    currentUser: User,
  ): string | undefined {
    if (!incomingNotes) return incomingNotes;

    const incomingIndicesMatch = incomingNotes.match(/\[indices:([^\]]*)\]/);
    if (!incomingIndicesMatch) return incomingNotes;

    const parseIndices = (notes: string | null | undefined): number[] => {
      const match = notes?.match(/\[indices:([^\]]*)\]/);
      return match && match[1]
        ? match[1].split(',').filter(Boolean).map(Number)
        : [];
    };
    const parseOwnership = (notes: string | null | undefined): Record<number, number> => {
      const match = notes?.match(/\[ownership:([^\]]+)\]/);
      if (!match) return {};
      return Object.fromEntries(
        match[1].split(',').map((pair) => pair.split('=')).filter(([index, userId]) =>
          Number.isInteger(Number(index)) && Number.isInteger(Number(userId)),
        ).map(([index, userId]) => [Number(index), Number(userId)]),
      );
    };

    const existingOwnership = parseOwnership(existingNotes);
    const incomingOwnership = parseOwnership(incomingNotes);
    const currentUserId = Number(currentUser.id);
    const mergedOwnership: Record<number, number> = {};

    Object.entries(existingOwnership).forEach(([index, userId]) => {
      if (Number(userId) !== currentUserId) mergedOwnership[Number(index)] = Number(userId);
    });
    Object.entries(incomingOwnership).forEach(([index, userId]) => {
      mergedOwnership[Number(index)] = Number(userId);
    });

    const incomingIndices = new Set(parseIndices(incomingNotes));
    const currentOwnedIndices = new Set(
      Object.entries(existingOwnership)
        .filter(([, userId]) => Number(userId) === currentUserId)
        .map(([index]) => Number(index)),
    );
    currentOwnedIndices.forEach((index) => {
      if (!incomingIndices.has(index)) delete mergedOwnership[index];
    });

    const mergedIndices = Object.keys(mergedOwnership).map(Number).sort((a, b) => a - b);
    const ownership = Object.entries(mergedOwnership)
      .sort(([a], [b]) => Number(a) - Number(b))
      .map(([index, userId]) => `${index}=${userId}`)
      .join(',');
    const noteText = incomingNotes
      .replace(/\s*\[indices:[^\]]*\](?:\[ownership:[^\]]*\])?/, "")
      .trim();
    return `${noteText}${noteText ? " " : ""}[indices:${mergedIndices.join(",")}]${ownership ? `[ownership:${ownership}]` : ""}`;
  }

  async requestDueDateExtension(
    taskId: number,
    dto: RequestDueDateExtensionDto,
    currentUser: User,
  ): Promise<TaskDueDateExtension> {
    const task = await this.findOne(taskId, currentUser);

    const userId = Number(currentUser.id);
    const assignedIds = Array.isArray(task.assigned_user_ids)
      ? task.assigned_user_ids.map(Number)
      : [];
    const metaIds = Array.isArray(task.assigned_users_meta)
      ? task.assigned_users_meta
          .map((m: any) => (m && m.user_id != null ? Number(m.user_id) : null))
          .filter(Boolean)
      : [];
    const isAssignee = [...assignedIds, ...metaIds].includes(userId);
    const isAdminRole =
      currentUser.role === UserRole.SUPER_ADMIN ||
      currentUser.role === UserRole.ADMIN;
    const isCreator =
      task.created_by_id != null && Number(task.created_by_id) === userId;

    if (!isAssignee && !isAdminRole && !isCreator) {
      throw new ForbiddenException(
        "Only assigned users, creator, or administrator can request a deadline extension.",
      );
    }

    if (
      task.status === TaskStatus.COMPLETED ||
      task.status === TaskStatus.CLOSED ||
      task.status === TaskStatus.CANCELLED
    ) {
      throw new BadRequestException(
        "Cannot request a deadline extension for completed, closed, or cancelled tasks.",
      );
    }

    const existingPending = await this.extensionRepo.findOne({
      where: {
        task_id: task.id,
        status: TaskDueDateExtensionStatus.PENDING,
      },
    });

    if (existingPending) {
      throw new BadRequestException(
        "There is already a pending deadline extension request for this task.",
      );
    }

    const proposedDate = new Date(dto.proposed_due_date);
    if (isNaN(proposedDate.getTime())) {
      throw new BadRequestException("Invalid proposed due date.");
    }

    // Preserve original_due_date permanently
    if (!task.original_due_date && task.due_date) {
      task.original_due_date = task.due_date;
      await this.taskRepo.save(task);
    }

    const extension = this.extensionRepo.create({
      task_id: task.id,
      requested_by_id: userId,
      current_due_date: task.due_date || new Date(),
      proposed_due_date: proposedDate,
      reason: dto.reason.trim(),
      status: TaskDueDateExtensionStatus.PENDING,
    });

    const savedExtension = await this.extensionRepo.save(extension);

    await this.logActivity(task, currentUser, "due_date_extension_requested", {
      extension_id: savedExtension.id,
      current_due_date: extension.current_due_date,
      proposed_due_date: extension.proposed_due_date,
      reason: extension.reason,
    });

    const notifyUserIds = this.normalizeUserIds([
      task.created_by_id,
    ]).filter((id) => id !== userId);

    if (notifyUserIds.length > 0) {
      await this.sendTaskAppNotification({
        task,
        userIds: notifyUserIds,
        title: "Deadline Extension Requested",
        message: `${currentUser.first_name || "Assignee"} requested a deadline extension for task "${task.title}".`,
        event: "due_date_extension_requested",
        actor: currentUser,
        extraMetadata: {
          extension_id: savedExtension.id,
          proposed_due_date: savedExtension.proposed_due_date,
          reason: savedExtension.reason,
        },
      });

      const recipientUsers = await this.userRepo.find({
        where: { id: In(notifyUserIds) },
        select: ["id", "email", "first_name", "last_name"],
      });

      for (const rec of recipientUsers) {
        if (rec.email) {
          await this.taskExtensionNotificationService.sendTaskExtensionRequestEmail(
            rec,
            task,
            savedExtension,
            currentUser,
          );
        }
      }
    }

    return savedExtension;
  }

  async reviewDueDateExtension(
    taskId: number,
    dto: ReviewDueDateExtensionDto,
    currentUser: User,
  ): Promise<TaskDueDateExtension> {
    const task = await this.findOne(taskId, currentUser);

    const userId = Number(currentUser.id);
    const isAdminRole =
      currentUser.role === UserRole.SUPER_ADMIN ||
      currentUser.role === UserRole.ADMIN;
    const isCreator =
      task.created_by_id != null && Number(task.created_by_id) === userId;

    if (!isAdminRole && !isCreator) {
      throw new ForbiddenException(
        "Only the task creator (assigner) or administrator can review deadline extension requests.",
      );
    }

    let extension: TaskDueDateExtension | null = null;
    if (dto.extension_id) {
      extension = await this.extensionRepo.findOne({
        where: { id: dto.extension_id, task_id: task.id },
      });
    } else {
      extension = await this.extensionRepo.findOne({
        where: {
          task_id: task.id,
          status: TaskDueDateExtensionStatus.PENDING,
        },
        order: { created_at: "DESC" },
      });
    }

    if (!extension) {
      throw new NotFoundException(
        "Pending deadline extension request not found for this task.",
      );
    }

    if (extension.status !== TaskDueDateExtensionStatus.PENDING) {
      throw new BadRequestException(
        `This extension request has already been ${extension.status}.`,
      );
    }

    const decision = dto.decision;
    extension.status =
      decision === "approved"
        ? TaskDueDateExtensionStatus.APPROVED
        : TaskDueDateExtensionStatus.REJECTED;
    extension.reviewed_by_id = userId;
    extension.review_note = dto.note ? dto.note.trim() : null;
    extension.reviewed_at = new Date();

    const savedExtension = await this.extensionRepo.save(extension);

    if (decision === "approved") {
      if (!task.original_due_date && task.due_date) {
        task.original_due_date = task.due_date;
      }
      task.due_date = new Date(savedExtension.proposed_due_date);
      task.overdue_email_sent = false;
      task.last_escalated_at = null;
      task.last_escalation_level = 0;

      await this.taskRepo.save(task);

      await this.logActivity(task, currentUser, "due_date_extension_approved", {
        extension_id: savedExtension.id,
        new_due_date: task.due_date,
        original_due_date: task.original_due_date,
        note: extension.review_note,
      });
    } else {
      await this.logActivity(task, currentUser, "due_date_extension_rejected", {
        extension_id: savedExtension.id,
        current_due_date: task.due_date,
        note: extension.review_note,
      });
    }

    const notifyUserIds = this.normalizeUserIds([
      savedExtension.requested_by_id,
      ...(Array.isArray(task.assigned_user_ids) ? task.assigned_user_ids : []),
    ]).filter((id) => id !== userId);

    if (notifyUserIds.length > 0) {
      const decisionTitle =
        decision === "approved" ? "Extension Approved" : "Extension Rejected";
      await this.sendTaskAppNotification({
        task,
        userIds: notifyUserIds,
        title: `Deadline ${decisionTitle}`,
        message: `Deadline extension request for "${task.title}" was ${decision} by ${currentUser.first_name || "Manager"}.`,
        event: `due_date_extension_${decision}`,
        actor: currentUser,
        extraMetadata: {
          extension_id: savedExtension.id,
          decision,
          effective_due_date: task.due_date,
          review_note: savedExtension.review_note,
        },
      });

      const recipientUsers = await this.userRepo.find({
        where: { id: In(notifyUserIds) },
        select: ["id", "email", "first_name", "last_name"],
      });

      for (const rec of recipientUsers) {
        if (rec.email) {
          await this.taskExtensionNotificationService.sendTaskExtensionDecisionEmail(
            rec,
            task,
            savedExtension,
            decision,
            currentUser,
          );
        }
      }
    }

    return savedExtension;
  }

  async getTaskExtensions(
    taskId: number,
    currentUser: User,
  ): Promise<TaskDueDateExtension[]> {
    await this.findOne(taskId, currentUser);
    return this.extensionRepo.find({
      where: { task_id: taskId },
      relations: ["requested_by", "reviewed_by"],
      order: { created_at: "DESC" },
    });
  }

  async overdueEscalation(): Promise<number> {
    if (!isNotificationFeatureEnabled("NOTIFY_TASK_OVERDUE_EMAIL")) {
      return 0;
    }

    try {
      const tasks = await this.taskRepo
        .createQueryBuilder("task")
        .where("task.due_date IS NOT NULL")
        .andWhere(`task.due_date < ${sqlPktToday()}`)
        .andWhere(`task.status NOT IN (:...statuses)`, {
          statuses: [
            TaskStatus.COMPLETED,
            TaskStatus.CLOSED,
            TaskStatus.CANCELLED,
          ],
        })
        .getMany();

      const todayPktStr = dueDateToPktDateString(new Date());
      let escalatedCount = 0;

      for (const t of tasks) {
        if (!t.due_date) continue;

        const duePktStr = dueDateToPktDateString(t.due_date);
        const diffMs =
          new Date(todayPktStr).getTime() - new Date(duePktStr).getTime();
        const overdueDays = Math.max(
          1,
          Math.floor(diffMs / (1000 * 60 * 60 * 24)),
        );

        // Day 1 & 2: Level 1 (Reporting Manager)
        // Day 3+: Level 2 (Department Head)
        // [TEMPORARILY DISABLED] Level 2 Escalation is temporarily disabled.
        // Only Level 1 Overdue Escalation is active, sent exclusively to the task assignee.
        // Preserved Level 2 logic for future reactivation:
        // const targetLevel = overdueDays >= 3 ? 2 : 1;
        const targetLevel = 1;

        const lastEscalatedDateStr = t.last_escalated_at
          ? dueDateToPktDateString(t.last_escalated_at)
          : null;
        const alreadyEscalatedToday =
          lastEscalatedDateStr === todayPktStr &&
          (t.last_escalation_level ?? 0) >= targetLevel;

        if (alreadyEscalatedToday) {
          continue;
        }

        // [TEMPORARILY DISABLED] Reporting manager resolution preserved for future reactivation:
        // const reporterIds = this.getReporterIds(t);
        const assigneeIds = this.normalizeUserIds(
          Array.isArray(t.assigned_user_ids) && t.assigned_user_ids.length > 0
            ? t.assigned_user_ids
            : Array.isArray(t.assigned_users_meta)
              ? t.assigned_users_meta.map((m) => m?.user_id)
              : [],
        );

        // [TEMPORARILY DISABLED] Level 2 (Department Head) escalation recipient resolution.
        // Preserved for future reactivation:
        /*
        let deptHeadIds: number[] = [];
        if (targetLevel >= 2 && t.department) {
          const deptHeads = await this.userRepo.find({
            where: [
              { department: t.department, role: UserRole.DEPT_HEAD },
              { department: t.department, role: UserRole.MANAGER },
            ],
            select: ["id", "email", "first_name", "last_name", "role"],
          });
          deptHeadIds = deptHeads.map((u) => u.id);

          if (deptHeadIds.length === 0) {
            const admins = await this.userRepo.find({
              where: [{ role: UserRole.SUPER_ADMIN }, { role: UserRole.ADMIN }],
              select: ["id"],
            });
            deptHeadIds = admins.map((u) => u.id);
          }
        }
        */

        // [TEMPORARILY DISABLED] Multi-recipient resolution (reporting managers, department heads, creator).
        // Preserved for future reactivation:
        /*
        const recipientIds =
          targetLevel >= 2
            ? this.normalizeUserIds([
                ...deptHeadIds,
                ...reporterIds,
                ...assigneeIds,
                t.created_by_id,
              ])
            : this.normalizeUserIds([
                ...reporterIds,
                ...assigneeIds,
                t.created_by_id,
              ]);
        */

        // Level 1 — Active: For overdue tasks, send notification ONLY to the task assignee
        const recipientIds = assigneeIds;

        if (recipientIds.length === 0) {
          this.logger.warn(
            `Overdue task #${t.id} has no recipients to notify for level ${targetLevel}`,
          );
          continue;
        }

        const users = await this.userRepo.find({
          where: { id: In(recipientIds) },
          select: ["id", "email", "first_name", "last_name"],
        });

        const emails = [
          ...new Set(
            users
              .map((u) => String(u.email || "").trim().toLowerCase())
              .filter(Boolean),
          ),
        ];

        const nameById = new Map(
          users.map((u) => [
            u.id,
            `${u.first_name || ""} ${u.last_name || ""}`.trim() ||
              String(u.email || "").trim() ||
              `User #${u.id}`,
          ]),
        );
        const assignedNames = assigneeIds
          .map((id) => nameById.get(id))
          .filter(Boolean);

        const taskForEmail = {
          ...t,
          overdue_days: overdueDays,
          assigned_to_display:
            assignedNames.length > 0 ? assignedNames.join(", ") : "Unassigned",
        };

        let anySuccess = false;
        for (const email of emails) {
          const success = await this.emailService.sendTaskOverdueNotification(
            email,
            taskForEmail,
            targetLevel,
          );
          if (success) anySuccess = true;
        }

        if (anySuccess) {
          t.overdue_email_sent = true;
          t.last_escalated_at = new Date();
          t.last_escalation_level = targetLevel;
          await this.taskRepo.save(t);

          // [TEMPORARILY DISABLED] Level 2 Escalation label preserved for future reactivation:
          // const targetLevelName =
          //   targetLevel >= 2
          //     ? "Level 2 (Department Head)"
          //     : "Level 1 (Reporting Manager)";
          const targetLevelName = "Level 1";

          await this.logActivity(t, null as any, "overdue_escalated", {
            escalation_level: targetLevel,
            overdue_days: overdueDays,
            level_name: targetLevelName,
            notified_emails: emails,
            notes: `Task overdue by ${overdueDays} day(s). Level 1 overdue escalation sent to assignee. Daily notification sent; duplicate same-day notifications suppressed.`,
          });

          await this.sendTaskAppNotification({
            task: t,
            userIds: recipientIds,
            title: `Task Overdue Escalation (${targetLevelName})`,
            message: `Task "${t.title}" is ${overdueDays} day(s) overdue and has reached ${targetLevelName} escalation.`,
            event: "overdue_escalated",
            extraMetadata: {
              escalation_level: targetLevel,
              overdue_days: overdueDays,
            },
          });

          escalatedCount++;
        }
      }

      return escalatedCount;
    } catch (e) {
      throw e;
    }
  }

  async remove(id: number, currentUser: User): Promise<{ deleted: boolean }> {
    try {
      const task = await this.findOne(id, currentUser);
      const perms = await this.getTaskPermissionsForUser(currentUser);
      this.assertTaskMutationAllowed(task, currentUser, "delete", perms);

      // Decision #6: Prevent deletion of a parent task that contains subtasks.
      // Restrictive deletion policy: require subtasks to be deleted or reassigned first.
      const subtaskCount = await this.taskSubtaskRepo.count({
        where: { task_id: task.id },
      });
      if (subtaskCount > 0) {
        throw new BadRequestException(
          `Cannot delete task because it contains ${subtaskCount} subtask(s). Please delete or reassign subtasks first.`,
        );
      }

      await this.deleteDueRemindersForTask(task.id);
      await this.taskRepo.delete(task.id);
      return { deleted: true };
    } catch (e) {
      throw e;
    }
  }

  private isUserAssignedToTask(task: Task, userId: number): boolean {
    const ids = Array.isArray(task.assigned_user_ids)
      ? task.assigned_user_ids.map((v) => Number(v))
      : [];
    return ids.includes(Number(userId));
  }

  private canManageDueReminders(task: Task, user: User): boolean {
    if (
      user.role === UserRole.SUPER_ADMIN ||
      user.role === UserRole.ADMIN
    ) {
      return true;
    }
    return this.isUserAssignedToTask(task, Number(user.id));
  }

  async deleteDueRemindersForTask(taskId: number): Promise<void> {
    await this.dueReminderRepo.delete({ task_id: taskId });
  }

  async deleteDueRemindersForTaskUser(
    taskId: number,
    userId: number,
  ): Promise<void> {
    await this.dueReminderRepo.delete({ task_id: taskId, user_id: userId });
  }

  async listDueReminders(
    taskId: number,
    currentUser: User,
  ): Promise<TaskDueReminder[]> {
    const task = await this.findOne(taskId, currentUser);
    if (!this.canManageDueReminders(task, currentUser)) {
      throw new ForbiddenException(
        "Only assignees can manage due date reminders for this task",
      );
    }

    const qb = this.dueReminderRepo
      .createQueryBuilder("r")
      .where("r.task_id = :taskId", { taskId })
      .orderBy("r.remind_on_date", "ASC")
      .addOrderBy("r.remind_at_hour", "ASC");

    if (
      currentUser.role !== UserRole.SUPER_ADMIN &&
      currentUser.role !== UserRole.ADMIN
    ) {
      qb.andWhere("r.user_id = :userId", { userId: Number(currentUser.id) });
    }

    return qb.getMany();
  }

  async createDueReminder(
    taskId: number,
    dto: CreateTaskDueReminderDto,
    currentUser: User,
  ): Promise<TaskDueReminder> {
    const task = await this.findOne(taskId, currentUser);
    if (!this.canManageDueReminders(task, currentUser)) {
      throw new ForbiddenException(
        "Only assignees can add due date reminders for this task",
      );
    }
    if (!task.due_date) {
      throw new BadRequestException(
        "Set a due date on this task before adding reminders",
      );
    }

    let remindOnDate: string;
    let offsetDays: number;
    if (dto.remind_on_date !== undefined) {
      const computedOffset = computeReminderOffsetDays(
        task.due_date,
        dto.remind_on_date,
      );
      if (computedOffset === null) {
        throw new BadRequestException(
          "remind_on_date must be a valid YYYY-MM-DD date",
        );
      }
      remindOnDate = dto.remind_on_date;
      // The selected date controls scheduling; the offset is retained for email wording.
      offsetDays = computedOffset;
    } else if (
      Number.isInteger(dto.offset_days) &&
      dto.offset_days >= 0 &&
      dto.offset_days <= 365
    ) {
      offsetDays = dto.offset_days;
      remindOnDate = computeRemindOnDate(task.due_date, offsetDays);
    } else {
      throw new BadRequestException(
        "Provide a valid remind_on_date or offset_days",
      );
    }

    if (
      !Number.isInteger(dto.remind_at_hour) ||
      dto.remind_at_hour < 0 ||
      dto.remind_at_hour > 23
    ) {
      throw new BadRequestException(
        "remind_at_hour must be an integer from 0 to 23",
      );
    }
    if (isReminderSlotInPast(remindOnDate, dto.remind_at_hour)) {
      throw new BadRequestException(
        "Reminder date and time must be in the future (Pakistan time)",
      );
    }

    const reminder = this.dueReminderRepo.create({
      task_id: task.id,
      user_id: Number(currentUser.id),
      offset_days: offsetDays,
      remind_on_date: remindOnDate,
      remind_at_hour: dto.remind_at_hour,
      created_by: currentUser,
      updated_by: currentUser,
    });

    try {
      return await this.dueReminderRepo.save(reminder);
    } catch (e: any) {
      if (e?.code === "23505") {
        throw new ConflictException(
          "You already have a reminder at that date and hour for this task",
        );
      }
      throw e;
    }
  }

  async deleteDueReminder(
    taskId: number,
    reminderId: number,
    currentUser: User,
  ): Promise<{ deleted: boolean }> {
    const task = await this.findOne(taskId, currentUser);
    if (!this.canManageDueReminders(task, currentUser)) {
      throw new ForbiddenException(
        "Only assignees can remove due date reminders for this task",
      );
    }

    const reminder = await this.dueReminderRepo.findOne({
      where: { id: reminderId, task_id: taskId },
    });
    if (!reminder) {
      throw new NotFoundException("Reminder not found");
    }

    if (
      currentUser.role !== UserRole.SUPER_ADMIN &&
      currentUser.role !== UserRole.ADMIN &&
      Number(reminder.user_id) !== Number(currentUser.id)
    ) {
      throw new ForbiddenException("You can only delete your own reminders");
    }

    await this.dueReminderRepo.delete(reminder.id);
    return { deleted: true };
  }

  /**
   * One day before due date (PKT): notify assignees that the task will be overdue tomorrow.
   * Intended to run once daily via cron.
   */
  async processOverdueTomorrowReminders(): Promise<number> {
    const todayPkt = formatDateOnlyPkt(new Date());
    const [y, m, d] = todayPkt.split("-").map(Number);
    const tomorrow = new Date(Date.UTC(y, m - 1, d));
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const tomorrowPkt = tomorrow.toISOString().slice(0, 10);

    const tasks = await this.taskRepo
      .createQueryBuilder("task")
      .where("task.due_date IS NOT NULL")
      .andWhere("task.due_date::date = :tomorrowPkt::date", { tomorrowPkt })
      .andWhere("task.status NOT IN (:...statuses)", {
        statuses: [
          TaskStatus.COMPLETED,
          TaskStatus.CLOSED,
          TaskStatus.CANCELLED,
        ],
      })
      .getMany();

    let sent = 0;
    for (const task of tasks) {
      const assigneeIds = this.normalizeUserIds(
        Array.isArray(task.assigned_user_ids) && task.assigned_user_ids.length > 0
          ? task.assigned_user_ids
          : Array.isArray(task.assigned_users_meta)
            ? task.assigned_users_meta.map((meta) => meta?.user_id)
            : [],
      );
      if (!assigneeIds.length) continue;

      await this.sendTaskAppNotification({
        task,
        userIds: assigneeIds,
        event: "due_tomorrow",
        title: "Task Due Tomorrow",
        message: `Your task "${task.title}" will be overdue tomorrow.`,
        extraMetadata: {
          due_date: tomorrowPkt,
          reminder: "overdue_tomorrow",
        },
      });
      sent += 1;
    }
    return sent;
  }

  async processDueReminders(): Promise<number> {
    if (!isNotificationFeatureEnabled("NOTIFY_TASK_DUE_REMINDER_EMAIL")) {
      return 0;
    }

    const today = formatDateOnlyPkt(new Date());
    const hour = getPktHour(new Date());

    const reminders = await this.dueReminderRepo
      .createQueryBuilder("r")
      .leftJoinAndSelect("r.task", "task")
      .leftJoinAndSelect("r.user", "user")
      .where("r.remind_on_date = :today", { today })
      .andWhere("r.remind_at_hour = :hour", { hour })
      .getMany();

    const terminalStatuses = [
      TaskStatus.COMPLETED,
      TaskStatus.CLOSED,
      TaskStatus.CANCELLED,
    ];

    for (const reminder of reminders) {
      try {
        const task = reminder.task;
        const user = reminder.user;
        const canEmail =
          task &&
          user?.email &&
          task.due_date &&
          !terminalStatuses.includes(task.status) &&
          this.isUserAssignedToTask(task, user.id);

        if (canEmail) {
          await this.emailService.sendTaskDueReminderEmail(
            user,
            task,
            reminder.offset_days,
            dueDateToPktDateString(task.due_date),
          );
        }
      } catch (e: any) {
        this.logger.warn(
          `Due reminder ${reminder.id} email failed: ${e?.message}`,
        );
      } finally {
        await this.dueReminderRepo.delete(reminder.id);
      }
    }

    return reminders.length;
  }

  async processRecurrence(): Promise<number> {
    try {
      const today = formatDateOnlyPkt(new Date());

      const recurringTasks = await this.taskRepo
        .createQueryBuilder("task")
        .where("task.task_type = :type", { type: TaskType.RECURRING })
        .andWhere("task.recurrence_next_date IS NOT NULL")
        .andWhere("task.recurrence_next_date <= :today", { today })
        .getMany();

      let createdCount = 0;
      for (const master of recurringTasks) {
        // Check end conditions
        let shouldStop = false;
        if (
          master.recurrence_end_type === RecurrenceEndType.AFTER_OCCURRENCES
        ) {
          if (
            master.recurrence_created_count >= master.recurrence_end_occurrences
          ) {
            shouldStop = true;
          }
        } else if (master.recurrence_end_type === RecurrenceEndType.ON_DATE) {
          if (
            master.recurrence_end_date &&
            master.recurrence_next_date > master.recurrence_end_date
          ) {
            shouldStop = true;
          }
        }

        if (shouldStop) {
          // Optionally mark as no longer recurring or just clear the next date
          master.recurrence_next_date = null;
          await this.taskRepo.save(master);
          continue;
        }

        // Calculate next due date: Next Start + (Original Due - Original Start)
        let childDueDate = null;
        if (
          master.start_date &&
          master.due_date &&
          master.recurrence_next_date
        ) {
          const duration =
            master.due_date.getTime() - master.start_date.getTime();
          childDueDate = new Date(
            master.recurrence_next_date.getTime() + duration,
          );
        }

        // Create the child task
        const child = this.taskRepo.create({
          title: master.title,
          description: master.description,
          department: master.department,
          priority: master.priority,
          workflow_type: master.workflow_type,
          task_type: TaskType.ONE_TIME, // Child is a one-time task
          start_date: master.recurrence_next_date,
          due_date: childDueDate || master.due_date,
          project_id: master.project_id,
          project_name: master.project_name,
          assigned_user_ids: master.assigned_user_ids,
          assigned_users_meta: master.assigned_users_meta,
          // Propagate multiple reporting manager IDs from master task or re-derive from DMS assignees
          reported_to:
            master.reported_to ??
            master.reported_to_ids ??
            (await this.getReportingManagerIds(master.assigned_user_ids)),
          reported_to_id:
            master.reported_to_id ??
            (await this.getPrimaryAssigneeManagerId(master.assigned_user_ids)),
          reported_to_ids:
            master.reported_to_ids ??
            master.reported_to ??
            (await this.getReportingManagerIds(master.assigned_user_ids)),
          created_by_id: master.created_by_id,
          approval_required_user_ids: master.approval_required_user_ids,
          // Reuse the MOV definitions and assignments, but start the new
          // recurrence with a fresh unchecked progress state.
          mov_items: Array.isArray(master.mov_items)
            ? [...master.mov_items]
            : master.mov_items,
          mov_assignments: Array.isArray(master.mov_assignments)
            ? master.mov_assignments.map((item) => ({ ...item }))
            : master.mov_assignments,
          progress: 0,
          last_progress_notes: null,
        });

        await this.taskRepo.save(child);

        // Update master task
        master.recurrence_created_count += 1;
        master.recurrence_next_date = this.getNextOccurrence(
          master.recurrence_next_date,
          master.recurrence_rule,
        );

        // Re-check end condition for the NEW next date
        if (master.recurrence_end_type === RecurrenceEndType.ON_DATE) {
          if (
            master.recurrence_end_date &&
            master.recurrence_next_date > master.recurrence_end_date
          ) {
            master.recurrence_next_date = null;
          }
        } else if (
          master.recurrence_end_type === RecurrenceEndType.AFTER_OCCURRENCES
        ) {
          if (
            master.recurrence_created_count >= master.recurrence_end_occurrences
          ) {
            master.recurrence_next_date = null;
          }
        }

        // Reset master task MOV items and status workflow for the new recurrence cycle.
        // Clears checked tokens from last_progress_notes ([indices:...] and [ownership:...])
        // while preserving master checklist definitions (mov_items) and per-item user assignments (mov_assignments).
        master.progress = 0;
        master.last_progress_notes = null;
        master.status = TaskStatus.OPEN;
        master.completed_date = null;
        master.overdue_email_sent = false;
        // Re-initialize approval workflow states if required so new occurrence can request approval afresh
        if (master.workflow_type === TaskWorkflowType.APPROVAL_REQUIRED) {
          master.approved_by_id = null;
          master.rejected_by_id = null;
          await this.upsertTaskApprovalState(master);
          await this.setTaskApprovalMeta(master.id, null);
        }

        await this.taskRepo.save(master);
        createdCount++;

        // Send notification to assignees
        if (Array.isArray(master.assigned_user_ids)) {
          let creatorUser: User | null = master.created_by || null;
          if (!creatorUser && master.created_by_id) {
            try {
              creatorUser = await this.userRepo.findOne({
                where: { id: master.created_by_id },
              });
            } catch {}
          }
          const users = await this.userRepo
            .createQueryBuilder("user")
            .where("user.id IN (:...ids)", { ids: master.assigned_user_ids })
            .getMany();
          for (const u of users) {
            await this.createNotification(
              child,
              u,
              TaskNotificationType.ASSIGNED,
            );
            // Also send email
            await this.emailService.sendTaskAssignmentEmail(
              u,
              child,
              master,
              creatorUser,
            );
          }
        }
      }

      return createdCount;
    } catch (e) {
      const errorMessage = e instanceof Error ? e.message : String(e);
      this.logger.error(`Recurrence processing failed: ${errorMessage}`);
      throw e;
    }
  }

  /**
   * Finalizes recurring tasks at the 12:00 PM (noon) Asia/Karachi cutoff before the next cycle begins.
   *
   * Evaluates hourly via cron. When the next recurrence occurrence begins tomorrow and the current PKT time
   * is 12:00 PM or later (or if a cutoff reset was missed while the service was offline), this method:
   * 1. Records an audit log in task history if the previous cycle was left unfinished.
   * 2. Resets Means of Verification (MOV) checklist items to unchecked state (progress = 0%) while preserving definitions and assignments.
   * 3. Resets task workflow status to OPEN and clears completion dates, overdue flags, and approvals.
   * 4. Updates cycle start_date and due_date for the new cycle, advances recurrence_next_date, and evaluates end limits.
   * 5. Records a dedicated 'recurrence_reset' activity audit entry to preserve complete historical lineage.
   *
   * @returns Total number of recurring tasks successfully reset for the new cycle.
   */
  async finalizeRecurringCutoffs(): Promise<number> {
    const now = new Date();
    const today = formatDateOnlyPkt(now);
    const cutoffHour = getPktHour(now);

    // Reset window opens at 12:00 PM (noon) Asia/Karachi (PKT) before the next recurrence cycle starts
    if (!Number.isFinite(cutoffHour) || cutoffHour < 12) return 0;

    const tomorrow = new Date(`${today}T12:00:00Z`);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const tomorrowDate = tomorrow.toISOString().slice(0, 10);

    const recurringTasks = await this.taskRepo.find({
      where: { task_type: TaskType.RECURRING },
    });

    let processedCount = 0;
    for (const task of recurringTasks) {
      if (!task.recurrence_rule || !task.recurrence_next_date) continue;
      if (task.status === TaskStatus.CANCELLED) continue;

      const nextDateStr = dueDateToPktDateString(task.recurrence_next_date);

      // Check whether this task is due for reset before the next recurrence:
      // Case 1: Next recurrence begins tomorrow, and current time is >= 12:00 PM (noon) today.
      // Case 2: Missed reset catch-up where nextDateStr <= today and hasn't been reset yet.
      const isDueTomorrowNoon = nextDateStr === tomorrowDate && cutoffHour >= 12;
      const isPastOrTodayDue = nextDateStr <= today;

      if (!isDueTomorrowNoon && !isPastOrTodayDue) {
        continue;
      }

      // Guard: If the task was created today after 12:00 PM noon, do not reset it on the same day
      if (task.created_at) {
        const createdDateStr = formatDateOnlyPkt(task.created_at);
        const createdHour = getPktHour(task.created_at);
        if (
          createdDateStr === today &&
          createdHour >= 12 &&
          nextDateStr === tomorrowDate
        ) {
          continue;
        }
      }

      // Check termination end conditions before executing reset:
      // Condition A: Limited by fixed occurrence count (AFTER_OCCURRENCES)
      if (
        task.recurrence_end_type === RecurrenceEndType.AFTER_OCCURRENCES &&
        task.recurrence_end_occurrences &&
        task.recurrence_created_count >= task.recurrence_end_occurrences
      ) {
        task.recurrence_next_date = null;
        await this.taskRepo.save(task);
        continue;
      }

      // Condition B: Limited by fixed end date (ON_DATE)
      if (
        task.recurrence_end_type === RecurrenceEndType.ON_DATE &&
        task.recurrence_end_date &&
        nextDateStr > dueDateToPktDateString(task.recurrence_end_date)
      ) {
        task.recurrence_next_date = null;
        await this.taskRepo.save(task);
        continue;
      }

      // Idempotency check: Ensure the reset executes exactly once per recurrence cycle date.
      // Queries the activity log for an existing 'recurrence_reset' matching this cycleDate.
      const alreadyReset = await this.activityRepo
        .createQueryBuilder("activity")
        .where("activity.task_id = :taskId", { taskId: task.id })
        .andWhere("activity.action = :action", { action: "recurrence_reset" })
        .andWhere(
          "activity.details ::jsonb ->> 'recurrence_cycle_date' = :cycleDate",
          {
            cycleDate: nextDateStr,
          },
        )
        .getOne();

      if (alreadyReset) {
        continue;
      }

      // Capture previous cycle state
      const oldStatus = task.status;
      const oldProgress = task.progress || 0;
      const oldStartDate = task.start_date ? new Date(task.start_date) : null;
      const oldDueDate = task.due_date ? new Date(task.due_date) : null;

      // 1. If previous cycle was not completed/closed, record cutoff finalization in history
      if (
        ![
          TaskStatus.COMPLETED,
          TaskStatus.CLOSED,
          TaskStatus.CANCELLED,
        ].includes(oldStatus)
      ) {
        await this.logActivity(task, null, "recurrence_cutoff_finalized", {
          from_status: oldStatus,
          progress: oldProgress,
          cutoff: "12:00 Asia/Karachi",
          ended_cycle_date: oldStartDate
            ? dueDateToPktDateString(oldStartDate)
            : today,
        });
      }

      // 2. Reset MOV items to initial unchecked state
      // Reset progress notes (removes checked indices [indices:...] and ownership tags)
      task.last_progress_notes = null;
      // Recalculate progress to 0%
      task.progress = 0;
      // Definitions, descriptions, and assignments of mov_items remain preserved

      // 3. Reset Task Status Workflow to initial state (OPEN)
      task.status = TaskStatus.OPEN;
      task.completed_date = null;
      task.overdue_email_sent = false;

      // Reset approvals if this task has approval workflow
      if (task.workflow_type === TaskWorkflowType.APPROVAL_REQUIRED) {
        task.approved_by_id = null;
        task.rejected_by_id = null;
        await this.upsertTaskApprovalState(task);
        await this.setTaskApprovalMeta(task.id, null);
      }

      // 4. Update recurrence dates for the new cycle:
      // Preserves original cycle duration if start_date and due_date were both defined;
      // otherwise computes the new due date using the recurrence rule.
      const newStartDate = new Date(`${nextDateStr}T00:00:00Z`);
      let durationMs = 0;
      if (oldStartDate && oldDueDate) {
        durationMs = oldDueDate.getTime() - oldStartDate.getTime();
      }
      task.start_date = newStartDate;
      task.due_date =
        durationMs > 0
          ? new Date(newStartDate.getTime() + durationMs)
          : this.getNextOccurrence(newStartDate, task.recurrence_rule);

      // Advance recurrence_next_date to the subsequent occurrence after newStartDate
      const upcomingNextDate = this.getNextOccurrence(
        newStartDate,
        task.recurrence_rule,
      );
      task.recurrence_next_date = upcomingNextDate;
      task.recurrence_created_count = (task.recurrence_created_count || 0) + 1;

      // Re-evaluate termination end conditions for the newly scheduled occurrence date
      if (
        task.recurrence_end_type === RecurrenceEndType.AFTER_OCCURRENCES &&
        task.recurrence_end_occurrences &&
        task.recurrence_created_count >= task.recurrence_end_occurrences
      ) {
        task.recurrence_next_date = null;
      } else if (
        task.recurrence_end_type === RecurrenceEndType.ON_DATE &&
        task.recurrence_end_date &&
        upcomingNextDate > new Date(task.recurrence_end_date)
      ) {
        task.recurrence_next_date = null;
      }

      // Persist the updated task state for the new cycle
      const saved = await this.taskRepo.save(task);

      // 5. Log audit entry in Task Activity Progress History documenting the recurrence reset.
      // This maintains complete auditability across all recurring cycles in the timeline view.
      await this.logActivity(saved, null, "recurrence_reset", {
        notes:
          "Recurrence cycle reset: MOV checklist items reset to unchecked, status reset to Open for next recurrence.",
        progress: 0,
        from_status: oldStatus,
        to_status: TaskStatus.OPEN,
        recurrence_cycle_date: nextDateStr,
        previous_progress: oldProgress,
        cutoff: "12:00 Asia/Karachi",
      });

      processedCount++;
    }

    return processedCount;
  }

  private async createNotification(
    task: Task,
    user: User,
    type: TaskNotificationType,
  ) {
    if (!user) return;
    try {
      const n = this.notificationRepo.create({
        task,
        user,
        type,
      });
      await this.notificationRepo.save(n);
    } catch (e) {
      console.error("Failed to create notification", e);
    }
  }

  private async logActivity(
    task: Task,
    user: User | null,
    action: string,
    details: any,
  ) {
    try {
      const basePayload: any = {
        task,
        action,
        details,
        performed_by: user || null,
        created_by: user || null,
        updated_by: user || null,
      };

      if (
        action === "updated" &&
        details &&
        typeof details === "object" &&
        details.changes &&
        typeof details.changes === "object"
      ) {
        const changes = details.changes as any;
        const payload = {
          ...basePayload,
          title: changes.title ?? null,
          description: changes.description ?? null,
          priority: changes.priority ?? null,
          status: changes.status ?? null,
          workflow_type: changes.workflow_type ?? null,
          task_type: changes.task_type ?? null,
          start_date: changes.start_date ? new Date(changes.start_date) : null,
          due_date: changes.due_date ? new Date(changes.due_date) : null,
          project_name: changes.project_name ?? null,
          recurrence_rule: changes.recurrence_rule ?? null,
          recurrence_next_date: changes.recurrence_next_date
            ? new Date(changes.recurrence_next_date)
            : null,
          assigned_user_ids: Array.isArray(changes.assigned_users)
            ? changes.assigned_users
            : null,
          assigned_users_meta: Array.isArray(changes.assigned_users_meta)
            ? changes.assigned_users_meta
            : null,
          progress: changes.progress ?? null,
        };
        const activity = this.activityRepo.create(payload);
        await this.activityRepo.save(activity);
        return;
      }

      const activity = this.activityRepo.create(basePayload);
      await this.activityRepo.save(activity);
    } catch (e) {
      throw e;
    }
  }

  // ==========================================
  // SUBTASK MANAGEMENT METHODS & PERMISSIONS
  // ==========================================

  private isSubtaskUserAdmin(user: User): boolean {
    const role = String(user?.role || "").toLowerCase();
    return (
      role === UserRole.SUPER_ADMIN.toLowerCase() ||
      role === UserRole.ADMIN.toLowerCase() ||
      role === "super_admin" ||
      role === "admin"
    );
  }

  private isSubtaskTaskCreator(task: Task, user: User): boolean {
    const userId = Number(user?.id);
    return (
      Number(task?.created_by_id) === userId ||
      Number(task?.created_by?.id) === userId
    );
  }

  private isSubtaskTaskAssignee(task: Task, user: User): boolean {
    const userId = Number(user?.id);
    const assignedIds = Array.isArray(task?.assigned_user_ids)
      ? task.assigned_user_ids.map(Number)
      : [];
    if (assignedIds.includes(userId)) return true;

    if (Array.isArray(task?.assigned_users_meta)) {
      return task.assigned_users_meta.some(
        (m: any) => Number(m.user_id) === userId,
      );
    }
    return false;
  }

  private isSubtaskAssignee(subtask: TaskSubtask, user: User, task?: Task): boolean {
    const userId = Number(user?.id);
    const assignedIds = Array.isArray(subtask?.assigned_user_ids)
      ? subtask.assigned_user_ids.map(Number)
      : [];
    if (assignedIds.includes(userId)) return true;

    if (Array.isArray(subtask?.assigned_users_meta)) {
      if (
        subtask.assigned_users_meta.some(
          (m: any) => Number(m.user_id) === userId,
        )
      ) {
        return true;
      }
    }

    // If subtask has no specific assignees assigned to it, fall back to task assignee
    const hasSpecificAssignees =
      assignedIds.length > 0 ||
      (Array.isArray(subtask?.assigned_users_meta) &&
        subtask.assigned_users_meta.length > 0);

    if (!hasSpecificAssignees && task) {
      return this.isSubtaskTaskAssignee(task, user);
    }

    return false;
  }

  private getSubtaskWorkflowTask(task: Task, subtask: TaskSubtask): Task {
    const hasSpecificAssignees =
      (Array.isArray(subtask.assigned_user_ids) &&
        subtask.assigned_user_ids.length > 0) ||
      (Array.isArray(subtask.assigned_users_meta) &&
        subtask.assigned_users_meta.length > 0);

    return {
      ...task,
      id: subtask.id,
      status: subtask.status,
      created_by_id: task.created_by_id ?? task.created_by?.id,
      assigned_user_ids: hasSpecificAssignees
        ? subtask.assigned_user_ids
        : task.assigned_user_ids,
      assigned_users_meta: hasSpecificAssignees
        ? subtask.assigned_users_meta
        : task.assigned_users_meta,
      mov_items: subtask.mov_items || [],
      mov_assignments: [],
      subtasks_total_count: 0,
      subtasks_completed_count: 0,
    } as Task;
  }

  private validateSubtaskMovProgressAccess(
    subtask: TaskSubtask,
    task: Task,
    notes: string | undefined,
    currentUser: User,
  ): void {
    if (!this.isSubtaskAssignee(subtask, currentUser, task)) {
      throw new ForbiddenException(
        "Only users assigned to this subtask can update its MOV progress.",
      );
    }

    const incomingIndicesMatch = notes?.match(/\[indices:([^\]]*)\]/);
    if (!incomingIndicesMatch) return;

    const movCount = Array.isArray(subtask.mov_items)
      ? subtask.mov_items.length
      : 0;
    const incomingIndices = incomingIndicesMatch[1]
      .split(",")
      .filter(Boolean)
      .map(Number);
    if (
      incomingIndices.some(
        (index) =>
          !Number.isInteger(index) || index < 0 || index >= movCount,
      )
    ) {
      throw new BadRequestException(
        "MOV progress contains an item that does not exist on this subtask.",
      );
    }

    const parseOwnership = (value: string | null | undefined) => {
      const match = value?.match(/\[ownership:([^\]]+)\]/);
      if (!match) return {};
      return Object.fromEntries(
        match[1]
          .split(",")
          .map((pair) => pair.split("="))
          .filter(
            ([index, userId]) =>
              Number.isInteger(Number(index)) &&
              Number.isInteger(Number(userId)),
          )
          .map(([index, userId]) => [Number(index), Number(userId)]),
      ) as Record<number, number>;
    };
    const existingOwnership = parseOwnership(subtask.last_progress_notes);
    const incomingOwnership = parseOwnership(notes);
    const currentUserId = Number(currentUser.id);

    Object.entries(incomingOwnership).forEach(([index, userId]) => {
      const previousOwner = existingOwnership[Number(index)];
      if (
        Number(userId) !== currentUserId &&
        Number(userId) !== Number(previousOwner)
      ) {
        throw new ForbiddenException(
          "You cannot assign MOV progress to another user.",
        );
      }
      if (
        previousOwner &&
        Number(previousOwner) !== currentUserId &&
        Number(userId) !== Number(previousOwner)
      ) {
        throw new ForbiddenException(
          "You cannot change MOV progress owned by another assignee.",
        );
      }
    });

    incomingIndices.forEach((index) => {
      const previousOwner = existingOwnership[index];
      if (previousOwner && Number(previousOwner) !== currentUserId) {
        if (
          incomingOwnership[index] !== undefined &&
          Number(incomingOwnership[index]) !== Number(previousOwner)
        ) {
          throw new ForbiddenException(
            "You cannot change MOV progress owned by another assignee.",
          );
        }
      }
    });
  }

  async createSubtask(
    taskId: number,
    dto: CreateSubtaskDto,
    currentUser: User,
  ): Promise<TaskSubtask> {
    const task = await this.findOne(taskId, currentUser);

    const isAdmin = this.isSubtaskUserAdmin(currentUser);
    const isCreator = this.isSubtaskTaskCreator(task, currentUser);
    const permissions = await this.getTaskPermissionsForUser(currentUser);
    const canCreate =
      permissions.canCreate || (isCreator && permissions.canUpdate);

    if (!isAdmin && !canCreate) {
      throw new ForbiddenException(
        "You do not have permission to add subtasks to this task.",
      );
    }

    let depth = 1;
    let parentSubtask: TaskSubtask | null = null;

    if (dto.parent_subtask_id) {
      parentSubtask = await this.taskSubtaskRepo.findOne({
        where: { id: dto.parent_subtask_id, task_id: taskId },
      });
      if (!parentSubtask) {
        throw new NotFoundException("Parent subtask not found for this task.");
      }
      // Decision #2: Maximum nesting depth of 4 levels
      // (Root Task -> Subtask [L1] -> Nested Subtask [L2] -> Level 4 [L3])
      if (parentSubtask.depth >= 3) {
        throw new BadRequestException(
          "Maximum nesting depth of 4 levels reached (Root Task -> Subtask -> Nested Subtask -> Level 4). Cannot create deeper subtasks.",
        );
      }
      depth = parentSubtask.depth + 1;
    }

    const isCompleted =
      dto.status === TaskStatus.COMPLETED || dto.status === TaskStatus.CLOSED;

    const subtask = this.taskSubtaskRepo.create({
      task_id: taskId,
      parent_subtask_id: dto.parent_subtask_id || null,
      depth,
      title: (dto.title || "").trim(),
      description: dto.description || null,
      priority: dto.priority || TaskPriority.MEDIUM,
      status: dto.status || TaskStatus.OPEN,
      start_date: dto.start_date ? new Date(dto.start_date) : null,
      due_date: dto.due_date ? new Date(dto.due_date) : null,
      assigned_user_ids: Array.isArray(dto.assigned_user_ids) ? dto.assigned_user_ids : [],
      assigned_users_meta: Array.isArray(dto.assigned_users_meta) ? dto.assigned_users_meta : [],
      mov_items: Array.isArray(dto.mov_items) ? dto.mov_items : [],
      created_by_id: Number(currentUser.id),
      updated_by_id: Number(currentUser.id),
      progress: isCompleted ? 100 : 0,
      completed_date: isCompleted ? new Date() : null,
    });

    const saved = await this.taskSubtaskRepo.save(subtask);
    await this.recalculateSubtaskCounts(taskId);

    await this.logActivity(task, currentUser, "subtask_created", {
      subtask_id: saved.id,
      title: saved.title,
      depth: saved.depth,
      parent_subtask_id: saved.parent_subtask_id,
    });

    return saved;
  }

  async getSubtasks(
    taskId: number | string,
    currentUser: User,
  ): Promise<{
    tree: any[];
    subtasks: TaskSubtask[];
    total_count: number;
    completed_count: number;
  }> {
    const subtaskId = this.resolveSubtaskId(taskId);
    if (subtaskId) {
      const parentSubtask = await this.taskSubtaskRepo.findOne({
        where: { id: subtaskId },
      });
      if (!parentSubtask) throw new NotFoundException("Subtask not found");
      const allForTask = await this.taskSubtaskRepo.find({
        where: { task_id: parentSubtask.task_id },
        relations: ["created_by", "updated_by"],
        order: { depth: "ASC", id: "ASC" },
      });
      const childIds = new Set<number>();
      const findChildren = (parentId: number) => {
        for (const st of allForTask) {
          if (st.parent_subtask_id === parentId) {
            childIds.add(st.id);
            findChildren(st.id);
          }
        }
      };
      findChildren(subtaskId);
      const subtasks = allForTask.filter((st) => childIds.has(st.id));
      const total_count = subtasks.length;
      const completed_count = subtasks.filter(
        (s) =>
          s.status === TaskStatus.COMPLETED || s.status === TaskStatus.CLOSED,
      ).length;

      const subtaskMap = new Map<number, any>();
      subtasks.forEach((s) => {
        subtaskMap.set(s.id, { ...s, children: [] });
      });

      const tree: any[] = [];
      subtasks.forEach((s) => {
        const item = subtaskMap.get(s.id);
        if (item) {
          if (s.parent_subtask_id && subtaskMap.has(s.parent_subtask_id) && s.parent_subtask_id !== subtaskId) {
            subtaskMap.get(s.parent_subtask_id).children.push(item);
          } else {
            tree.push(item);
          }
        }
      });

      return { tree, subtasks, total_count, completed_count };
    }

    const task = await this.findOne(taskId, currentUser);
    if ((task as any).is_subtask) {
      const rawSubtaskId = (task as any).raw_subtask_id;
      return this.getSubtasks(`subtask-${rawSubtaskId}`, currentUser);
    }
    const numericId = typeof taskId === "number" ? taskId : parseInt(taskId, 10);
    const subtasks = await this.taskSubtaskRepo.find({
      where: { task_id: numericId },
      relations: ["created_by", "updated_by"],
      order: { depth: "ASC", id: "ASC" },
    });

    const total_count = subtasks.length;
    const completed_count = subtasks.filter(
      (s) => s.status === TaskStatus.COMPLETED || s.status === TaskStatus.CLOSED,
    ).length;

    // Construct hierarchical tree
    const subtaskMap = new Map<number, any>();
    subtasks.forEach((s) => {
      subtaskMap.set(s.id, { ...s, children: [] });
    });

    const tree: any[] = [];
    subtasks.forEach((s) => {
      const item = subtaskMap.get(s.id);
      if (item) {
        if (s.parent_subtask_id && subtaskMap.has(s.parent_subtask_id)) {
          subtaskMap.get(s.parent_subtask_id).children.push(item);
        } else {
          tree.push(item);
        }
      }
    });

    return {
      tree,
      subtasks,
      total_count,
      completed_count,
    };
  }

  async updateSubtask(
    taskId: number,
    subtaskId: number,
    dto: UpdateSubtaskDto,
    currentUser: User,
  ): Promise<TaskSubtask> {
    const task = await this.findOne(taskId, currentUser);
    const subtask = await this.taskSubtaskRepo.findOne({
      where: { id: subtaskId, task_id: taskId },
    });
    if (!subtask) {
      throw new NotFoundException(`Subtask with ID ${subtaskId} not found for this task.`);
    }

    const isAdmin = this.isSubtaskUserAdmin(currentUser);
    const isCreator = this.isSubtaskTaskCreator(task, currentUser);
    const isSubtaskAssignee = this.isSubtaskAssignee(subtask, currentUser, task);
    const isParentAssignee = this.isSubtaskTaskAssignee(task, currentUser);
    const permissions = await this.getTaskPermissionsForUser(currentUser);
    const canManage =
      isAdmin ||
      (permissions.canUpdate &&
        ((!isSubtaskAssignee && !isParentAssignee) || isCreator));
    const isAssignmentChange =
      dto.assigned_user_ids !== undefined ||
      dto.assigned_users_meta !== undefined;
    const canAssign =
      permissions.canAssign ||
      (permissions.canUpdate &&
        ((!isSubtaskAssignee && !isParentAssignee) || isCreator));
    const canAssignOnly =
      isAssignmentChange &&
      canAssign &&
      Object.keys(dto).every((key) =>
        ["assigned_user_ids", "assigned_users_meta"].includes(key),
      );
    const isStatusTransitionOnly =
      dto.status !== undefined &&
      dto.status !== subtask.status &&
      Object.keys(dto).every((key) =>
        ["status", "reason", "notes", "force_complete", "admin_override"].includes(
          key,
        ),
      );

    if (
      !canManage &&
      !isSubtaskAssignee &&
      !canAssignOnly &&
      !isStatusTransitionOnly
    ) {
      throw new ForbiddenException(
        "You do not have permission to update this subtask.",
      );
    }

    if (
      isAssignmentChange &&
      !isAdmin &&
      !canAssign
    ) {
      throw new ForbiddenException(
        "You do not have permission to reassign this subtask.",
      );
    }
    if (
      isAssignmentChange &&
      [TaskStatus.COMPLETED, TaskStatus.CLOSED, TaskStatus.CANCELLED].includes(
        subtask.status,
      )
    ) {
      throw new ForbiddenException(
        "Completed, closed, or cancelled subtasks cannot be reassigned.",
      );
    }

    const managerOnlyFields: Array<keyof UpdateSubtaskDto> = [
      "title",
      "description",
      "parent_subtask_id",
      "priority",
      "start_date",
      "due_date",
      "completed_date",
      "mov_items",
    ];
    if (
      !canManage &&
      managerOnlyFields.some((field) => dto[field] !== undefined)
    ) {
      throw new ForbiddenException(
        "Subtask assignees can update work progress and status, but cannot edit subtask details or MOV definitions.",
      );
    }

    if (dto.admin_override && !isAdmin) {
      throw new ForbiddenException(
        "Administrative status overrides can only be performed by administrators.",
      );
    }
    if (dto.force_complete && !isAdmin) {
      throw new ForbiddenException(
        "Only administrators can force-complete a subtask.",
      );
    }

    if (
      (subtask.status === TaskStatus.COMPLETED || subtask.status === TaskStatus.CLOSED) &&
      !canManage
    ) {
      if (dto.status !== undefined && dto.status !== subtask.status) {
        throw new ForbiddenException(
          "Only the task creator or administrator can reopen or close a completed subtask.",
        );
      }
      if (
        dto.progress !== undefined ||
        dto.last_progress_notes !== undefined ||
        dto.mov_items !== undefined
      ) {
        throw new ForbiddenException(
          "Actions on completed or closed subtasks are locked for assignees.",
        );
      }
    }

    if (dto.last_progress_notes !== undefined) {
      if (
        isSubtaskAssignee &&
        Array.isArray(subtask.mov_items) &&
        subtask.mov_items.length > 0 &&
        !dto.last_progress_notes.match(/\[indices:[^\]]*\]/)
      ) {
        throw new BadRequestException(
          "MOV progress data must be included when updating subtask work notes.",
        );
      }
      if (
        isSubtaskAssignee ||
        /\[indices:[^\]]*\]/.test(dto.last_progress_notes)
      ) {
        this.validateSubtaskMovProgressAccess(
          subtask,
          task,
          dto.last_progress_notes,
          currentUser,
        );
      }
    }

    // Handle moving between parents / reparenting
    if (
      dto.parent_subtask_id !== undefined &&
      dto.parent_subtask_id !== subtask.parent_subtask_id
    ) {
      if (dto.parent_subtask_id === subtaskId) {
        throw new BadRequestException("A subtask cannot be its own parent.");
      }
      if (dto.parent_subtask_id === null || Number(dto.parent_subtask_id) === 0) {
        // Move to root subtask (depth 1)
        subtask.parent_subtask_id = null;
        subtask.depth = 1;
        await this.adjustDescendantDepths(subtaskId, 1);
      } else {
        const newParent = await this.taskSubtaskRepo.findOne({
          where: { id: dto.parent_subtask_id, task_id: taskId },
        });
        if (!newParent) {
          throw new NotFoundException("Target parent subtask not found.");
        }
        const isDescendant = await this.isDescendantOf(dto.parent_subtask_id, subtaskId);
        if (isDescendant) {
          throw new BadRequestException("Cannot move a subtask under one of its own descendants.");
        }
        const maxSubtreeDepthOffset = await this.getMaxSubtreeDepthOffset(subtaskId, taskId);
        const newDepth = newParent.depth + 1;
        if (newDepth + maxSubtreeDepthOffset > 3) {
          throw new BadRequestException(
            "Moving this subtask would exceed the maximum nesting depth of 4 levels.",
          );
        }
        subtask.parent_subtask_id = dto.parent_subtask_id;
        subtask.depth = newDepth;
        await this.adjustDescendantDepths(subtaskId, newDepth);
      }
    }

    const previousMovItems = subtask.mov_items || [];
    if (dto.title !== undefined) subtask.title = dto.title.trim();
    if (dto.description !== undefined) subtask.description = dto.description;
    if (dto.priority !== undefined) subtask.priority = dto.priority;
    if (dto.start_date !== undefined)
      subtask.start_date = dto.start_date ? new Date(dto.start_date) : null;
    if (dto.due_date !== undefined)
      subtask.due_date = dto.due_date ? new Date(dto.due_date) : null;
    if (dto.completed_date !== undefined)
      subtask.completed_date = dto.completed_date ? new Date(dto.completed_date) : null;
    if (dto.assigned_user_ids !== undefined)
      subtask.assigned_user_ids = dto.assigned_user_ids;
    if (dto.assigned_users_meta !== undefined)
      subtask.assigned_users_meta = dto.assigned_users_meta;
    if (dto.mov_items !== undefined) {
      subtask.mov_items = dto.mov_items;
      if (JSON.stringify(previousMovItems) !== JSON.stringify(dto.mov_items)) {
        subtask.last_progress_notes = (subtask.last_progress_notes || "")
          .replace(/\s*\[indices:[^\]]*\](?:\[ownership:[^\]]*\])?/, "")
          .trim();
        subtask.progress = 0;
      }
    }
    if (dto.progress !== undefined) subtask.progress = dto.progress;
    if (dto.last_progress_notes !== undefined) {
      const mergedNotes = this.mergeMovProgressNotes(
        subtask.last_progress_notes,
        dto.last_progress_notes,
        currentUser,
      );
      subtask.last_progress_notes = mergedNotes;
      const indicesMatch = mergedNotes?.match(/\[indices:([^\]]*)\]/);
      if (indicesMatch && Array.isArray(subtask.mov_items) && subtask.mov_items.length > 0) {
        const checkedCount = indicesMatch[1].split(",").filter(Boolean).length;
        subtask.progress = Math.round(
          (checkedCount / subtask.mov_items.length) * 100,
        );
      }
    }

    if (dto.status !== undefined && dto.status !== subtask.status) {
      const workflowTask = this.getSubtaskWorkflowTask(task, subtask);
      const requestedStatus = dto.status;
      this.validateStatusTransition(
        workflowTask,
        requestedStatus,
        currentUser,
        dto,
      );
      const nextStatus =
        requestedStatus === TaskStatus.REJECTED
          ? TaskStatus.IN_PROGRESS
          : requestedStatus;
      if (nextStatus !== requestedStatus) {
        this.validateStatusTransition(
          workflowTask,
          nextStatus,
          currentUser,
          dto,
        );
      }

      if (nextStatus === TaskStatus.COMPLETED || nextStatus === TaskStatus.CLOSED) {
        // Block completing an intermediate parent subtask if nested subtasks are incomplete
        const incompleteNestedCount = await this.taskSubtaskRepo.count({
          where: {
            parent_subtask_id: subtaskId,
            status: Not(In([TaskStatus.COMPLETED, TaskStatus.CLOSED])),
          },
        });
        const isOverride = dto.admin_override || (isAdmin && dto.force_complete);
        if (incompleteNestedCount > 0 && !isOverride) {
          throw new BadRequestException(
            `Cannot ${nextStatus === TaskStatus.CLOSED ? "close" : "complete"} subtask because ${incompleteNestedCount} nested subtask(s) are incomplete.`,
          );
        }
        subtask.completed_date = new Date();
        subtask.progress = 100;
      } else if (
        subtask.status === TaskStatus.COMPLETED ||
        subtask.status === TaskStatus.CLOSED
      ) {
        subtask.completed_date = null;
      }
      subtask.status = nextStatus;
    }

    subtask.updated_by_id = Number(currentUser.id);
    const saved = await this.taskSubtaskRepo.save(subtask);
    await this.recalculateSubtaskCounts(taskId);

    await this.logActivity(task, currentUser, "subtask_updated", {
      subtask_id: saved.id,
      title: saved.title,
      status: saved.status,
      depth: saved.depth,
      reason: dto.reason || dto.notes,
    });

    return saved;
  }

  async transitionSubtaskStatus(
    taskId: number,
    subtaskId: number,
    dto: StatusTransitionDto,
    currentUser: User,
  ): Promise<TaskSubtask> {
    return this.updateSubtask(
      taskId,
      subtaskId,
      {
        status: dto.status,
        notes: dto.notes,
        reason: dto.reason,
        force_complete: dto.force_complete,
        admin_override: dto.admin_override,
      },
      currentUser,
    );
  }

  async deleteSubtask(
    taskId: number,
    subtaskId: number,
    currentUser: User,
  ): Promise<{ deleted: boolean }> {
    const task = await this.findOne(taskId, currentUser);
    const subtask = await this.taskSubtaskRepo.findOne({
      where: { id: subtaskId, task_id: taskId },
    });
    if (!subtask) {
      throw new NotFoundException(`Subtask with ID ${subtaskId} not found for this task.`);
    }

    const isAdmin = this.isSubtaskUserAdmin(currentUser);
    const isCreator = this.isSubtaskTaskCreator(task, currentUser);
    const isSubtaskAssignee = this.isSubtaskAssignee(subtask, currentUser, task);
    const isParentAssignee = this.isSubtaskTaskAssignee(task, currentUser);
    const permissions = await this.getTaskPermissionsForUser(currentUser);

    if (
      !isAdmin &&
      (!permissions.canDelete ||
        ((isSubtaskAssignee || isParentAssignee) && !isCreator))
    ) {
      throw new ForbiddenException(
        "You do not have permission to delete this subtask.",
      );
    }

    // Decision #6: Restrictive deletion policy.
    // Prevent deletion of subtask if it contains nested subtasks.
    const childrenCount = await this.taskSubtaskRepo.count({
      where: { parent_subtask_id: subtaskId },
    });
    if (childrenCount > 0) {
      throw new BadRequestException(
        `Cannot delete subtask because it contains ${childrenCount} nested subtask(s). Please delete or reassign nested subtasks first.`,
      );
    }

    await this.taskSubtaskRepo.delete(subtaskId);
    await this.recalculateSubtaskCounts(taskId);

    await this.logActivity(task, currentUser, "subtask_deleted", {
      subtask_id: subtaskId,
      title: subtask.title,
    });

    return { deleted: true };
  }

  private async isDescendantOf(targetId: number, ancestorId: number): Promise<boolean> {
    let current = await this.taskSubtaskRepo.findOne({ where: { id: targetId } });
    while (current && current.parent_subtask_id) {
      if (current.parent_subtask_id === ancestorId) return true;
      current = await this.taskSubtaskRepo.findOne({ where: { id: current.parent_subtask_id } });
    }
    return false;
  }

  private async getMaxSubtreeDepthOffset(rootSubtaskId: number, taskId: number): Promise<number> {
    const all = await this.taskSubtaskRepo.find({ where: { task_id: taskId } });
    const findMaxDepth = (id: number, currentOffset: number): number => {
      const children = all.filter((s) => s.parent_subtask_id === id);
      if (children.length === 0) return currentOffset;
      return Math.max(...children.map((c) => findMaxDepth(c.id, currentOffset + 1)));
    };
    return findMaxDepth(rootSubtaskId, 0);
  }

  private async adjustDescendantDepths(parentSubtaskId: number, parentDepth: number): Promise<void> {
    const children = await this.taskSubtaskRepo.find({ where: { parent_subtask_id: parentSubtaskId } });
    for (const child of children) {
      child.depth = parentDepth + 1;
      await this.taskSubtaskRepo.save(child);
      await this.adjustDescendantDepths(child.id, child.depth);
    }
  }

  private async recalculateSubtaskCounts(taskId: number): Promise<{ total: number; completed: number }> {
    const total = await this.taskSubtaskRepo.count({ where: { task_id: taskId } });
    const completed = await this.taskSubtaskRepo.count({
      where: {
        task_id: taskId,
        status: In([TaskStatus.COMPLETED, TaskStatus.CLOSED]),
      },
    });
    await this.taskRepo.update(taskId, {
      subtasks_total_count: total,
      subtasks_completed_count: completed,
    });
    return { total, completed };
  }

  async listForLookup(params?: EntityLookupParams): Promise<LookupOption[]> {
    return listEntityLookup(
      this.taskRepo,
      {
        profile: LOOKUP_PROFILES.tasks,
        searchFields: ["title"],
        labelFallback: (row) => `#${row.id}`,
      },
      params,
    );
  }
}
