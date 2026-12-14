import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { CookieOptions, Request, Response } from 'express';
import { AuthService } from '../auth/auth.service';
import { ChatJwtGuard } from './guards/chat-jwt.guard';

interface ChatLoginBody {
  email: string;
  password: string;
  rememberMe?: boolean;
}

interface AuthenticatedChatRequest extends Request {
  user?: {
    id?: string | number;
    email?: string;
    role?: string;
    department?: string;
  };
}

@Controller('chat/session')
export class ChatSessionController {
  constructor(
    private readonly authService: AuthService,
    private readonly jwtService: JwtService,
  ) {}

  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() body: ChatLoginBody,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const user = await this.authService.validateUser(body.email, body.password);
    const rememberMe = body.rememberMe === true;
    const result = await this.authService.login(user);
    const token = await this.jwtService.signAsync(
      {
        id: user.id,
        email: user.email,
        role: user.role,
        department: user.department,
      },
      { expiresIn: rememberMe ? '365d' : '24h' },
    );

    response.cookie('jwt', token, this.getJwtCookieOptions(rememberMe, request));
    return {
      message: 'Login successful',
      user: result.user,
      permissions: result.permissions,
    };
  }

  @Post('handoff')
  @HttpCode(HttpStatus.OK)
  async handoff(
    @Body() body: { token?: string },
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const token = String(body?.token || '').trim();
    if (!token) {
      throw new BadRequestException('Token is required');
    }

    const user = await this.authService.validateToken(token);
    const result = await this.authService.login(user);
    response.cookie('jwt', result.token, this.getJwtCookieOptions(false, request));

    return {
      success: true,
      message: 'Chat session established',
      user: result.user,
      permissions: result.permissions,
    };
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  logout(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const cookieOptions = this.getJwtCookieOptions(false, request);
    delete cookieOptions.maxAge;
    response.clearCookie('jwt', cookieOptions);
    return { message: 'Logged out successfully' };
  }

  @Get('me')
  @UseGuards(ChatJwtGuard)
  getSession(@Req() request: AuthenticatedChatRequest) {
    const user = request.user;
    return {
      user: {
        id: user?.id,
        email: user?.email,
        role: user?.role,
        department: user?.department,
      },
    };
  }

  private getJwtCookieOptions(
    rememberMe = false,
    request?: Request,
  ): CookieOptions {
    const forwardedProto = request?.headers['x-forwarded-proto'];
    const requestIsSecure =
      request?.secure ||
      (typeof forwardedProto === 'string' &&
        forwardedProto.split(',')[0].trim().toLowerCase() === 'https');
    const secure = process.env.NODE_ENV === 'production' || requestIsSecure;

    return {
      httpOnly: true,
      secure,
      sameSite: (secure ? 'none' : 'lax') as 'none' | 'lax',
      maxAge: (rememberMe ? 365 : 1) * 24 * 60 * 60 * 1000,
      path: '/',
    };
  }
}
