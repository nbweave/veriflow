import { Body, Controller, Delete, Get, Param, Patch, Post, UploadedFile, UseGuards, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { UserRole } from "@prisma/client";
import { CurrentUser } from "../common/current-user.decorator";
import type { AuthenticatedUser } from "../common/authenticated-request";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { Roles } from "../common/roles.decorator";
import { RolesGuard } from "../common/roles.guard";
import { SINGLE_FILE_UPLOAD_OPTIONS } from "../common/upload-policy";
import { AssignProxyPoolDto, CreateProxyPoolDto, UpdateProxyPoolDto } from "./proxy-admin.dto";
import { ProxiesService } from "./proxies.service";

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller("proxies")
export class ProxiesController {
  constructor(private readonly proxies: ProxiesService) {}

  @Roles(UserRole.admin, UserRole.operator, UserRole.viewer)
  @Get()
  list() {
    return this.proxies.list();
  }

  @Roles(UserRole.admin, UserRole.operator, UserRole.viewer)
  @Get("pools")
  listPools() {
    return this.proxies.listPools();
  }

  @Roles(UserRole.admin)
  @Post("pools")
  createPool(@Body() body: CreateProxyPoolDto, @CurrentUser() user: AuthenticatedUser) {
    return this.proxies.createPool(body, user.sub);
  }

  @Roles(UserRole.admin)
  @Patch("pools/:id")
  updatePool(@Param("id") id: string, @Body() body: UpdateProxyPoolDto, @CurrentUser() user: AuthenticatedUser) {
    return this.proxies.updatePool(id, body, user.sub);
  }

  @Roles(UserRole.admin)
  @Delete("pools/:id")
  deletePool(@Param("id") id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.proxies.deletePool(id, user.sub);
  }

  @Roles(UserRole.admin)
  @Patch(":id/pool")
  assignPool(@Param("id") id: string, @Body() body: AssignProxyPoolDto, @CurrentUser() user: AuthenticatedUser) {
    return this.proxies.assignPool(id, body, user.sub);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("import")
  @UseInterceptors(FileInterceptor("file", SINGLE_FILE_UPLOAD_OPTIONS))
  import(@UploadedFile() file: Express.Multer.File, @CurrentUser() user: AuthenticatedUser) {
    return this.proxies.importFile(file, user.sub);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("check-all")
  checkAll(@CurrentUser() user: AuthenticatedUser) {
    return this.proxies.checkAll(user.sub);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":id/check")
  check(@Param("id") id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.proxies.check(id, user.sub);
  }
}
