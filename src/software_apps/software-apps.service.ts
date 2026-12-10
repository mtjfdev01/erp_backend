import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { In, Repository } from "typeorm";
import { User } from "../users/user.entity";
import {
  SoftwareApp,
  SoftwareAppStatus,
} from "./entities/software-app.entity";
import {
  SoftwareLinkStatus,
  UserSoftwareAssignment,
} from "./entities/user-software-assignment.entity";
import { SoftwareAssignmentAudit } from "./entities/software-assignment-audit.entity";
import { CentralIdentityLink } from "./entities/central-identity-link.entity";
import { SOFTWARE_APP_KEYS } from "./software-apps.constants";
import {
  SOFTWARE_APP_SEEDS,
  resolveSeedLaunchUrl,
  seedStatusForUrl,
} from "./software-apps.seed";

@Injectable()
export class SoftwareAppsService implements OnModuleInit {
  private readonly logger = new Logger(SoftwareAppsService.name);

  constructor(
    @InjectRepository(SoftwareApp)
    private readonly appsRepo: Repository<SoftwareApp>,
    @InjectRepository(UserSoftwareAssignment)
    private readonly assignmentsRepo: Repository<UserSoftwareAssignment>,
    @InjectRepository(SoftwareAssignmentAudit)
    private readonly auditRepo: Repository<SoftwareAssignmentAudit>,
    @InjectRepository(CentralIdentityLink)
    private readonly identityRepo: Repository<CentralIdentityLink>,
    @InjectRepository(User)
    private readonly usersRepo: Repository<User>,
  ) {}

  async onModuleInit() {
    try {
      await this.ensureSeedApps();
    } catch (err: any) {
      this.logger.warn(
        `Software apps seed skipped/failed: ${err?.message || err}`,
      );
    }
  }

  /** Idempotent upsert of registry rows — never deletes apps or users. */
  async ensureSeedApps() {
    for (const seed of SOFTWARE_APP_SEEDS) {
      const launchUrl = resolveSeedLaunchUrl(seed);
      let app = await this.appsRepo.findOne({
        where: { app_key: seed.app_key },
      });
      if (!app) {
        app = this.appsRepo.create({
          app_key: seed.app_key,
          display_name: seed.display_name,
          icon_key: seed.icon_key,
          icon_url: null,
          launch_url: launchUrl,
          status: seedStatusForUrl(launchUrl),
          oidc_client_id: process.env[`OIDC_CLIENT_${seed.app_key.toUpperCase()}`] || null,
          oidc_callback_url: null,
          sort_order: seed.sort_order,
          notes: seed.notes || null,
        });
        await this.appsRepo.save(app);
        this.logger.log(`Seeded software app ${seed.app_key}`);
        continue;
      }

      // Refresh launch URL from env/default when empty or still pointing at localhost.
      let changed = false;
      const isLocalHostUrl =
        !app.launch_url ||
        /localhost|127\.0\.0\.1/i.test(String(app.launch_url));
      if (launchUrl && (isLocalHostUrl || !app.launch_url)) {
        if (app.launch_url !== launchUrl) {
          app.launch_url = launchUrl;
          changed = true;
        }
      }
      if (app.launch_url && app.status === SoftwareAppStatus.UNAVAILABLE) {
        app.status = SoftwareAppStatus.ACTIVE;
        changed = true;
      }
      if (!app.launch_url && app.status !== SoftwareAppStatus.UNAVAILABLE) {
        app.status = SoftwareAppStatus.UNAVAILABLE;
        changed = true;
      }
      if (app.display_name !== seed.display_name) {
        app.display_name = seed.display_name;
        changed = true;
      }
      if (changed) {
        await this.appsRepo.save(app);
      }
    }
  }

  async listApps() {
    return this.appsRepo.find({ order: { sort_order: "ASC", id: "ASC" } });
  }

  async updateApp(
    appKey: string,
    patch: Partial<{
      display_name: string;
      icon_url: string | null;
      launch_url: string | null;
      status: SoftwareAppStatus;
      oidc_client_id: string | null;
      oidc_callback_url: string | null;
      sort_order: number;
      notes: string | null;
    }>,
  ) {
    const app = await this.appsRepo.findOne({ where: { app_key: appKey } });
    if (!app) throw new NotFoundException(`App ${appKey} not found`);

    if (patch.display_name !== undefined) app.display_name = patch.display_name;
    if (patch.icon_url !== undefined) app.icon_url = patch.icon_url;
    if (patch.launch_url !== undefined) {
      app.launch_url = patch.launch_url
        ? String(patch.launch_url).replace(/\/$/, "")
        : null;
    }
    if (patch.status !== undefined) app.status = patch.status;
    if (patch.oidc_client_id !== undefined)
      app.oidc_client_id = patch.oidc_client_id;
    if (patch.oidc_callback_url !== undefined)
      app.oidc_callback_url = patch.oidc_callback_url;
    if (patch.sort_order !== undefined) app.sort_order = patch.sort_order;
    if (patch.notes !== undefined) app.notes = patch.notes;

    if (!app.launch_url) {
      app.status = SoftwareAppStatus.UNAVAILABLE;
    }

    return this.appsRepo.save(app);
  }

