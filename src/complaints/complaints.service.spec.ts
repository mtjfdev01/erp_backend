jest.mock("web-push", () => ({}));

import {
  Complaint,
  ComplaintKind,
  ComplaintStatus,
  ComplaintWorkflowType,
} from "./entities/complaint.entity";
import { User, UserRole } from "../users/user.entity";
import { ComplaintsService } from "./complaints.service";

describe("ComplaintsService.findOne ticket-comment privacy", () => {
  const makeService = (task: Complaint) => {
    const queryBuilder = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(task),
    };
    const service = new ComplaintsService(
      { createQueryBuilder: () => queryBuilder } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        getUserPermissions: jest.fn().mockResolvedValue({
          tickets: { view: true },
        }),
      } as never,
      {} as never,
      {} as never,
    );
    return service;
  };

  const makeTask = (assignedUserIds: number[] = []) =>
    ({
      id: 8,
      created_by_id: 44,
      reported_by_id: 44,
      assigned_user_ids: assignedUserIds,
      assigned_users_meta: [],
      approval_required_user_ids: [],
      comments: [
        { id: 1, is_internal: false },
        { id: 2, is_internal: true },
      ],
      activities: [
        { id: 1, action: "comment_added", details: { is_internal: false } },
        { id: 2, action: "comment_added", details: { is_internal: true } },
      ],
    }) as unknown as Complaint;

  const requester = {
    id: 44,
    role: UserRole.USER,
    department: null,
  } as User;

  it("hides internal notes and their activity from the requester", async () => {
    const task = makeTask();
    const service = makeService(task);

    const result = await service.findOne(task.id, requester);

    expect(result.comments).toHaveLength(1);
    expect(result.comments[0].is_internal).toBe(false);
    expect(result.activities).toHaveLength(1);
    expect(result.activities[0].details.is_internal).toBe(false);
  });

  it("shows internal notes to an assigned ticket handler", async () => {
    const task = makeTask([44]);
    const service = makeService(task);

    const result = await service.findOne(task.id, requester);

    expect(result.comments).toHaveLength(2);
    expect(result.activities).toHaveLength(2);
  });

  it("rejects an internal note from a requester", async () => {
    const task = makeTask();
    const service = makeService(task);

    await expect(
      service.addComment(
        task.id,
        { content: "Private note", is_internal: true },
        requester,
      ),
    ).rejects.toThrow("Only ticket handlers can add internal notes");
  });
});

