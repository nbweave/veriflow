import { Module } from "@nestjs/common";
import { CommonModule } from "../common/common.module";
import { PrismaModule } from "../prisma/prisma.module";
import { ProxiesController } from "./proxies.controller";
import { ProxiesService } from "./proxies.service";

@Module({
  imports: [PrismaModule, CommonModule],
  controllers: [ProxiesController],
  providers: [ProxiesService]
})
export class ProxiesModule {}