  private assignmentSnapshot(a: UserSoftwareAssignment | null) {
    if (!a) return null;
    return {
      id: a.id,
      is_active: a.is_active,
      link_status: a.link_status,
      local_user_ref: a.local_user_ref,
    };
  }

  private async writeAudit(params: {
    user_id: number;
    software_app_id: number;
    action: string;
    previous_state: Record<string, any> | null;
    new_state: Record<string, any> | null;
    changed_by: number | null;
    note?: string | null;
  }) {
    await this.auditRepo.save(
      this.auditRepo.create({
        user_id: params.user_id,
        software_app_id: params.software_app_id,
        action: params.action,
        previous_state: params.previous_state,
        new_state: params.new_state,
        changed_by: params.changed_by,
        note: params.note || null,
      }),
    );
  }

  async getUserAssignmentBoard(userId: number) {
    const user = await this.usersRepo.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException("User not found");

    const apps = await this.listApps();
    const assignments = await this.assignmentsRepo.find({
      where: { user_id: userId },
    });
    const byAppId = new Map(assignments.map((a) => [a.software_app_id, a]));

    return {
      user: {
        id: user.id,
        email: user.email,
        first_name: user.first_name,
        last_name: user.last_name,
        department: user.department,
        role: user.role,
        isActive: user.isActive,
        is_archived: user.is_archived,
      },
      apps: apps.map((app) => {
        const assignment = byAppId.get(app.id) || null;
        const assigned = !!assignment?.is_active;
        const ready =
          assigned &&
          assignment.link_status === SoftwareLinkStatus.READY &&
          !!app.launch_url &&
          app.status === SoftwareAppStatus.ACTIVE;
        return {
          app_key: app.app_key,
          display_name: app.display_name,
          icon_url: app.icon_url,
          icon_key: app.icon_key,
          launch_url: app.launch_url,
          status: app.status,
          oidc_client_id: app.oidc_client_id,
          assigned,
          link_status: assignment?.link_status || null,
          local_user_ref: assignment?.local_user_ref || null,
          ready_to_launch: ready,
          pending_setup:
            assigned &&
            assignment.link_status === SoftwareLinkStatus.PENDING_SETUP,
          assignment_id: assignment?.id || null,
          assigned_at: assignment?.assigned_at || null,
          deactivated_at: assignment?.deactivated_at || null,
          can_configure_launch: !!app.launch_url,
        };
      }),
    };
  }

  /**
   * Idempotent assign / deactivate / set link status.
   * Never creates duplicate rows (unique user+app).
   */
  async upsertAssignment(params: {
    userId: number;
    appKey: string;
    is_active?: boolean;
    link_status?: SoftwareLinkStatus;
    local_user_ref?: string | null;
    link_notes?: string | null;
    changedBy: number | null;
  }) {
    const user = await this.usersRepo.findOne({ where: { id: params.userId } });
    if (!user) throw new NotFoundException("User not found");

    const app = await this.appsRepo.findOne({
      where: { app_key: params.appKey },
    });
    if (!app) throw new NotFoundException(`App ${params.appKey} not found`);

    let assignment = await this.assignmentsRepo.findOne({
      where: { user_id: params.userId, software_app_id: app.id },
    });
    const previous = this.assignmentSnapshot(assignment);
    const now = new Date();

    if (!assignment) {
      if (params.is_active === false) {
        return {
          success: true,
          message: "No assignment to deactivate",
          data: null,
        };
      }
      const linkStatus =
        params.link_status ||
        (this.isLocalIdentityApp(app.app_key)
          ? SoftwareLinkStatus.READY
          : SoftwareLinkStatus.PENDING_SETUP);

      assignment = this.assignmentsRepo.create({
        user_id: params.userId,
        software_app_id: app.id,
        is_active: true,
        link_status: linkStatus,
        local_user_ref:
          params.local_user_ref ??
          (this.isLocalIdentityApp(app.app_key) ? String(params.userId) : null),
        link_notes: params.link_notes || null,
        assigned_by: params.changedBy,
        assigned_at: now,
      });
      await this.assignmentsRepo.save(assignment);
      await this.writeAudit({
        user_id: params.userId,
        software_app_id: app.id,
        action: "assign",
        previous_state: previous,
        new_state: this.assignmentSnapshot(assignment),
        changed_by: params.changedBy,
      });
      return {
        success: true,
        message: "Application assigned",
        data: assignment,
        status: assignment.link_status === SoftwareLinkStatus.READY
          ? "ready"
          : "pending",
      };
    }

    let action = "update";
    if (params.is_active === true && !assignment.is_active) {
      assignment.is_active = true;
      assignment.assigned_by = params.changedBy;
      assignment.assigned_at = now;
      assignment.deactivated_at = null;
      assignment.deactivated_by = null;
      action = "reactivate";
    } else if (params.is_active === false && assignment.is_active) {
      assignment.is_active = false;
      assignment.deactivated_by = params.changedBy;
      assignment.deactivated_at = now;
      action = "deactivate";
    }

    if (params.link_status) assignment.link_status = params.link_status;
    if (params.local_user_ref !== undefined)
      assignment.local_user_ref = params.local_user_ref;
    if (params.link_notes !== undefined)
      assignment.link_notes = params.link_notes;

    await this.assignmentsRepo.save(assignment);
    await this.writeAudit({
      user_id: params.userId,
      software_app_id: app.id,
      action,
      previous_state: previous,
      new_state: this.assignmentSnapshot(assignment),
      changed_by: params.changedBy,
    });

    return {
      success: true,
      message: `Assignment ${action}d`,
      data: assignment,
      status:
        !assignment.is_active
          ? "deactivated"
          : assignment.link_status === SoftwareLinkStatus.READY
            ? "ready"
            : assignment.link_status === SoftwareLinkStatus.FAILED
              ? "failed"
              : "pending",
    };
  }

