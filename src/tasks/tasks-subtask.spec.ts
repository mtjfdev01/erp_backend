import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { TasksService } from "./tasks.service";
import {
  Task,
  TaskPriority,
  TaskStatus,
  TaskWorkflowType,
} from "./entities/task.entity";
import { User, UserRole, Department } from "../users/user.entity";

describe("TasksService Subtasking Mechanism", () => {
  let service: Partial<TasksService>;
  let mockTaskRepo: any;
  let mockAttachmentRepo: any;
  let mockDueReminderRepo: any;
  let mockTaskSubtaskRepo: any;
  let mockActivityRepo: any;

  const mockUser: User = {
    id: 1,
    role: UserRole.USER,
    department: Department.STORE,
    email: "user@test.com",
  } as any;

  const mockAdmin: User = {
    id: 99,
    role: UserRole.SUPER_ADMIN,
    department: Department.STORE,
    email: "admin@test.com",
  } as any;

  const mockTask: Task = {
    id: 10,
    title: "Root Task",
    status: TaskStatus.IN_PROGRESS,
    workflow_type: TaskWorkflowType.STANDARD,
    created_by_id: 1,
    assigned_user_ids: [1],
    subtasks_total_count: 0,
    subtasks_completed_count: 0,
  } as any;

  beforeEach(() => {
    mockTaskRepo = {
      update: jest.fn().mockResolvedValue(true),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    mockAttachmentRepo = {
      findOne: jest.fn(),
      remove: jest.fn().mockResolvedValue(true),
    };
    mockDueReminderRepo = {
      create: jest.fn((reminder) => reminder),
      save: jest.fn((reminder) => Promise.resolve(reminder)),
    };
    mockTaskSubtaskRepo = {
      create: jest.fn((dto) => ({ ...dto, id: 100 })),
      save: jest.fn((subtask) =>
        Promise.resolve({ ...subtask, id: subtask.id || 100 }),
      ),
      findOne: jest.fn(),
      find: jest.fn(),
      count: jest.fn(),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    mockActivityRepo = {
      create: jest.fn((p) => p),
      save: jest.fn().mockResolvedValue(true),
    };

    service = new TasksService(
      mockTaskRepo,
      mockAttachmentRepo,
      {} as any,
      mockActivityRepo,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      mockDueReminderRepo,
      {} as any,
      mockTaskSubtaskRepo,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    jest.spyOn(service as any, "findOne").mockResolvedValue({ ...mockTask });
    jest.spyOn(service as any, "getTaskPermissionsForUser").mockResolvedValue({
      canUpdate: true,
      canDelete: true,
      canComplete: true,
      canView: true,
    });
    jest
      .spyOn(service as any, "assertTaskMutationAllowed")
      .mockReturnValue(true);
    jest
      .spyOn(service as any, "deleteDueRemindersForTask")
      .mockResolvedValue(true);
  });

  describe("Subtask Creation & Max Depth 4", () => {
    it("should allow creating a Level 2 subtask (depth 1 under root task)", async () => {
      mockTaskSubtaskRepo.count
        .mockResolvedValueOnce(1) // total
        .mockResolvedValueOnce(0); // completed

      const subtask = await (service as TasksService).createSubtask(
        10,
        { title: "Direct subtask", priority: TaskPriority.HIGH },
        mockUser,
      );

      expect(subtask.depth).toBe(1);
      expect(subtask.parent_subtask_id).toBeNull();
      expect(mockTaskSubtaskRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ task_id: 10 }),
      );
      expect(mockTaskRepo.update).toHaveBeenCalledWith(10, {
        subtasks_total_count: 1,
        subtasks_completed_count: 0,
      });
    });

    it("should persist MOV points with the parent task ID", async () => {
      mockTaskSubtaskRepo.count
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(0);
      const movItems = ["Signed delivery form", "Photo evidence uploaded"];

      await (service as TasksService).createSubtask(
        10,
        { title: "Subtask with MOV", mov_items: movItems },
        mockUser,
      );

      expect(mockTaskSubtaskRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          task_id: 10,
          mov_items: movItems,
        }),
      );
    });

    it("should allow creating a Level 3 nested subtask (depth 2 under depth 1 parent)", async () => {
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 50,
        task_id: 10,
        depth: 1,
      });
      mockTaskSubtaskRepo.count
        .mockResolvedValueOnce(2)
        .mockResolvedValueOnce(0);

      const subtask = await (service as TasksService).createSubtask(
        10,
        { title: "Level 3 child", parent_subtask_id: 50 },
        mockUser,
      );

      expect(subtask.depth).toBe(2);
      expect(subtask.parent_subtask_id).toBe(50);
    });

    it("should allow creating a Level 4 nested subtask (depth 3 under depth 2 parent)", async () => {
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 51,
        task_id: 10,
        depth: 2,
      });
      mockTaskSubtaskRepo.count
        .mockResolvedValueOnce(3)
        .mockResolvedValueOnce(0);

      const subtask = await (service as TasksService).createSubtask(
        10,
        { title: "Level 4 child", parent_subtask_id: 51 },
        mockUser,
      );

      expect(subtask.depth).toBe(3);
      expect(subtask.parent_subtask_id).toBe(51);
    });

    it("should block creating a Level 5 subtask when parent depth is 3", async () => {
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 52,
        task_id: 10,
        depth: 3,
      });

      await expect(
        (service as TasksService).createSubtask(
          10,
          { title: "Level 5 forbidden child", parent_subtask_id: 52 },
          mockUser,
        ),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe("Parent Completion Restriction", () => {
    it("should block completing parent task if subtasks are incomplete", () => {
      const taskWithIncompleteSubtasks: Task = {
        ...mockTask,
        status: TaskStatus.IN_PROGRESS,
        subtasks_total_count: 3,
        subtasks_completed_count: 1,
      } as any;

      expect(() => {
        (service as TasksService).validateStatusTransition(
          taskWithIncompleteSubtasks,
          TaskStatus.COMPLETED,
          mockUser,
        );
      }).toThrow(BadRequestException);
    });

    it("should block closing parent task if subtasks are incomplete", () => {
      const taskWithIncompleteSubtasks: Task = {
        ...mockTask,
        status: TaskStatus.COMPLETED,
        subtasks_total_count: 2,
        subtasks_completed_count: 1,
      } as any;

      expect(() => {
        (service as TasksService).validateStatusTransition(
          taskWithIncompleteSubtasks,
          TaskStatus.CLOSED,
          mockUser,
        );
      }).toThrow(BadRequestException);
    });

    it("should allow completing parent task if all subtasks are completed", () => {
      const taskAllCompleted: Task = {
        ...mockTask,
        status: TaskStatus.IN_PROGRESS,
        subtasks_total_count: 3,
        subtasks_completed_count: 3,
      } as any;

      expect(() => {
        (service as TasksService).validateStatusTransition(
          taskAllCompleted,
          TaskStatus.COMPLETED,
          mockUser,
        );
      }).not.toThrow();
    });

    it("should allow completing parent task with admin override even if subtasks are incomplete", () => {
      const taskWithIncompleteSubtasks: Task = {
        ...mockTask,
        status: TaskStatus.IN_PROGRESS,
        subtasks_total_count: 3,
        subtasks_completed_count: 1,
      } as any;

      expect(() => {
        (service as TasksService).validateStatusTransition(
          taskWithIncompleteSubtasks,
          TaskStatus.COMPLETED,
          mockAdmin,
          {
            admin_override: true,
            reason: "Urgent completion approved by super admin",
          },
        );
      }).not.toThrow();
    });
  });

  describe("Parent Deletion Restriction", () => {
    it("should block deleting parent task if it contains subtasks", async () => {
      mockTaskSubtaskRepo.count.mockResolvedValue(2);

      await expect(
        (service as TasksService).remove(10, mockAdmin),
      ).rejects.toThrow(BadRequestException);

      expect(mockTaskRepo.delete).not.toHaveBeenCalled();
    });

    it("should allow deleting parent task if it has 0 subtasks", async () => {
      mockTaskSubtaskRepo.count.mockResolvedValue(0);

      const result = await (service as TasksService).remove(10, mockAdmin);
      expect(result.deleted).toBe(true);
      expect(mockTaskRepo.delete).toHaveBeenCalledWith(10);
    });
  });

  describe("Subtask Deletion Restriction", () => {
    it("should block deleting subtask if it has nested children", async () => {
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 70,
        task_id: 10,
        title: "Intermediate Subtask",
      });
      mockTaskSubtaskRepo.count.mockResolvedValue(1); // 1 child subtask

      await expect(
        (service as TasksService).deleteSubtask(10, 70, mockUser),
      ).rejects.toThrow(BadRequestException);

      expect(mockTaskSubtaskRepo.delete).not.toHaveBeenCalled();
    });

    it("should allow deleting subtask if it has 0 nested children", async () => {
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 71,
        task_id: 10,
        title: "Leaf Subtask",
      });
      mockTaskSubtaskRepo.count
        .mockResolvedValueOnce(0) // children count = 0
        .mockResolvedValueOnce(0) // total count
        .mockResolvedValueOnce(0); // completed count

      const result = await (service as TasksService).deleteSubtask(
        10,
        71,
        mockUser,
      );
      expect(result.deleted).toBe(true);
      expect(mockTaskSubtaskRepo.delete).toHaveBeenCalledWith(71);
    });
  });

  describe("Subtask Role & Relationship Permissions", () => {
    const mockAssigneeOnly: User = {
      id: 2,
      role: UserRole.USER,
      department: Department.STORE,
      email: "assignee@test.com",
    } as any;

    const mockUnrelatedUser: User = {
      id: 999,
      role: UserRole.USER,
      department: Department.ACCOUNTS_AND_FINANCE,
      email: "unrelated@test.com",
    } as any;

    it("should reject subtask creation if user is neither creator, admin, nor assignee", async () => {
      await expect(
        (service as TasksService).createSubtask(
          10,
          { title: "Unauthorized subtask" },
          mockUnrelatedUser,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it("should reject subtask deletion if regular assignee did not author it", async () => {
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 80,
        task_id: 10,
        title: "Creator Subtask",
        created_by_id: 1, // Created by User 1
        assigned_user_ids: [2], // Assigned to User 2
      });

      await expect(
        (service as TasksService).deleteSubtask(10, 80, mockAssigneeOnly),
      ).rejects.toThrow(ForbiddenException);

      expect(mockTaskSubtaskRepo.delete).not.toHaveBeenCalled();
    });

    it("should not grant delete permission to the subtask author", async () => {
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 81,
        task_id: 10,
        title: "Authored Subtask",
        created_by_id: 2, // Created by User 2
      });
      (service as any).getTaskPermissionsForUser.mockResolvedValueOnce({
        canUpdate: false,
        canDelete: false,
        canAssign: false,
      });

      await expect(
        (service as TasksService).deleteSubtask(10, 81, mockAssigneeOnly),
      ).rejects.toThrow(ForbiddenException);
      expect(mockTaskSubtaskRepo.delete).not.toHaveBeenCalled();
    });

    it("should reject assignee attempting to change priority or reassign members", async () => {
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 82,
        task_id: 10,
        title: "Subtask 82",
        priority: TaskPriority.LOW,
        created_by_id: 1,
        assigned_user_ids: [2],
      });

      // Attempting to change priority
      await expect(
        (service as TasksService).updateSubtask(
          10,
          82,
          { priority: TaskPriority.CRITICAL },
          mockAssigneeOnly,
        ),
      ).rejects.toThrow(ForbiddenException);

      // Attempting to change assignees
      await expect(
        (service as TasksService).updateSubtask(
          10,
          82,
          { assigned_user_ids: [3, 4] },
          mockAssigneeOnly,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it("should require update permission for the parent creator to edit subtask details", async () => {
      (service as any).getTaskPermissionsForUser.mockResolvedValueOnce({
        canUpdate: false,
        canDelete: false,
        canAssign: false,
      });
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 94,
        task_id: 10,
        title: "Existing title",
        created_by_id: 1,
        assigned_user_ids: [2],
      });

      await expect(
        (service as TasksService).updateSubtask(
          10,
          94,
          { title: "Changed title" },
          mockUser,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it("should allow assignment with assign permission without update permission", async () => {
      const taskManager: User = {
        id: 3,
        role: UserRole.USER,
        department: Department.STORE,
      } as any;
      (service as any).getTaskPermissionsForUser.mockResolvedValueOnce({
        canUpdate: false,
        canDelete: false,
        canAssign: true,
      });
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 95,
        task_id: 10,
        title: "Assignable subtask",
        assigned_user_ids: [2],
      });

      const updated = await (service as TasksService).updateSubtask(
        10,
        95,
        { assigned_user_ids: [3] },
        taskManager,
      );

      expect(updated.assigned_user_ids).toEqual([3]);
    });

    it("should allow an unassigned task editor to assign a subtask", async () => {
      const taskEditor: User = {
        id: 3,
        role: UserRole.USER,
        department: Department.STORE,
      } as any;
      (service as any).getTaskPermissionsForUser.mockResolvedValueOnce({
        canUpdate: true,
        canDelete: false,
        canAssign: false,
      });
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 96,
        task_id: 10,
        title: "Assignable subtask",
        assigned_user_ids: [2],
      });

      const updated = await (service as TasksService).updateSubtask(
        10,
        96,
        { assigned_user_ids: [3] },
        taskEditor,
      );

      expect(updated.assigned_user_ids).toEqual([3]);
    });

    it("should allow assignee to update their progress and status", async () => {
      const existing = {
        id: 83,
        task_id: 10,
        title: "Subtask 83",
        status: TaskStatus.IN_PROGRESS,
        progress: 25,
        created_by_id: 1,
        assigned_user_ids: [2],
      };
      mockTaskSubtaskRepo.findOne.mockResolvedValue({ ...existing });
      mockTaskSubtaskRepo.count
        .mockResolvedValueOnce(0) // incomplete children count
        .mockResolvedValueOnce(1) // total count
        .mockResolvedValueOnce(1); // completed count

      const updated = await (service as TasksService).updateSubtask(
        10,
        83,
        {
          progress: 100,
          status: TaskStatus.COMPLETED,
          last_progress_notes: "Finished work",
        },
        mockAssigneeOnly,
      );

      expect(updated.progress).toBe(100);
      expect(updated.status).toBe(TaskStatus.COMPLETED);
      expect(updated.last_progress_notes).toBe("Finished work");
    });

    it("should reject assignee attempting to formally close a subtask", async () => {
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 84,
        task_id: 10,
        title: "Subtask 84",
        status: TaskStatus.COMPLETED,
        created_by_id: 1, // User 1 is creator
        assigned_user_ids: [2],
      });

      // User 2 (assignee) attempts to CLOSE
      await expect(
        (service as TasksService).updateSubtask(
          10,
          84,
          { status: TaskStatus.CLOSED },
          mockAssigneeOnly,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it("should allow creator to close a completed subtask", async () => {
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 85,
        task_id: 10,
        title: "Subtask 85",
        status: TaskStatus.COMPLETED,
        created_by_id: 1,
        assigned_user_ids: [2],
      });
      mockTaskSubtaskRepo.count
        .mockResolvedValueOnce(0) // incomplete children
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1);

      const result = await (service as TasksService).updateSubtask(
        10,
        85,
        { status: TaskStatus.CLOSED },
        mockUser, // mockUser.id is 1 (task creator)
      );

      expect(result.status).toBe(TaskStatus.CLOSED);
    });

    it("should reject assignee attempting to reopen a completed subtask", async () => {
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 86,
        task_id: 10,
        title: "Subtask 86",
        status: TaskStatus.COMPLETED,
        created_by_id: 1,
        assigned_user_ids: [2],
      });

      await expect(
        (service as TasksService).updateSubtask(
          10,
          86,
          { status: TaskStatus.IN_PROGRESS },
          mockAssigneeOnly,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it("should reject assignee attempting to update progress on a completed subtask", async () => {
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 87,
        task_id: 10,
        title: "Subtask 87",
        status: TaskStatus.COMPLETED,
        created_by_id: 1,
        assigned_user_ids: [2],
      });

      await expect(
        (service as TasksService).updateSubtask(
          10,
          87,
          { progress: 80, last_progress_notes: "Try changing" },
          mockAssigneeOnly,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it("should allow creator to reopen a completed subtask", async () => {
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 88,
        task_id: 10,
        title: "Subtask 88",
        status: TaskStatus.COMPLETED,
        created_by_id: 1,
        assigned_user_ids: [2],
      });
      mockTaskSubtaskRepo.count
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(0);

      const result = await (service as TasksService).updateSubtask(
        10,
        88,
        { status: TaskStatus.IN_PROGRESS, reason: "Reopen for revisions" },
        mockUser, // creator
      );

      expect(result.status).toBe(TaskStatus.IN_PROGRESS);
    });

    it("should allow an assignee to update only MOV completion, not MOV definitions", async () => {
      const existing = {
        id: 89,
        task_id: 10,
        title: "Subtask with MOV",
        status: TaskStatus.IN_PROGRESS,
        progress: 0,
        created_by_id: 1,
        assigned_user_ids: [2],
        mov_items: ["Check document", "Upload photo"],
      };
      mockTaskSubtaskRepo.findOne.mockResolvedValue({ ...existing });

      await expect(
        (service as TasksService).updateSubtask(
          10,
          89,
          { mov_items: ["Changed definition"] },
          mockAssigneeOnly,
        ),
      ).rejects.toThrow(ForbiddenException);

      const updated = await (service as TasksService).updateSubtask(
        10,
        89,
        {
          last_progress_notes: "Completed one item. [indices:0][ownership:0=2]",
        },
        mockAssigneeOnly,
      );

      expect(updated.mov_items).toEqual(existing.mov_items);
      expect(updated.progress).toBe(50);
      expect(updated.last_progress_notes).toContain("[indices:0]");
    });

    it("should reject a parent assignee's work update when the subtask is explicitly assigned to someone else", async () => {
      const parentAssignee: User = {
        id: 3,
        role: UserRole.USER,
        department: Department.STORE,
      } as any;
      jest.spyOn(service as any, "findOne").mockResolvedValueOnce({
        ...mockTask,
        assigned_user_ids: [3],
      });
      (service as any).getTaskPermissionsForUser.mockResolvedValueOnce({
        canUpdate: true,
        canDelete: false,
        canAssign: false,
      });
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 90,
        task_id: 10,
        title: "Explicitly assigned subtask",
        status: TaskStatus.IN_PROGRESS,
        assigned_user_ids: [2],
      });

      await expect(
        (service as TasksService).updateSubtask(
          10,
          90,
          { progress: 50 },
          parentAssignee,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it("should require subtask assignment for the MOV progress endpoint", async () => {
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 92,
        task_id: 10,
        assigned_user_ids: [2],
        mov_items: ["Check document", "Upload photo"],
      });
      jest
        .spyOn(service as any, "findOneSubtask")
        .mockResolvedValue({ id: "subtask-92" });

      const updated = await (service as TasksService).updateProgress(
        "subtask-92",
        {
          progress: 50,
          notes: "Completed one item. [indices:0][ownership:0=2]",
        },
        mockAssigneeOnly,
      );

      expect(mockTaskSubtaskRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          progress: 50,
          last_progress_notes: expect.stringContaining("[indices:0]"),
        }),
      );
      expect(updated).toEqual({ id: "subtask-92" });
    });

    it("should reject MOV progress updates from a user not assigned to the subtask", async () => {
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 93,
        task_id: 10,
        assigned_user_ids: [2],
        mov_items: ["Check document"],
      });

      await expect(
        (service as TasksService).updateProgress(
          "subtask-93",
          {
            progress: 100,
            notes: "Complete: 1 of 1 [indices:0][ownership:0=3]",
          },
          {
            id: 3,
            role: UserRole.USER,
            department: Department.STORE,
          } as any,
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(mockTaskSubtaskRepo.save).not.toHaveBeenCalled();
    });

    it("should only allow configured approvers to approve an approval-workflow subtask", async () => {
      const unlistedApprover: User = {
        id: 4,
        role: UserRole.USER,
        department: Department.STORE,
      } as any;
      (service as any).getTaskPermissionsForUser.mockResolvedValueOnce({
        canUpdate: false,
        canDelete: false,
        canAssign: false,
        canApprove: true,
      });
      jest.spyOn(service as any, "findOne").mockResolvedValueOnce({
        ...mockTask,
        workflow_type: TaskWorkflowType.APPROVAL_REQUIRED,
        approval_required_user_ids: [5],
      });
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 91,
        task_id: 10,
        title: "Approval subtask",
        status: TaskStatus.PENDING_APPROVAL,
        assigned_user_ids: [2],
      });

      await expect(
        (service as TasksService).updateSubtask(
          10,
          91,
          { status: TaskStatus.APPROVED },
          unlistedApprover,
        ),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe("Task Attachment Removal Permissions", () => {
    // Verify removal follows the uploader ID regardless of task role.
    it("allows an assignee to remove their own attachment", async () => {
      const assignee = {
        id: 2,
        role: UserRole.USER,
        department: Department.STORE,
      } as User;
      const task = { ...mockTask, assigned_user_ids: [2] };
      const attachment = {
        id: 20,
        task,
        uploaded_by: { id: 2 },
        file_url: "https://example.test/attachment.pdf",
        file_name: "attachment.pdf",
      };
      jest.spyOn(service as any, "findOne").mockResolvedValue(task);
      mockAttachmentRepo.findOne.mockResolvedValue(attachment);
      jest.spyOn(service as any, "logActivity").mockResolvedValue(undefined);

      await expect(
        (service as TasksService).removeAttachment(10, 20, assignee),
      ).resolves.toEqual({ deleted: true });

      expect(mockAttachmentRepo.remove).toHaveBeenCalledWith(attachment);
    });

    it("rejects a task creator or admin trying to remove another user's attachment", async () => {
      const task = { ...mockTask };
      const attachment = {
        id: 21,
        task,
        uploaded_by: { id: 2 },
        file_url: "https://example.test/attachment.pdf",
        file_name: "attachment.pdf",
      };
      jest.spyOn(service as any, "findOne").mockResolvedValue(task);
      mockAttachmentRepo.findOne.mockResolvedValue(attachment);

      await expect(
        (service as TasksService).removeAttachment(10, 21, mockAdmin),
      ).rejects.toThrow(ForbiddenException);

      expect(mockAttachmentRepo.remove).not.toHaveBeenCalled();
    });
  });

  describe("Task Due Reminder Date Handling", () => {
    it("creates a reminder using the selected date from the task view form", async () => {
      const remindOnDate = new Date(Date.now() + 10 * 86_400_000)
        .toISOString()
        .slice(0, 10);
      const dueDate = new Date(Date.now() + 11 * 86_400_000)
        .toISOString()
        .slice(0, 10);
      const task = {
        ...mockTask,
        due_date: dueDate,
        assigned_user_ids: [mockUser.id],
      };
      jest.spyOn(service as any, "findOne").mockResolvedValue(task);

      await (service as TasksService).createDueReminder(
        task.id,
        { remind_on_date: remindOnDate, remind_at_hour: 10 },
        mockUser,
      );

      expect(mockDueReminderRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          remind_on_date: remindOnDate,
          offset_days: 1,
          remind_at_hour: 10,
        }),
      );
    });

    it("rejects malformed reminder dates instead of throwing a date RangeError", async () => {
      const task = {
        ...mockTask,
        due_date: "2026-12-10",
        assigned_user_ids: [mockUser.id],
      };
      jest.spyOn(service as any, "findOne").mockResolvedValue(task);

      await expect(
        (service as TasksService).createDueReminder(
          task.id,
          { remind_on_date: "not-a-date", remind_at_hour: 10 },
          mockUser,
        ),
      ).rejects.toThrow(BadRequestException);
      expect(mockDueReminderRepo.create).not.toHaveBeenCalled();
    });
  });
});
