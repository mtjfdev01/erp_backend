import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { Repository } from "typeorm";
import { User, UserRole, Department } from "../users/user.entity";
import {
  Complaint,
  ComplaintCategory,
  ComplaintKind,
  ComplaintWorkflowStatus,
} from "./entities/complaint.entity";
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: class NotificationsService {},
}));
import { ComplaintCaseService } from "./complaint-case.service";

describe("ComplaintCaseService.updateCase", () => {
  const user = {
    id: 11,
    role: UserRole.USER,
    department: Department.IT,
  } as unknown as User;
  const complaint = {
    id: 45,
    type: ComplaintKind.COMPLAINT,
    complaint_workflow_status: ComplaintWorkflowStatus.SUBMITTED,
    created_by_id: user.id,
    reported_by_id: user.id,
    title: "Existing complaint",
    complaint_category: ComplaintCategory.MISCONDUCT,
    complaint_category_custom: null,
    department: Department.IT,
    nominated_departments: [Department.IT],
    nominated_user_ids: [20],
    hide_complainer_identity: false,
  } as unknown as Complaint;

  const createService = (findOne: jest.Mock) => {
    const complaintRepo = {
      findOne,
      save: jest.fn(async (value: Complaint) => value),
    } as unknown as Repository<Complaint>;
    const activityRepo = {
      create: jest.fn((value: Record<string, unknown>) => value),
      save: jest.fn(async (value: Record<string, unknown>) => value),
    };
    const investigationLogRepo = {
      create: jest.fn((value: Record<string, unknown>) => value),
      save: jest.fn(async (value: Record<string, unknown>) => value),
    };
    const service = new ComplaintCaseService(
      complaintRepo,
      {} as unknown as Repository<any>,
      {} as unknown as Repository<any>,
      investigationLogRepo as unknown as Repository<any>,
      activityRepo as unknown as Repository<any>,
      { findOne: jest.fn().mockResolvedValue(null) } as unknown as Repository<User>,
      {
        getUserPermissions: jest.fn().mockResolvedValue({
          tickets: { complaints_case: { view: true } },
        }),
      } as any,
      { create: jest.fn() } as any,
    );
    jest.spyOn(service, "findOne").mockResolvedValue(complaint);
    return { service, complaintRepo };
  };

  it("updates complaint-form fields and allows clearing the related issue", async () => {
    const findOne = jest.fn().mockResolvedValue(complaint);
    const { service, complaintRepo } = createService(findOne);

    await service.updateCase(
      complaint.id,
      {
        title: "Updated complaint",
        description: "Updated narrative",
        complainer_narrative: "Updated narrative",
        department: Department.HR,
        complaint_category: ComplaintCategory.OTHER,
        complaint_category_custom: "Policy concern",
        related_issue_id: null,
        nominated_departments: [Department.HR],
        nominated_user_ids: [20],
      },
      user,
    );

    expect(complaintRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Updated complaint",
        description: "Updated narrative",
        complainer_narrative: "Updated narrative",
        department: Department.HR,
        complaint_category: ComplaintCategory.OTHER,
        complaint_category_custom: "Policy concern",
        related_issue_id: null,
        nominated_departments: [Department.HR],
        nominated_user_ids: [20],
      }),
    );
  });

  it("rejects a related ticket that is not an issue", async () => {
    const findOne = jest
      .fn()
      .mockResolvedValueOnce(complaint)
      .mockResolvedValueOnce(null);
    const { service, complaintRepo } = createService(findOne);

    await expect(
      service.updateCase(complaint.id, { related_issue_id: 999 }, user),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(complaintRepo.save).not.toHaveBeenCalled();
  });

  it("requires a person involved when creating a complaint", async () => {
    const { service, complaintRepo } = createService(jest.fn());
    jest.spyOn(service as any, "getCasePermissions").mockResolvedValue({
      canCreate: true,
    });

    await expect(
      service.create(
        {
          title: "Complaint without an involved person",
          complaint_category: ComplaintCategory.MISCONDUCT,
          department: Department.IT,
          nominated_departments: [Department.IT],
        } as any,
        user,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(complaintRepo.save).not.toHaveBeenCalled();
  });

  it("does not allow clearing the person involved from a complaint", async () => {
    const { service, complaintRepo } = createService(
      jest.fn().mockResolvedValue(complaint),
    );
    jest.spyOn(service as any, "getCasePermissions").mockResolvedValue({
      canInvestigate: true,
    });
    jest.spyOn(service as any, "assertCanView").mockResolvedValue(undefined);

    await expect(
      service.updateCase(
        complaint.id,
        { accused_person_name: "  " },
        user,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(complaintRepo.save).not.toHaveBeenCalled();
  });

  it("does not allow an assigned investigator to change complaint assignments", async () => {
    const assignedComplaint = {
      ...complaint,
      created_by_id: 22,
      reported_by_id: 22,
      investigator_ids: [user.id],
    } as Complaint;
    const { service, complaintRepo } = createService(
      jest.fn().mockResolvedValue(assignedComplaint),
    );
    jest.spyOn(service as any, "getCasePermissions").mockResolvedValue({
      canManageNominees: true,
    });
    jest.spyOn(service as any, "assertCanView").mockResolvedValue(undefined);

    await expect(
      service.manageNominees(
        assignedComplaint.id,
        { investigator_ids: [] },
        user,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(complaintRepo.save).not.toHaveBeenCalled();
  });

  it("allows an assigned investigator to update complaint status", async () => {
    const assignedComplaint = {
      ...complaint,
      created_by_id: 22,
      reported_by_id: 22,
      investigator_ids: [user.id],
    } as Complaint;
    const { service, complaintRepo } = createService(
      jest.fn().mockResolvedValue(assignedComplaint),
    );
    jest.spyOn(service as any, "getCasePermissions").mockResolvedValue({
      canUpdateStatus: false,
    });
    jest.spyOn(service as any, "assertCanView").mockResolvedValue(undefined);

    await service.updateWorkflowStatus(
      assignedComplaint.id,
      { status: ComplaintWorkflowStatus.INVESTIGATING },
      user,
    );

    expect(complaintRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        complaint_workflow_status: ComplaintWorkflowStatus.INVESTIGATING,
      }),
    );
  });

  it("does not allow a complainant to update complaint status", async () => {
    const { service, complaintRepo } = createService(
      jest.fn().mockResolvedValue(complaint),
    );
    jest.spyOn(service as any, "assertCanView").mockResolvedValue(undefined);

    await expect(
      service.updateWorkflowStatus(
        complaint.id,
        { status: ComplaintWorkflowStatus.INVESTIGATING },
        user,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(complaintRepo.save).not.toHaveBeenCalled();
  });
});

describe("ComplaintCaseService.findOne privacy", () => {
  const viewer = {
    id: 44,
    role: UserRole.USER,
    department: Department.IT,
  } as unknown as User;

  it("hides internal-note activity and investigation details from a complaint viewer", async () => {
    const complaintRecord = {
      id: 45,
      type: ComplaintKind.COMPLAINT,
      complaint_workflow_status: ComplaintWorkflowStatus.SUBMITTED,
      created_by_id: 11,
      reported_by_id: 11,
      hide_complainer_identity: false,
      related_issue_id: null,
      comments: [
        { id: 1, is_internal: false, author: { id: 11 } },
        { id: 2, is_internal: true, author: { id: 11 } },
      ],
      activities: [
        { id: 1, action: "complaint_comment_added", details: { is_internal: false } },
        { id: 2, action: "complaint_comment_added", details: { is_internal: true } },
      ],
    } as unknown as Complaint;
    const complaintRepo = {
      findOne: jest.fn().mockResolvedValue(complaintRecord),
    };
    const investigationLogRepo = {
      find: jest.fn().mockResolvedValue([
        {
          id: 1,
          action: "status_change",
          remarks: "Confidential investigation context",
          metadata: { from: "submitted", to: "under_review" },
          created_at: new Date("2025-01-02T00:00:00.000Z"),
        },
        {
          id: 2,
          action: "narrative_update",
          remarks: "Private narrative updated",
          metadata: null,
          created_at: new Date("2025-01-01T00:00:00.000Z"),
        },
      ]),
    };
    const service = new ComplaintCaseService(
      complaintRepo as unknown as Repository<Complaint>,
      {} as unknown as Repository<any>,
      { find: jest.fn().mockResolvedValue([]) } as unknown as Repository<any>,
      investigationLogRepo as unknown as Repository<any>,
      {} as unknown as Repository<any>,
      { findOne: jest.fn().mockResolvedValue(null) } as unknown as Repository<User>,
      {
        getUserPermissions: jest.fn().mockResolvedValue({
          tickets: { complaints_case: { view: true } },
        }),
      } as any,
      {} as any,
    );

    const result = (await service.findOne(complaintRecord.id, viewer)) as Complaint & {
      activities: Array<{ action: string; details?: Record<string, unknown> }>;
      investigation_logs: Array<Record<string, unknown>>;
    };

    expect(result.comments).toHaveLength(1);
    expect(result.activities).toHaveLength(1);
    expect(result.investigation_logs).toEqual([
      expect.objectContaining({
        id: 1,
        metadata: { status: undefined, to: "under_review" },
      }),
    ]);
    expect(result.investigation_logs[0]).not.toHaveProperty("remarks");
  });

  it("never exposes internal notes to the complainant, even with investigator permission", async () => {
    const complaintRecord = {
      id: 47,
      type: ComplaintKind.COMPLAINT,
      complaint_workflow_status: ComplaintWorkflowStatus.SUBMITTED,
      created_by_id: viewer.id,
      reported_by_id: viewer.id,
      accused_person_name: "Another Person",
      hide_complainer_identity: false,
      related_issue_id: null,
      comments: [
        { id: 1, is_internal: false, content: "Public reply", author: { id: 21 } },
        { id: 2, is_internal: true, content: "Staff-only note", author: { id: 21 } },
      ],
      activities: [],
    } as unknown as Complaint;
    const service = new ComplaintCaseService(
      {
        findOne: jest.fn().mockResolvedValue(complaintRecord),
      } as unknown as Repository<Complaint>,
      {} as unknown as Repository<any>,
      { find: jest.fn().mockResolvedValue([]) } as unknown as Repository<any>,
      { find: jest.fn().mockResolvedValue([]) } as unknown as Repository<any>,
      {} as unknown as Repository<any>,
      { findOne: jest.fn().mockResolvedValue(null) } as unknown as Repository<User>,
      {
        getUserPermissions: jest.fn().mockResolvedValue({
          tickets: {
            complaints_case: { view: true, investigate: true },
          },
        }),
      } as any,
      {} as any,
    );

    const result = await service.findOne(complaintRecord.id, viewer);

    expect(result.comments).toEqual([
      expect.objectContaining({ id: 1, content: "Public reply" }),
    ]);
  });

  it("keeps investigator IDs visible to users who can manage but not view nominees", async () => {
    const complaintRecord = {
      id: 46,
      type: ComplaintKind.COMPLAINT,
      complaint_workflow_status: ComplaintWorkflowStatus.SUBMITTED,
      created_by_id: 11,
      reported_by_id: 11,
      hide_complainer_identity: false,
      related_issue_id: null,
      nominated_departments: [Department.IT],
      nominated_user_ids: [20],
      investigator_ids: [31],
      comments: [],
      activities: [],
    } as unknown as Complaint;
    const service = new ComplaintCaseService(
      {
        findOne: jest.fn().mockResolvedValue(complaintRecord),
      } as unknown as Repository<Complaint>,
      {} as unknown as Repository<any>,
      { find: jest.fn().mockResolvedValue([]) } as unknown as Repository<any>,
      { find: jest.fn().mockResolvedValue([]) } as unknown as Repository<any>,
      {} as unknown as Repository<any>,
      { findOne: jest.fn().mockResolvedValue(null) } as unknown as Repository<User>,
      {} as any,
      {} as any,
    );
    jest.spyOn(service as any, "getCasePermissions").mockResolvedValue({
      canView: true,
      canManageNominees: true,
      canViewNominees: false,
      canInvestigate: false,
    });

    const result = await service.findOne(complaintRecord.id, viewer);

    expect(result.investigator_ids).toEqual([31]);
    expect(result.nominated_departments).toEqual([]);
    expect(result.nominated_user_ids).toEqual([]);
  });
});
