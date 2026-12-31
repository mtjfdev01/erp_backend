jest.mock("web-push", () => ({}));

import { Complaint } from "./entities/complaint.entity";
import { User, UserRole } from "../users/user.entity";
import { ComplaintsService } from "./complaints.service";

describe("ComplaintsService.findOne ticket-comment privacy", () => {
  const makeService = (task: Complaint) => {
    const queryBuilder = {
      where: jest.fn().mockReturnThis(),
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
      where: { ticket_tracking_code: ticket.ticket_tracking_code },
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