  async bulkUpsertAssignments(params: {
    userId: number;
    items: Array<{
      app_key: string;
      is_active: boolean;
      link_status?: SoftwareLinkStatus;
      local_user_ref?: string | null;
    }>;
    changedBy: number | null;
  }) {
    const results: any[] = [];
    for (const item of params.items) {
      try {
        const r = await this.upsertAssignment({
          userId: params.userId,
          appKey: item.app_key,
          is_active: item.is_active,
          link_status: item.link_status,
          local_user_ref: item.local_user_ref,
          changedBy: params.changedBy,
        });
        results.push({ app_key: item.app_key, ...r });
      } catch (err: any) {
        results.push({
          app_key: item.app_key,
          success: false,
          message: err?.message || "Failed",
          status: "failed",
        });
      }
    }
    return results;
  }

  /** Apps that share this central user store (local link = same user id). */
  isLocalIdentityApp(appKey: string) {
    return (
      appKey === SOFTWARE_APP_KEYS.DMS ||
      appKey === SOFTWARE_APP_KEYS.INTERNAL_CHAT
    );
  }

  async listMyApps(userId: number) {
    const user = await this.usersRepo.findOne({ where: { id: userId } });
    if (!user || !user.isActive || user.is_archived) {
      throw new ForbiddenException("Central account is inactive");
    }

    const board = await this.getUserAssignmentBoard(userId);
    return board.apps
      .filter((a) => a.ready_to_launch)
      .map((a) => ({
        app_key: a.app_key,
        display_name: a.display_name,
        icon_url: a.icon_url,
        icon_key: a.icon_key,
        launch_url: a.launch_url,
      }));
  }

  /**
   * Assert assignment is active+ready and central user is active.
   * Used by launch + handoff + access-check.
   */
  async assertLaunchAccess(userId: number, appKey: string) {
    const user = await this.usersRepo.findOne({ where: { id: userId } });
    if (!user || !user.isActive || user.is_archived) {
      throw new ForbiddenException("Central account is inactive");
    }

    const app = await this.appsRepo.findOne({ where: { app_key: appKey } });
    if (!app) throw new NotFoundException(`App ${appKey} not found`);
    if (!app.launch_url || app.status !== SoftwareAppStatus.ACTIVE) {
      throw new ForbiddenException("Application is not available for launch");
    }

    const assignment = await this.assignmentsRepo.findOne({
      where: { user_id: userId, software_app_id: app.id, is_active: true },
    });
    if (!assignment) {
      throw new ForbiddenException("Application is not assigned");
    }
    if (assignment.link_status !== SoftwareLinkStatus.READY) {
      throw new ForbiddenException("Application setup is pending");
    }

    return { user, app, assignment };
  }

  buildLaunchUrl(launchUrl: string, handoffToken?: string | null) {
    const base = launchUrl.replace(/\/$/, "");
    if (!handoffToken) return base;
    // Token in hash only — never query string (existing shell-handoff pattern).
    const url = new URL(base);
    url.hash = `shell_handoff=${encodeURIComponent(handoffToken)}`;
    return url.toString();
  }

