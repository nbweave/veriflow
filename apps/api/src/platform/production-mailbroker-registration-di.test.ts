import "reflect-metadata";
import { MODULE_METADATA } from "@nestjs/common/constants";
import { describe, expect, it } from "vitest";
import { PlatformModule } from "./platform.module";
import { ProductionImapActivationBackend } from "./production-imap-activation-backend";
import { ProductionMailBroker } from "./production-mail-broker";
import { FakeMailBroker } from "./platform-mail-broker";
import { PlatformRegistrationMailReservationService, PRODUCTION_REGISTRATION_MAIL_BROKER } from "./platform-registration-mail-reservation.service";

describe("production registration MailBroker DI", () => {
  it("registers only the production backend/broker path and excludes FakeMailBroker", () => {
    const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, PlatformModule) as Array<unknown>;
    expect(providers).toContain(ProductionImapActivationBackend);
    expect(providers).toContain(PlatformRegistrationMailReservationService);
    expect(providers).not.toContain(FakeMailBroker);
    expect(providers).toContainEqual(expect.objectContaining({ provide: PRODUCTION_REGISTRATION_MAIL_BROKER, inject: expect.arrayContaining([ProductionImapActivationBackend]), useFactory: expect.any(Function) }));
  });

  it("creates a ProductionMailBroker from the registered factory", async () => {
    const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, PlatformModule) as Array<any>;
    const provider = providers.find((item) => item?.provide === PRODUCTION_REGISTRATION_MAIL_BROKER);
    const broker = provider.useFactory({ reserve: async () => ({ id: "mailbox-1", recipient: "bound@example.test" }), waitForMagicLink: async () => null, release: async () => undefined, validateRedirect: async () => true }, { site: { findUnique: async () => ({ domain: "directory-fixture-a.example" }) } });
    expect(broker).toBeInstanceOf(ProductionMailBroker);
  });
});
