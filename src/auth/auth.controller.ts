import {
  BadRequestException,
  Controller,
  Post,
  Body,
  HttpCode,
  HttpStatus,
  Res,
  Get,
  UseGuards,
  Req,
  Inject,
  forwardRef,
  ForbiddenException,
} from "@nestjs/common";
import { Response, Request } from "express";
import { AuthService } from "./auth.service";
import { JwtGuard } from "./jwt.guard";
import { UsersService } from "../users/users.service";
import { ResetPasswordDto } from "../users/dto/reset-password.dto";
import { SoftwareAppsService } from "../software_apps/software-apps.service";

interface LoginDto {
  email: string;
  password: string;
}

@Controller("auth")
export class AuthController {
  constructor(
    private authService: AuthService,
    private usersService: UsersService,
    @Inject(forwardRef(() => SoftwareAppsService))
    private softwareAppsService: SoftwareAppsService,
  ) {}

  @Post("login")
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() loginDto: LoginDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    console.log("Login attempt for:", loginDto.email);

    const user = await this.authService.validateUser(
      loginDto.email,
      loginDto.password,
    );

    const result = await this.authService.login(user);
    console.log("Login successful, setting cookies...");

    // Set JWT in HTTP-only cookie (no domain sharing - separate cookies per domain)
    const jwtCookieOptions = {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production", // true for HTTPS, false for HTTP
      sameSite: (process.env.NODE_ENV === "production" ? "none" : "lax") as
        | "none"
        | "lax", // 'none' for cross-origin HTTPS
      maxAge: 24 * 60 * 60 * 1000, // 24 hours
      path: "/",
      // No domain set = cookie only works for the exact domain that set it
    };

    console.log("Setting JWT cookie with options:", jwtCookieOptions);
    response.cookie("jwt", result.token, jwtCookieOptions);

    console.log("Returning response with user data and permissions");
    return {
      message: "Login successful",
      token: result.token, // Include token for WebSocket connection
      user: result.user, // Include user data in response
      permissions: result.permissions, // Include permissions in response
    };
  }

  /** Public: email a temporary password if the account exists. */
  @Post("forgot-password")
  @HttpCode(HttpStatus.OK)
  async forgotPassword(@Body() body: ResetPasswordDto) {
    return this.usersService.forgotPassword(body.email);
  }

  @Post("logout")
  @HttpCode(HttpStatus.OK)
  async logout(@Res({ passthrough: true }) response: Response) {
    console.log("Logout request received, clearing cookies...");

    // Clear JWT cookie (no domain sharing - separate cookies per domain)
    const cookieOptions = {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production", // true for HTTPS, false for HTTP
      sameSite: (process.env.NODE_ENV === "production" ? "none" : "lax") as
        | "none"
        | "lax", // 'none' for cross-origin HTTPS
      path: "/",
      // No domain set = cookie only works for the exact domain that set it
    };
    response.clearCookie("jwt", cookieOptions);

    console.log("Cookies cleared");
    return { message: "Logged out successfully" };
  }

  /**
   * Cross-PWA shell swap: accept an existing JWT from ChatTask/DMS,
   * set httpOnly cookie for this API origin, return session payload.
   * Optional app_key enforces central software assignment (pilot SSO).
   * Omit app_key to preserve legacy ChatTask↔DMS handoff during rollout.
   */
  @Post("shell-handoff")
  @HttpCode(HttpStatus.OK)
  async shellHandoff(
    @Body() body: { token?: string; app_key?: string },
    @Res({ passthrough: true }) response: Response,
  ) {
    const token = String(body?.token || "").trim();
    if (!token) {
      throw new BadRequestException("Token is required");
    }

    const user = await this.authService.validateToken(token);

    const appKey = String(body?.app_key || "").trim();
    if (appKey) {
      try {
        await this.softwareAppsService.assertLaunchAccess(user.id, appKey);
      } catch (err: any) {
        throw new ForbiddenException(
          err?.message || "Software assignment required for handoff",
        );
      }
    }

    const result = await this.authService.login(user);

    const jwtCookieOptions = {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: (process.env.NODE_ENV === "production" ? "none" : "lax") as
        | "none"
        | "lax",
      maxAge: 24 * 60 * 60 * 1000,
      path: "/",
    };
    response.cookie("jwt", result.token, jwtCookieOptions);

    return {
      success: true,
      message: "Shell session established",
      token: result.token,
      user: result.user,
      permissions: result.permissions,
    };
  }

  @Get("me")
  @UseGuards(JwtGuard)
  async getProfile(@Req() request: Request) {
    console.log("Profile request received, cookies:", request.cookies);
    const token = request.cookies?.jwt;
    const user = await this.authService.validateToken(token);

    // Extract permissions from the user relation
    const permissions = user.permissions?.permissions || {};

    const geographic = this.authService.getGeographicContextForUser(user);
    const geographicScope =
      await this.authService.getGeographicScopeSummaryForUser(user);

    return {
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        department: user.department,
        first_name: user.first_name,
        last_name: user.last_name,
        phone: user.phone,
        dob: user.dob,
        address: user.address,
        cnic: user.cnic,
        gender: user.gender,
        joining_date: user.joining_date,
        emergency_contact: user.emergency_contact,
        blood_group: user.blood_group,
        ...geographic,
        geographic_scope: geographicScope,
      },
      permissions,
    };
  }
}
