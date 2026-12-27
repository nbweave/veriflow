import { Module } from "@nestjs/common";
import { CommonModule } from "../common/common.module";
import { PrismaModule } from "../prisma/prisma.module";
import { EmailsController } from "./emails.controller";
import { EmailsService } from "./emails.service";

@Module({
  imports: [PrismaModule, CommonModule],
  controllers: [EmailsController],
  providers: [EmailsService]
})
export class EmailsModule {}