  /**
   * Safe backfill for pilot apps that share this user directory.
   * Never deletes; never merges users; idempotent.
   */
  async backfillLocalApps(params: {
    dryRun: boolean;
    appKeys?: string[];
    changedBy: number | null;
  }) {
    const keys =
      params.appKeys?.length > 0
        ? params.appKeys
        : [SOFTWARE_APP_KEYS.DMS, SOFTWARE_APP_KEYS.INTERNAL_CHAT];

    for (const k of keys) {
      if (!this.isLocalIdentityApp(k)) {
        throw new BadRequestException(
          `Backfill refused for ${k}: only local-identity apps (dms, internal_chat) are auto-backfilled to avoid inventing remote accounts.`,
        );
      }
    }

    const apps = await this.appsRepo.find({ where: { app_key: In(keys) } });
    const users = await this.usersRepo.find({
      where: { isActive: true, is_archived: false },
      select: ["id", "email", "first_name", "last_name"],
    });

    const report = {
      dry_run: params.dryRun,
      app_keys: keys,
      users_scanned: users.length,
      already_linked: [] as any[],
      to_link: [] as any[],
      skipped_unavailable: [] as any[],
      unresolved: [] as any[],
    };

    for (const app of apps) {
      if (!app.launch_url || app.status === SoftwareAppStatus.UNAVAILABLE) {
        report.skipped_unavailable.push({
          app_key: app.app_key,
          reason: "launch_url missing or app unavailable",
        });
        continue;
      }

      for (const user of users) {
        const existing = await this.assignmentsRepo.findOne({
          where: { user_id: user.id, software_app_id: app.id },
        });
        if (
          existing?.is_active &&
          existing.link_status === SoftwareLinkStatus.READY
        ) {
          report.already_linked.push({
            user_id: user.id,
            email: user.email,
            app_key: app.app_key,
          });
          continue;
        }

        report.to_link.push({
          user_id: user.id,
          email: user.email,
          app_key: app.app_key,
          action: existing ? "reactivate_or_mark_ready" : "create_ready",
        });

        if (!params.dryRun) {
          await this.upsertAssignment({
            userId: user.id,
            appKey: app.app_key,
            is_active: true,
            link_status: SoftwareLinkStatus.READY,
            local_user_ref: String(user.id),
            changedBy: params.changedBy,
            link_notes: "backfill_local_identity",
          });
        }
      }
    }

    // Apps requested but missing from registry
    for (const k of keys) {
      if (!apps.find((a) => a.app_key === k)) {
        report.unresolved.push({
          app_key: k,
          reason: "app not in registry",
        });
      }
    }

    return report;
  }

  async listAssignmentAudits(userId: number, limit = 50) {
    return this.auditRepo.find({
      where: { user_id: userId },
      order: { created_at: "DESC" },
      take: Math.min(limit, 200),
    });
  }

  /**
   * Link OIDC subject → existing user. Refuses ambiguous email matches.
   * Never creates a new user or changes user.id.
   */
  async linkIdentity(params: {
    userId: number;
    issuer: string;
    subject: string;
    email?: string | null;
  }) {
    const user = await this.usersRepo.findOne({ where: { id: params.userId } });
    if (!user) throw new NotFoundException("User not found");

    const existing = await this.identityRepo.findOne({
      where: { issuer: params.issuer, subject: params.subject },
    });
    if (existing && existing.user_id !== params.userId) {
      throw new BadRequestException(
        "This identity is already linked to a different user — manual review required",
      );
    }
    if (existing) return existing;

    const link = this.identityRepo.create({
      user_id: params.userId,
      issuer: params.issuer,
      subject: params.subject,
      email_at_link: params.email || user.email,
      is_verified: true,
    });
    return this.identityRepo.save(link);
  }

  async findUserByIdentity(issuer: string, subject: string) {
    const link = await this.identityRepo.findOne({
      where: { issuer, subject },
      relations: ["user"],
    });
    return link?.user || null;
  }

  /** Candidate match by email for admin review — never auto-merge. */
  async findIdentityCandidatesByEmail(email: string) {
    const normalized = String(email || "").trim().toLowerCase();
    if (!normalized) return { matches: [], ambiguous: false };
    const matches = await this.usersRepo.find({
      where: { email: normalized },
      select: ["id", "email", "first_name", "last_name", "isActive", "is_archived"],
    });
    // TypeORM exact email; also try case-insensitive scan if none
    let list = matches;
    if (!list.length) {
      list = await this.usersRepo
        .createQueryBuilder("u")
        .select([
          "u.id",
          "u.email",
          "u.first_name",
          "u.last_name",
          "u.isActive",
          "u.is_archived",
        ])
        .where("LOWER(u.email) = :email", { email: normalized })
        .getMany();
    }
    return {
      matches: list,
      ambiguous: list.length > 1,
      unresolved: list.length === 0,
    };
  }
}