describe("ComplaintsService issue visibility", () => {
  const makeFindOneService = (
    permissionData: unknown,
    dataScopeService: Record<string, unknown> = {},
  ) => {
    const queryBuilder = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(null),
    };
    const service = new ComplaintsService(
      { createQueryBuilder: () => queryBuilder } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        getUserPermissions: jest.fn().mockResolvedValue(permissionData),
      } as never,
      dataScopeService as never,
      {} as never,
    );
    return { service, queryBuilder };
  };

  it("scopes direct issue lookups to the creator and explicit assignees", async () => {
    const { service, queryBuilder } = makeFindOneService({
      tickets: { view: true },
    });
    await expect(
      service.findOne(8, {
        id: 44,
        role: UserRole.USER,
        department: null,
      } as User),
    ).rejects.toThrow("Complaint not found");

    expect(queryBuilder.andWhere).toHaveBeenCalledWith(
      "complaint.type = :issueKind",
      { issueKind: ComplaintKind.ISSUE },
    );
    const visibilityScope = queryBuilder.andWhere.mock.calls[1][0] as {
      whereFactory: (builder: {
        where: jest.Mock;
        orWhere: jest.Mock;
      }) => void;
    };
    const scopeBuilder = {
      where: jest.fn().mockReturnThis(),
      orWhere: jest.fn().mockReturnThis(),
    };
    visibilityScope.whereFactory(scopeBuilder);

    expect(scopeBuilder.where).toHaveBeenCalledWith(
      "complaint.created_by_id IN (:...issueVisibilityUserIds)",
      { issueVisibilityUserIds: [44] },
    );
    expect(scopeBuilder.orWhere).toHaveBeenCalledWith(
      "complaint.assigned_user_ids && :issueVisibilityUserIdArray::int[]",
      { issueVisibilityUserIdArray: [44] },
    );
  });

  it("limits department managers to their department and assigned department users", async () => {
    const { service, queryBuilder } = makeFindOneService(
      {
        tickets: { view: true, reports: { view_dept: true } },
      },
      {
        getDepartmentUserIds: jest.fn().mockResolvedValue([44, 45]),
      },
    );

    await expect(
      service.findOne(8, {
        id: 44,
        role: UserRole.MANAGER,
        department: "IT",
      } as unknown as User),
    ).rejects.toThrow("Complaint not found");

    const visibilityScope = queryBuilder.andWhere.mock.calls[1][0] as {
      whereFactory: (builder: {
        where: jest.Mock;
        orWhere: jest.Mock;
      }) => void;
    };
    const scopeBuilder = {
      where: jest.fn().mockReturnThis(),
      orWhere: jest.fn().mockReturnThis(),
    };
    visibilityScope.whereFactory(scopeBuilder);

    expect(scopeBuilder.orWhere).toHaveBeenCalledWith(
      "complaint.department = :issueVisibilityDepartment",
      { issueVisibilityDepartment: "it" },
    );
    expect(scopeBuilder.orWhere).toHaveBeenCalledWith(
      "complaint.assigned_user_ids && :issueVisibilityDepartmentUserIds::int[]",
      { issueVisibilityDepartmentUserIds: [44, 45] },
    );
  });

  it("keeps the organization-wide scope available to admins", async () => {
    const { service, queryBuilder } = makeFindOneService({
      tickets: { view: true },
    });

    await expect(
      service.findOne(8, {
        id: 1,
        role: UserRole.ADMIN,
        department: null,
      } as User),
    ).rejects.toThrow("Complaint not found");

    expect(queryBuilder.andWhere).toHaveBeenCalledTimes(1);
    expect(queryBuilder.andWhere).toHaveBeenCalledWith(
      "complaint.type = :issueKind",
      { issueKind: ComplaintKind.ISSUE },
    );
  });
});

describe("ComplaintsService issue resolution", () => {
  it("does not start work on an unassigned issue", async () => {
    const issue = {
      id: 8,
      type: ComplaintKind.ISSUE,
      status: ComplaintStatus.OPEN,
      workflow_type: ComplaintWorkflowType.STANDARD,
      assigned_user_ids: [],
      assigned_users_meta: [],
    } as Complaint;
    const save = jest.fn();
    const service = new ComplaintsService(
      { save } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    jest.spyOn(service, "findOne").mockResolvedValue(issue);

    await expect(
      service.update(
        issue.id,
        { status: ComplaintStatus.IN_PROGRESS },
        {
          id: 44,
          role: UserRole.USER,
          department: null,
        } as User,
      ),
    ).rejects.toThrow("Assign the ticket before starting work.");

    expect(save).not.toHaveBeenCalled();
  });

  it("allows a standard issue to resolve directly from waiting status", async () => {
    const issue = {
      id: 8,
      type: ComplaintKind.ISSUE,
      status: ComplaintStatus.BLOCKED,
      workflow_type: ComplaintWorkflowType.STANDARD,
      completed_date: null,
      description: "",
      progress: 0,
      assigned_user_ids: [44],
      assigned_users_meta: [],
      approval_required_user_ids: [],
      mov_items: [],
      mov_assignments: [],
    } as Complaint;
    const save = jest.fn(async (record: Complaint) => record);
    const service = new ComplaintsService(
      { save } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    jest.spyOn(service, "findOne").mockResolvedValue(issue);
    jest
      .spyOn(service as any, "upsertComplaintApprovalState")
      .mockResolvedValue(undefined);
    jest.spyOn(service as any, "logActivity").mockResolvedValue(undefined);
    jest
      .spyOn(service as any, "deleteDueRemindersForComplaint")
      .mockResolvedValue(undefined);
    jest
      .spyOn(service as any, "sendStatusUpdateNotifications")
      .mockResolvedValue(undefined);

    await service.update(
      issue.id,
      { status: ComplaintStatus.COMPLETED },
      {
        id: 44,
        role: UserRole.USER,
        department: null,
      } as User,
    );

    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        status: ComplaintStatus.COMPLETED,
        completed_date: expect.any(Date),
      }),
    );
  });

  it("completes an issue and records its completion date", async () => {
    const issue = {
      id: 8,
      status: ComplaintStatus.IN_PROGRESS,
      workflow_type: ComplaintWorkflowType.STANDARD,
      completed_date: null,
    } as Complaint;
    const save = jest.fn(async (record: Complaint) => record);
    const service = new ComplaintsService(
      { save } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    jest.spyOn(service, "findOne").mockResolvedValue(issue);
    jest
      .spyOn(service as any, "deleteDueRemindersForComplaint")
      .mockResolvedValue(undefined);
    jest.spyOn(service as any, "logActivity").mockResolvedValue(undefined);
    jest
      .spyOn(service as any, "sendStatusUpdateNotifications")
      .mockResolvedValue(undefined);

    await service.complete(8, {
      id: 44,
      role: UserRole.USER,
      department: null,
    } as User);

    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 8,
        status: ComplaintStatus.COMPLETED,
        completed_date: expect.any(Date),
      }),
    );
  });
});

