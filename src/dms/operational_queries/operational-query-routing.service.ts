import { Injectable } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { User, UserRole } from "../../users/user.entity";
import { PermissionsService } from "../../permissions/permissions.service";
import {
  BOX_COLLECTION_RECONCILER_PERMISSION,
  donationReconcilerPermissionFor,
} from "../../permissions/reconciler-permissions";
import { RECURRING_DONATION_RECONCILER_PERMISSIONS } from "../../permissions/recurring-donations-permissions.constants";
import {
  getRoutingProfile,
  getWorkflow,
  isInformativeKind,
  MANAGER_NOTIFY_MODES,
  NotifyMode,
  OperationalQueryRoutingProfile,
  RECONCILER_NOTIFY_MODES,
} from "./operational-query.constants";

export interface ResolvedOperationalRouting {
  profile: OperationalQueryRoutingProfile;
  approverId: number;
  notifyUserIds: number[];
  /** Per-mode notify lists (for split manager vs reconciler notification links). */
  notifyByMode: Partial<Record<NotifyMode, number[]>>;
}

/**
 * Resolves who decides / who is CC'd for an operational query.
 * Uses reporting managers (user_managers + legacy manager_id) — not DMS Events.
 */
@Injectable()
export class OperationalQueryRoutingService {
  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly permissionsService: PermissionsService,
  ) {}

  async resolve(params: {
    subjectType: string;
    action: string;
    requesterId: number;
    selectedApproverId?: number | null;
    /** Soft-fail for informative notices when no manager exists */
    allowMissingApprover?: boolean;
  }): Promise<ResolvedOperationalRouting> {
    const profile = getRoutingProfile(params.subjectType, params.action);
    if (!profile) {
      throw new Error(
        `No routing profile for ${params.subjectType}.${params.action}`,
      );
    }

    const workflow = getWorkflow(params.subjectType, params.action);
    const informative =
      params.allowMissingApprover === true ||
      isInformativeKind(workflow?.kind);

    const requesterId = Number(params.requesterId);
    let approverId = Number(params.selectedApproverId) || 0;

    if (profile.decider === "direct_manager") {
      const managers = await this.getDirectManagerIds(requesterId);
      approverId = managers[0] || 0;
    } else if (!approverId) {
      const managers = await this.getDirectManagerIds(requesterId);
      approverId = managers[0] || 0;
    }

    const notifyByMode: Partial<Record<NotifyMode, number[]>> = {};
    const addMode = (mode: NotifyMode, ids: number[]) => {
      const cleaned = ids.filter((id) => Number.isInteger(id) && id > 0);
      if (!cleaned.length) return;
      notifyByMode[mode] = Array.from(
        new Set([...(notifyByMode[mode] || []), ...cleaned]),
      );
    };

    for (const mode of profile.notify || []) {
      if (mode === "selected_approver") {
        if (approverId) addMode(mode, [approverId]);
        continue;
      }
      if (mode === "direct_manager") {
        addMode(mode, await this.getDirectManagerIds(requesterId));
        continue;
      }
      if (mode === "hierarchy_up") {
        addMode(
          mode,
          await this.getManagerChainUp(
            requesterId,
            profile.hierarchy_depth ?? 8,
          ),
        );
        continue;
      }
      if (mode === "ceo") {
        addMode(mode, await this.getCeoUserIds());
        continue;
      }
      if (mode === "box_collection_reconcilers") {
        addMode(mode, await this.getBoxCollectionReconcilerIds());
        continue;
      }
      if (mode === "offline_donation_reconcilers") {
        addMode(
          mode,
          await this.permissionsService.findUserIdsWithPermission(
            donationReconcilerPermissionFor("offline"),
          ),
        );
        continue;
      }
      if (mode === "online_donation_reconcilers") {
        addMode(
          mode,
          await this.permissionsService.findUserIdsWithPermission(
            donationReconcilerPermissionFor("online"),
          ),
        );
        continue;
      }
      if (mode === "in_kind_donation_reconcilers") {
        addMode(
          mode,
          await this.permissionsService.findUserIdsWithPermission(
            donationReconcilerPermissionFor("in_kind"),
          ),
        );
        continue;
      }
      if (mode === "recurring_donation_reconcilers") {
        addMode(
          mode,
          await this.permissionsService.findUserIdsWithPermission(
            RECURRING_DONATION_RECONCILER_PERMISSIONS[0],
          ),
        );
      }
    }

    if (!approverId || approverId <= 0) {
      if (informative) {
        const reconcilerFallback = RECONCILER_NOTIFY_MODES.flatMap(
          (m) => notifyByMode[m] || [],
        );
        approverId = reconcilerFallback[0] || requesterId;
      } else {
        throw new Error(
          "No manager found to approve this request — assign a manager first",
        );
      }
    }
    if (approverId === requesterId && !profile.allowSelfApproval) {
      throw new Error(
        "Self-approval is not allowed for this operation — select another approver",
      );
    }

    const notify = new Set<number>();
    for (const ids of Object.values(notifyByMode)) {
      for (const id of ids || []) notify.add(id);
    }

    // Decider always notified for actional; for informative still CC them if set
    if (approverId && approverId !== requesterId) {
      notify.add(approverId);
    }
    notify.delete(requesterId);

    // Drop requester from per-mode lists too
    for (const mode of Object.keys(notifyByMode) as NotifyMode[]) {
      notifyByMode[mode] = (notifyByMode[mode] || []).filter(
        (id) => id !== requesterId,
      );
    }

    return {
      profile,
      approverId,
      notifyUserIds: Array.from(notify).filter(
        (id) => Number.isInteger(id) && id > 0,
      ),
      notifyByMode,
    };
  }

  splitManagerAndReconcilerIds(
    notifyByMode: Partial<Record<NotifyMode, number[]>>,
  ): { managerIds: number[]; reconcilerIds: number[] } {
    const managers = new Set<number>();
    const reconcilers = new Set<number>();
    for (const mode of MANAGER_NOTIFY_MODES) {
      for (const id of notifyByMode[mode] || []) managers.add(id);
    }
    for (const mode of RECONCILER_NOTIFY_MODES) {
      for (const id of notifyByMode[mode] || []) reconcilers.add(id);
    }
    return {
      managerIds: Array.from(managers),
      reconcilerIds: Array.from(reconcilers),
    };
  }

  async getBoxCollectionReconcilerIds(): Promise<number[]> {
    return this.permissionsService.findUserIdsWithPermission(
      BOX_COLLECTION_RECONCILER_PERMISSION,
    );
  }

  async getDirectManagerIds(userId: number): Promise<number[]> {
    const uid = Number(userId);
    if (!uid) return [];

    const user = await this.userRepo.findOne({
      where: { id: uid, is_archived: false },
      relations: ["managers"],
    });
    if (!user) return [];

    const ids = new Set<number>();
    if (user.manager_id) ids.add(Number(user.manager_id));
    for (const m of user.managers || []) {
      if (m?.id) ids.add(Number(m.id));
    }
    ids.delete(uid);
    return Array.from(ids).filter((id) => id > 0);
  }

  /** Walk managers upward from user (BFS), excluding self. */
  async getManagerChainUp(
    userId: number,
    maxDepth = 8,
  ): Promise<number[]> {
    const root = Number(userId);
    if (!root) return [];

    const chain: number[] = [];
    const seen = new Set<number>([root]);
    let frontier = [root];
    let depth = 0;

    while (frontier.length && depth < maxDepth) {
      const nextFrontier: number[] = [];
      for (const uid of frontier) {
        const managers = await this.getDirectManagerIds(uid);
        for (const mid of managers) {
          if (seen.has(mid)) continue;
          seen.add(mid);
          chain.push(mid);
          nextFrontier.push(mid);
        }
      }
      frontier = nextFrontier;
      depth += 1;
    }

    return chain;
  }

  async getCeoUserIds(): Promise<number[]> {
    const rows = await this.userRepo.find({
      where: [
        { role: UserRole.CEO, is_archived: false, isActive: true },
      ],
      select: ["id"],
    });
    return rows.map((u) => Number(u.id)).filter((id) => id > 0);
  }
}
