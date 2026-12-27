import { Body, Controller, Get, Param, Patch, Post, UploadedFile, UseGuards, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { UserRole } from "@prisma/client";
import { CurrentUser } from "../common/current-user.decorator";
import type { AuthenticatedUser } from "../common/authenticated-request";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { Roles } from "../common/roles.decorator";
import { RolesGuard } from "../common/roles.guard";
import { SINGLE_FILE_UPLOAD_OPTIONS } from "../common/upload-policy";
import { UpdateEmailAccountDto } from "./email-account.dto";
import { EmailsService } from "./emails.service";

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller("emails")
export class EmailsController {
  constructor(private readonly emails: EmailsService) {}

  @Roles(UserRole.admin, UserRole.operator, UserRole.viewer)
  @Get()
  list() {
    return this.emails.list();
  }

  @Roles(UserRole.admin)
  @Patch(":id")
  update(@Param("id") id: string, @Body() body: UpdateEmailAccountDto, @CurrentUser() user: AuthenticatedUser) {
    return this.emails.update(id, body, user.sub);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("import")
  @UseInterceptors(FileInterceptor("file", SINGLE_FILE_UPLOAD_OPTIONS))
  import(@UploadedFile() file: Express.Multer.File, @CurrentUser() user: AuthenticatedUser) {
    return this.emails.importFile(file, user.sub);
  }
}