describe("ComplaintsService.trackTicketByCode", () => {
  const makeService = (findOne: jest.Mock) =>
    new ComplaintsService(
      { findOne } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

  it("normalizes the code and returns only public tracking fields", async () => {
    const ticket = {
      ticket_tracking_code: "TKT-ABCDEF2345",
      title: "Repair request",
      status: "in_progress",
      priority: "high",
      created_at: new Date("2026-01-01T00:00:00.000Z"),
      updated_at: new Date("2026-01-02T00:00:00.000Z"),
    };
    const findOne = jest.fn().mockResolvedValue(ticket);
    const service = makeService(findOne);

    const result = await service.trackTicketByCode(
      "  tkt-abcdef2345 ",
    );

    expect(findOne).toHaveBeenCalledWith({
      where: {
        ticket_tracking_code: ticket.ticket_tracking_code,
        type: ComplaintKind.ISSUE,
      },
      select: [
        "ticket_tracking_code",
        "title",
        "status",
        "priority",
        "created_at",
        "updated_at",
      ],
    });
    expect(result).toEqual({ record_type: "ticket", ...ticket });
  });

  it("rejects unknown tracking codes", async () => {
    const service = makeService(jest.fn().mockResolvedValue(null));

    await expect(service.trackTicketByCode("TKT-UNKNOWN")).rejects.toThrow(
      "Ticket not found for this tracking code",
    );
  });
});

describe("ComplaintsService.findAll issue status counts", () => {
  it("returns grouped status totals for issue searches", async () => {
    const makeQueryBuilder = (rows: Array<{ status: string; count: string }> = []) => {
      const builder = {
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
        getRawMany: jest.fn().mockResolvedValue(rows),
      };
      return builder;
    };
    const listQuery = makeQueryBuilder();
    const countQuery = makeQueryBuilder();
    const statusCountQuery = makeQueryBuilder([
      { status: "open", count: "3" },
      { status: "completed", count: "2" },
    ]);
    const createQueryBuilder = jest
      .fn()
      .mockReturnValueOnce(listQuery)
      .mockReturnValueOnce(countQuery)
      .mockReturnValueOnce(statusCountQuery);
    const service = new ComplaintsService(
      { createQueryBuilder } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { parseTeamFilter: jest.fn().mockReturnValue(null) } as never,
      {} as never,
    );

    const result = await service.findAll(
      {
        pagination: { page: 1, pageSize: 20 },
        filters: { type: ComplaintKind.ISSUE },
      },
      undefined,
    );

    expect(result.statusCounts).toEqual({ open: 3, completed: 2 });
    expect(statusCountQuery.andWhere).toHaveBeenCalledWith(
      "complaint.type = :issueKind",
      { issueKind: ComplaintKind.ISSUE },
    );
  });
});
