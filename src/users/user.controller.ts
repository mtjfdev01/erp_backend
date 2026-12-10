import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  UseGuards,
  Query,
  BadRequestException,
  Req,
} from "@nestjs/common";
import { UsersService } from "./users.service";
import { UserPerformanceService } from "./user-performance.service";
import { JwtGuard } from "../auth/jwt.guard";
import { CurrentUser } from "../auth/current-user.decorator";
import { User, Department } from "./user.entity";
import { CreateUserDto } from "./dto/create-user.dto";
import { UpdateUserWithPermissionsDto } from "./dto/update-user-with-permissions.dto";
import { ChangePasswordDto } from "./dto/change-password.dto";
import { ChangePasswordByAdminDto } from "./dto/change-password-by-admin.dto";
import { ResetPasswordDto } from "./dto/reset-password.dto";
import { SetNewPasswordDto } from "./dto/set-new-password.dto";
import { PermissionsGuard } from "../permissions/guards/permissions.guard";
import { RequiredPermissions } from "../permissions/decorators/require-permission.decorator";

@Controller("users")
@UseGuards(JwtGuard, PermissionsGuard)
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly userPerformanceService: UserPerformanceService,
  ) {}

  private parseUserIdOrThrow(id: string): number {
    const parsedId = Number(id);
    if (!Number.isInteger(parsedId) || parsedId <= 0) {
      throw new BadRequestException("Invalid user id");
    }
    return parsedId;
  }

  @Post()
  @RequiredPermissions(["users.create", "super_admin"])
  async create(
    @Body() createUserDto: CreateUserDto,
    @CurrentUser() user: User,
  ) {
    return this.usersService.createFromDto(createUserDto, user);
  }

  @Get()
  @RequiredPermissions([
    // Core User Management & Admin permissions
    "users.list_view",
    "read_only_user_manager",
    "read_only_super_admin",
    "super_admin",
    // Task Management & ChatTask permissions:
    // Allows authenticated team members and managers to fetch the colleague directory
    // for task assignments, resolver lookups, and starting direct/group chats.
    // Sensitive operations (create, update, delete, reveal password) remain strictly guarded.
    "tasking.tasks.list_view",
    "tasking.tasks.view",
    "user",
    "manager",
  ])
  async findAll(
    @Query("page") page: string = "1",
    @Query("pageSize") pageSize: string = "10",
    @Query("sortField") sortField: string = "created_at",
    @Query("sortOrder") sortOrder: string = "DESC",
    @Query("search") search: string = "",
    @Query("department") department: string = "",
    @Query("role") role: string = "",
    @Query("isActive") isActive: string = "",
  ) {
    return this.usersService.findAll({
      page: parseInt(page, 10),
      pageSize: parseInt(pageSize, 10),
      sortField,
      sortOrder: sortOrder.toUpperCase() as "ASC" | "DESC",
      search,
      department,
      role,
      isActive: isActive ? isActive === "true" : undefined,
    });
  }

  @Get("lookup")
  @UseGuards(JwtGuard)
  async lookup(
    @Query("active") activeOnly?: string,
    @Query("activeOnly") activeOnlyParam?: string,
    @Query("department") department?: string,
    @Query("search") search?: string,
    @Query("limit") limit?: string,
  ) {
    const rows = await this.usersService.getUserListForDropdown({
      activeOnly: activeOnly === "true" || activeOnlyParam === "true",
      department: department || undefined,
      search: search || undefined,
    });
    let data = (rows || []).map((r: any) => ({
      value: String(r.id),
      label:
        r.full_name ||
        `${r.first_name || ""} ${r.last_name || ""}`.trim() ||
        r.email ||
        `User #${r.id}`,
    }));
    if (limit) data = data.slice(0, Math.max(1, parseInt(limit, 10) || 200));
    return { success: true, message: "Lookup retrieved successfully", data };
  }

  @Get("options")
  @UseGuards(JwtGuard)
  async getUserOptions(
    @Query("active") activeOnly?: string,
    @Query("department") department?: string,
    @Query("search") search?: string,
  ) {
    return this.usersService.getUserListForDropdown({
      activeOnly: activeOnly === "true",
      department: department || undefined,
      search: search || undefined,
    });
  }

  @Get("team-filter-options")
  @UseGuards(JwtGuard)
  async getTeamFilterOptions(
    @Req() req: any,
    @Query("search") search?: string,
  ) {
    const userId = req?.user?.id;
    if (!userId) {
      return {
        me: null,
        direct_reports: [],
        entire_team: [],
        has_direct_reports: false,
        has_team: false,
      };
    }
    return this.usersService.getTeamFilterOptions(Number(userId), search);
  }

  /** Manager view: Me + paginated direct-report performance cards. */
  @Get("my-team/performance-cards")
  @UseGuards(JwtGuard)
  async getMyTeamPerformanceCards(
    @CurrentUser() user: User,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
    @Query("search") search?: string,
  ) {
    const data = await this.userPerformanceService.getManagerTeamCards(user, {
      page: page ? parseInt(page, 10) : 1,
      pageSize: pageSize ? parseInt(pageSize, 10) : 10,
      search: search || "",
    });
    return { success: true, data };
  }

  @Get("by-ids")
  @UseGuards(JwtGuard)
  async getUsersByIds(@Query("ids") ids: string | string[]) {
    const rawValues = Array.isArray(ids) ? ids : ids ? [ids] : [];
    const parsedIds = rawValues
      .map((v) => Number(v))
      .filter((n) => Number.isInteger(n) && n > 0);

    if (parsedIds.length === 0) {
      return [];
    }

    return this.usersService.findByIds(parsedIds);
  }

  @Get("department/:department")
  @RequiredPermissions([
    "users.list_view",
    "read_only_user_manager",
    "read_only_super_admin",
    "super_admin",
  ])
  async getUsersByDepartment(
    @Param("department") department: string,
    @Query("page") page: string = "1",
    @Query("pageSize") pageSize: string = "10",
  ) {
    // Validate department parameter
    const validDepartments = Object.values(Department);
    if (!validDepartments.includes(department as Department)) {
      throw new BadRequestException(
        `Invalid department. Must be one of: ${validDepartments.join(", ")}`,
      );
    }

    const pageNum = parseInt(page, 10);
    const pageSizeNum = parseInt(pageSize, 10);

    if (
      isNaN(pageNum) ||
      isNaN(pageSizeNum) ||
      pageNum < 1 ||
      pageSizeNum < 1
    ) {
      throw new BadRequestException(
        "Page and pageSize must be valid positive numbers",
      );
    }

    return this.usersService.getUsersByDepartment(
      department as Department,
      pageNum,
      pageSizeNum,
    );
  }

  @Get(":id/performance-dashboard")
  async getPerformanceDashboard(
    @Param("id") id: string,
    @CurrentUser() user: User,
  ) {
    const data = await this.userPerformanceService.getPerformanceDashboard(
      this.parseUserIdOrThrow(id),
      user,
    );
    return { success: true, data };
  }

  @Get(":id/reveal-password")
  @RequiredPermissions(["super_admin", "read_only_super_admin", "users.update"])
  async revealPassword(
    @Param("id") id: string,
    @CurrentUser() currentUser: User,
  ) {
    const data = await this.usersService.revealUserPassword(
      this.parseUserIdOrThrow(id),
      currentUser?.id ?? null,
    );
    return {
      success: true,
      message: "Password revealed",
      data,
    };
  }

  @Get(":id/audit-history")
  @RequiredPermissions([
    "users.view",
    "users.update",
    "read_only_user_manager",
    "read_only_super_admin",
    "super_admin",
  ])
  async auditHistory(
    @Param("id") id: string,
    @Query("page") page: string = "1",
    @Query("pageSize") pageSize: string = "50",
  ) {
    const result = await this.usersService.getAuditHistory(
      this.parseUserIdOrThrow(id),
      parseInt(page, 10) || 1,
      parseInt(pageSize, 10) || 50,
    );
    return {
      success: true,
      message: "User update history retrieved",
      ...result,
    };
  }

  @Get(":id")
  @RequiredPermissions([
    "users.view",
    "read_only_user_manager",
    "read_only_super_admin",
    "super_admin",
  ])
  async findOne(@Param("id") id: string) {
    return this.usersService.findOneForView(this.parseUserIdOrThrow(id));
  }

  @Patch(":id")
  @RequiredPermissions(["users.update", "super_admin"])
  async update(
    @Param("id") id: string,
    @Body() updateDto: UpdateUserWithPermissionsDto,
    @CurrentUser() user: User,
  ) {
    return this.usersService.update(
      this.parseUserIdOrThrow(id),
      updateDto,
      user,
    );
  }

  @Delete(":id")
  @RequiredPermissions(["users.delete", "super_admin"])
  async remove(@Param("id") id: string, @CurrentUser() user: User) {
    return this.usersService.remove(this.parseUserIdOrThrow(id), user);
  }

  // Password change endpoint (user changes their own password)
  @Post("change-password")
  @RequiredPermissions(["users.update", "super_admin"])
  async changePassword(
    @Body() changePasswordDto: ChangePasswordDto,
    @CurrentUser() user: User,
  ) {
    return this.usersService.changePassword(
      user.id,
      changePasswordDto.currentPassword,
      changePasswordDto.newPassword,
    );
  }

  // Admin changes another user's password
  @Post(":id/change-password")
  @RequiredPermissions(["users.update", "super_admin"])
  async changePasswordByAdmin(
    @Param("id") id: string,
    @Body() changePasswordDto: ChangePasswordByAdminDto,
    @CurrentUser() currentUser: User,
  ) {
    return this.usersService.changePasswordByAdmin(
      currentUser,
      this.parseUserIdOrThrow(id),
      changePasswordDto.newPassword,
    );
  }

  // // Dedicated Permission Management Endpoints
  // @Get(':id/permissions')
  // @RequiredPermissions(['users.view_permissions', 'super_admin'])
  // async getUserPermissions(@Param('id') id: string) {
  //   return this.usersService.getUserPermissions(+id);
  // }

  // @Patch(':id/permissions')
  // @RequiredPermissions(['users.update_permissions', 'super_admin'])
  // async updateUserPermissions(
  //   @Param('id') id: string,
  //   @Body() permissions: Record<string, any>,
  //   @CurrentUser() currentUser: User
  // ) {
  //   return this.usersService.updateUserPermissions(+id, permissions, currentUser);
  // }

  // @Post(':id/permissions/template')
  // @RequiredPermissions(['users.update_permissions', 'super_admin'])
  // async applyPermissionTemplate(
  //   @Param('id') id: string,
  //   @Body() body: { template: string },
  //   @CurrentUser() currentUser: User
  // ) {
  //   return this.usersService.applyPermissionTemplate(+id, body.template, currentUser);
  // }

  // // Password change endpoint
  // @Post('change-password')
  // @RequiredPermissions(['users.update', 'super_admin'])
  // async changePassword(
  //   @Body() changePasswordDto: ChangePasswordDto,
  //   @CurrentUser() user: User
  // ) {
  //   return this.usersService.changePassword(user.id, changePasswordDto);
  // }

  // // Password reset request endpoint (no auth required)
  // @Post('reset-password')
  // @UseGuards() // No guards for password reset
  // async resetPassword(@Body() resetPasswordDto: ResetPasswordDto) {
  //   return this.usersService.resetPassword(resetPasswordDto);
  // }

  // // Set new password after reset (no auth required)
  // @Post('set-new-password')
  // @UseGuards() // No guards for setting new password
  // async setNewPassword(@Body() setNewPasswordDto: SetNewPasswordDto) {
  //   return this.usersService.setNewPassword(setNewPasswordDto);
  // }
}
