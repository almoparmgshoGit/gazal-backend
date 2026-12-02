import { Body, Controller, HttpCode, Ip, Post } from '@nestjs/common';
import { CurrentUser, Public } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import type { AuthUser } from './auth-user.js';
import {
  adminLoginSchema,
  changePasswordSchema,
  googleSignInSchema,
  phoneRegisterSchema,
  phoneStartSchema,
  phoneVerifySchema,
  loginSchema,
  otpLoginSchema,
  refreshSchema,
  registerSchema,
  requestOtpSchema,
  resetPasswordSchema,
  verifyOtpSchema,
  type ChangePassword,
  type Login,
  type PhoneRegister,
  type PhoneVerify,
  type Register,
  type RequestOtp,
  type ResetPassword,
  type VerifyOtp,
} from './auth.schemas.js';
import { AuthService } from './auth.service.js';
import { PhoneAuthService } from './phone-auth.service.js';
import { OtpService } from './otp.service.js';

const strict = { default: { limit: 5, ttl: 60_000 } };

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly otp: OtpService,
    private readonly phoneAuth: PhoneAuthService,
  ) {}

  // ───────── The app: phone + SMS code, Google ─────────

  /** Sends a sign-in/sign-up code. Always 202 with the same body (no account enumeration). */
  @Public()
  @Post('phone/start')
  @HttpCode(202)
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  phoneStart(@Body({ schema: phoneStartSchema }) body: { phone: string }, @Ip() ip: string) {
    return this.otp.request(body.phone, 'auth', ip);
  }

  /** `authenticated` (tokens) for an existing account, or `registration_required` with a one-time ticket. */
  @Public()
  @Post('phone/verify')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  phoneVerify(@Body({ schema: phoneVerifySchema }) body: PhoneVerify, @Ip() ip: string) {
    return this.phoneAuth.verifyPhone(body, ip);
  }

  @Public()
  @Post('phone/register')
  @Throttle(strict)
  phoneRegister(@Body({ schema: phoneRegisterSchema }) body: PhoneRegister, @Ip() ip: string) {
    return this.phoneAuth.registerWithPhone(body, ip);
  }

  /** Google ID token from native sign-in: `authenticated`, or `phone_required` with a link token. */
  @Public()
  @Post('google')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  google(@Body({ schema: googleSignInSchema }) body: { idToken: string }, @Ip() ip: string) {
    return this.phoneAuth.signInWithGoogle(body.idToken, ip);
  }

  /** The dashboard's sign-in: admins only. */
  @Public()
  @Post('admin/login')
  @HttpCode(200)
  @Throttle(strict)
  adminLogin(@Body({ schema: adminLoginSchema }) body: Login, @Ip() ip: string) {
    return this.phoneAuth.adminLogin(body, ip);
  }

  /** Always 202 with the same body: says nothing about whether the phone has an account. */
  @Public()
  @Post('otp/request')
  @HttpCode(202)
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  requestOtp(@Body({ schema: requestOtpSchema }) body: RequestOtp, @Ip() ip: string) {
    return this.otp.request(body.phone, body.purpose, ip);
  }

  @Public()
  @Post('otp/verify')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  verifyOtp(@Body({ schema: verifyOtpSchema }) body: VerifyOtp) {
    return this.otp.verify(body.phone, body.purpose, body.code);
  }

  @Public()
  @Post('register')
  @Throttle(strict)
  register(@Body({ schema: registerSchema }) body: Register, @Ip() ip: string) {
    return this.auth.register(body, ip);
  }

  @Public()
  @Post('login')
  @HttpCode(200)
  @Throttle(strict)
  login(@Body({ schema: loginSchema }) body: Login, @Ip() ip: string) {
    return this.auth.login(body, ip);
  }

  @Public()
  @Post('login/otp')
  @HttpCode(200)
  @Throttle(strict)
  loginWithOtp(@Body({ schema: otpLoginSchema }) body: { verificationToken: string }, @Ip() ip: string) {
    return this.auth.loginWithOtp(body.verificationToken, ip);
  }

  @Public()
  @Post('password/reset')
  @HttpCode(204)
  @Throttle(strict)
  async resetPassword(@Body({ schema: resetPasswordSchema }) body: ResetPassword, @Ip() ip: string) {
    await this.auth.resetPassword(body, ip);
  }

  @Post('password/change')
  @HttpCode(200)
  @Can.Anyone()
  @Throttle(strict)
  changePassword(
    @CurrentUser() user: AuthUser,
    @Body({ schema: changePasswordSchema }) body: ChangePassword,
    @Ip() ip: string,
  ) {
    return this.auth.changePassword(user.id, body, ip);
  }

  /** Rotates the refresh token; a reused (stolen) one revokes its whole family. */
  @Public()
  @Post('refresh')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  refresh(@Body({ schema: refreshSchema }) body: { refreshToken: string }) {
    return this.auth.refresh(body.refreshToken);
  }

  @Public()
  @Post('logout')
  @HttpCode(204)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async logout(@Body({ schema: refreshSchema }) body: { refreshToken: string }) {
    await this.auth.logout(body.refreshToken);
  }

  @Post('logout-all')
  @HttpCode(204)
  @Can.Anyone()
  async logoutAll(@CurrentUser() user: AuthUser, @Ip() ip: string) {
    await this.auth.logoutEverywhere(user.id, ip);
  }
}
