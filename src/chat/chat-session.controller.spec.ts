import { ChatSessionController } from './chat-session.controller';

describe('ChatSessionController', () => {
  const authService = {
    validateUser: jest.fn(),
    validateToken: jest.fn(),
    login: jest.fn(),
  };
  const jwtService = {
    signAsync: jest.fn().mockResolvedValue('signed-cookie-token'),
  };
  const loginResult = {
    token: 'sensitive-session-token',
    user: { id: '7', email: 'user@example.test' },
    permissions: {},
  };
  let controller: ChatSessionController;
  let response: { cookie: jest.Mock; clearCookie: jest.Mock };
  const secureRequest = {
    secure: false,
    headers: { 'x-forwarded-proto': 'https' },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jwtService.signAsync.mockResolvedValue('signed-cookie-token');
    authService.validateUser.mockResolvedValue({ id: '7' });
    authService.validateToken.mockResolvedValue({ id: '7' });
    authService.login.mockResolvedValue(loginResult);
    response = { cookie: jest.fn(), clearCookie: jest.fn() };
    controller = new ChatSessionController(authService as any, jwtService as any);
  });

  it('sets the session as an HttpOnly cookie without returning the JWT', async () => {
    const body = await controller.login(
      { email: 'user@example.test', password: 'password', rememberMe: true },
      secureRequest as any,
      response as any,
    );

    expect(body).not.toHaveProperty('token');
    expect(response.cookie).toHaveBeenCalledWith(
      'jwt',
      'signed-cookie-token',
      expect.objectContaining({
        httpOnly: true,
        secure: true,
        sameSite: 'none',
        maxAge: 365 * 24 * 60 * 60 * 1000,
      }),
    );
    expect(authService.login).toHaveBeenCalledWith({ id: '7' });
    expect(jwtService.signAsync).toHaveBeenCalledWith(
      expect.objectContaining({ id: '7' }),
      { expiresIn: '365d' },
    );
  });

  it('uses the standard one-day session when remember me is disabled', async () => {
    const body = await controller.login(
      { email: 'user@example.test', password: 'password', rememberMe: false },
      secureRequest as any,
      response as any,
    );

    expect(body).not.toHaveProperty('token');
    expect(response.cookie).toHaveBeenCalledWith(
      'jwt',
      'signed-cookie-token',
      expect.objectContaining({
        secure: true,
        sameSite: 'none',
        maxAge: 24 * 60 * 60 * 1000,
      }),
    );
    expect(jwtService.signAsync).toHaveBeenCalledWith(
      expect.objectContaining({ id: '7' }),
      { expiresIn: '24h' },
    );
  });

  it('exchanges a handoff token for a cookie without returning a JWT', async () => {
    const body = await controller.handoff(
      { token: 'source-token' },
      secureRequest as any,
      response as any,
    );

    expect(body).not.toHaveProperty('token');
    expect(response.cookie).toHaveBeenCalledWith(
      'jwt',
      loginResult.token,
      expect.objectContaining({ httpOnly: true, secure: true, sameSite: 'none' }),
    );
    expect(authService.validateToken).toHaveBeenCalledWith('source-token');
  });

  it('clears the same HttpOnly session cookie on logout', () => {
    controller.logout(secureRequest as any, response as any);

    expect(response.clearCookie).toHaveBeenCalledWith(
      'jwt',
      expect.objectContaining({
        httpOnly: true,
        secure: true,
        sameSite: 'none',
        path: '/',
      }),
    );
  });
});
