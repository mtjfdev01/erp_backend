import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { TasksService } from "./tasks.service";
import { Task, TaskPriority, TaskStatus, TaskWorkflowType } from "./entities/task.entity";
import { TaskSubtask } from "./entities/task-subtask.entity";
import { User, UserRole, Department } from "../users/user.entity";

describe("TasksService Subtasking Mechanism", () => {
  let service: Partial<TasksService>;
  let mockTaskRepo: any;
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
    mockTaskSubtaskRepo = {
      create: jest.fn((dto) => ({ ...dto, id: 100 })),
      save: jest.fn((subtask) => Promise.resolve({ ...subtask, id: subtask.id || 100 })),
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
      {} as any,
      {} as any,
      mockActivityRepo,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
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
    jest.spyOn(service as any, "assertTaskMutationAllowed").mockReturnValue(true);
    jest.spyOn(service as any, "deleteDueRemindersForTask").mockResolvedValue(true);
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
          { admin_override: true, reason: "Urgent completion approved by super admin" },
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

      const result = await (service as TasksService).deleteSubtask(10, 71, mockUser);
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

    it("should allow subtask deletion if user is the subtask author", async () => {
      mockTaskSubtaskRepo.findOne.mockResolvedValue({
        id: 81,
        task_id: 10,
        title: "Authored Subtask",
        created_by_id: 2, // Created by User 2
      });
      mockTaskSubtaskRepo.count
        .mockResolvedValueOnce(0) // 0 children
        .mockResolvedValueOnce(0)
        .mockResolvedValueOnce(0);

      const result = await (service as TasksService).deleteSubtask(10, 81, mockAssigneeOnly);
      expect(result.deleted).toBe(true);
      expect(mockTaskSubtaskRepo.delete).toHaveBeenCalledWith(81);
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
        { status: TaskStatus.IN_PROGRESS },
        mockUser, // creator
      );

      expect(result.status).toBe(TaskStatus.IN_PROGRESS);
    });
  });
});
