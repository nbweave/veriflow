import { Body, Controller, Get, Post, Req, Res, UseGuards } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Request, Response } from "express";
import { JwtAuthGuard, type AuthenticatedSessionUser } from "../common/jwt-auth.guard";
import { CurrentUser } from "../common/current-user.decorator";
import type { AuthenticatedUser } from "../common/authenticated-request";
import { AuthService } from "./auth.service";
import { LoginDto } from "./login.dto";
import { clearAuthCookies, issueAuthCookies } from "./auth-session-cookie";

@Controller("auth")
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly config: ConfigService
  ) {}

  @Post("login")
  async login(@Body() body: LoginDto, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const result = await this.auth.login(body.email, body.password, body.totpCode, request.ip);
    issueAuthCookies(response, result.accessToken, this.config);
    // Bearer remains available for existing non-browser operational scripts;
    // the web client deliberately ignores it and stores no token in JS state.
    return result;
  }

  @UseGuards(JwtAuthGuard)
  @Get("me")
  me(@CurrentUser() user: AuthenticatedUser) {
    return user;
  }

  @UseGuards(JwtAuthGuard)
  @Post("logout")
  async logout(
    @CurrentUser() user: AuthenticatedSessionUser,
    @Res({ passthrough: true }) response: Response
  ) {
    try {
      return await this.auth.logout(user.jti, user.exp);
    } finally {
      clearAuthCookies(response, this.config);
    }
  }
}
