import "reflect-metadata";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { BadRequestException, ValidationPipe } from "@nestjs/common";
import { Allow, IsString } from "class-validator";
import { ROUTE_ARGS_METADATA } from "@nestjs/common/constants";
import { RouteParamtypes } from "@nestjs/common/enums/route-paramtypes.enum";
import * as shared from "@veriflow/shared";
import { PlatformPlacementFulfillmentWorkerController } from "./platform-placement-fulfillment-worker.controller";
import { PlatformFulfillmentEmailVerificationService } from "./platform-fulfillment-email-verification.service";

/**
 * POST worker/placement-fulfillments/:workRef/admit (VERIFLOW-EMAIL-CONFIRMATION-20261024; design 4.2 "Admission
 * entry"; LEAD DECISIONS D12). Synthetic values only: the link is a fixture string that no host serves.
 */

const ARTIFACT_REF = "0123456789abcdef01234567";
const VALUE = "https://site.test/verify?token=synthetic-fixture-link";

function admitBody(extra: Record<string, unknown> = {}) {
  return { workerId: "worker-fixture", selectedActionId: "magic-link-fixture", pageState: { schemaVersion: "structured-page-state/v1" }, verificationArtifactRef: ARTIFACT_REF, verificationValue: VALUE, ...extra };
}

function controllerWith(admit: ReturnType<typeof vi.fn>) {
  const unused = {} as never;
  return new PlatformPlacementFulfillmentWorkerController(unused, { admit } as never, unused, unused, unused, unused);
}

/** The production pipe, exactly as apps/api/src/main.ts:33-39 installs it globally. */
function productionPipe() {
  return new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
}

/** The @Body() parameter of the admit handler: its index, its own pipes and its reflected metatype. */
function admitBodyParameter() {
  const args = Reflect.getMetadata(ROUTE_ARGS_METADATA, PlatformPlacementFulfillmentWorkerController, "admit") as Record<string, { index: number; pipes: unknown[] }>;
  const bodyKeys = Object.keys(args).filter((key) => key.startsWith(`${RouteParamtypes.BODY}:`));
  expect(bodyKeys).toHaveLength(1);
  const { index, pipes } = args[bodyKeys[0]!]!;
  const paramTypes = Reflect.getMetadata("design:paramtypes", PlatformPlacementFulfillmentWorkerController.prototype, "admit") as unknown[];
  return { index, pipes, metatype: paramTypes[index] };
}

/** What the API build (tsc -p apps/api/tsconfig.json) emits as the admit handler's design:paramtypes. */
function productionCompilerAdmitParamTypes() {
  const configPath = resolve(__dirname, "../../tsconfig.json");
  const { config } = ts.readConfigFile(configPath, ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config, ts.sys, dirname(configPath));
  expect(options.experimentalDecorators).toBe(true);
  expect(options.emitDecoratorMetadata).toBe(true);
  const source = readFileSync(resolve(__dirname, "platform-placement-fulfillment-worker.controller.ts"), "utf8");
  const output = ts.transpileModule(source, { compilerOptions: options, fileName: "platform-placement-fulfillment-worker.controller.ts" }).outputText;
  const block = /__decorate\(\[\s*\(0, common_1\.Post\)\(":workRef\/admit"\)[\s\S]*?\], PlatformPlacementFulfillmentWorkerController\.prototype, "admit", null\);/u.exec(output);
  expect(block).not.toBeNull();
  return /__metadata\("design:paramtypes", \[([^\]]*)\]\)/u.exec(block![0])?.[1] ?? null;
}

describe("worker admit endpoint (VERIFLOW-EMAIL-CONFIRMATION-20261024)", () => {
  it("forwards the verification artifact ref and the transient value to the authority by name, and nothing else from the body", async () => {
    const admit = vi.fn(async (_request: unknown) => ({ mutationIntentRef: "intent-fixture" }));
    const controller = controllerWith(admit);

    await expect(controller.admit("work-fixture", admitBody({ unexpected: "never-forwarded" }) as never)).resolves.toEqual({ mutationIntentRef: "intent-fixture" });

    expect(admit).toHaveBeenCalledOnce();
    expect(admit.mock.calls[0]![0]).toStrictEqual({
      workRef: "work-fixture", workerId: "worker-fixture", selectedActionId: "magic-link-fixture", pageState: { schemaVersion: "structured-page-state/v1" },
      verificationArtifactRef: ARTIFACT_REF, verificationValue: VALUE,
    });
  });

  it("forwards a body without the two fields exactly as before, so every other operation is unchanged", async () => {
    const admit = vi.fn(async (_request: unknown) => ({ mutationIntentRef: "intent-fixture" }));
    const { verificationArtifactRef: _ref, verificationValue: _value, ...legacy } = admitBody();

    await controllerWith(admit).admit("work-fixture", legacy as never);

    expect(admit.mock.calls[0]![0]).toEqual({ workRef: "work-fixture", workerId: "worker-fixture", selectedActionId: "magic-link-fixture", pageState: { schemaVersion: "structured-page-state/v1" } });
  });

  describe("the production ValidationPipe on the admit body (D12)", () => {
    it("keeps the admit body a plain type: the reflected metatype is Object, the production compiler emits Object, the handler has no own pipe, and the request type is not a runtime class", () => {
      const { index, pipes, metatype } = admitBodyParameter();
      expect(index).toBe(1);
      expect(pipes).toEqual([]);
      expect(metatype).toBe(Object);
      expect(productionCompilerAdmitParamTypes()).toBe("String, Object");
      expect(Object.keys(shared)).not.toContain("FulfillmentMutationAdmitRequest");
    });

    it("passes both new fields through the production pipe neither stripped nor refused", async () => {
      const { metatype } = admitBodyParameter();
      const body = admitBody();

      const piped = await productionPipe().transform(body, { type: "body", metatype: metatype as never, data: undefined });

      expect(piped).toStrictEqual(body);
      expect(piped).toMatchObject({ verificationArtifactRef: ARTIFACT_REF, verificationValue: VALUE });
    });

    it("negative control: the same pipe refuses both fields if the body became a class DTO declaring only the base fields", async () => {
      class BaseFieldsAdmitDto {
        @IsString() workerId!: string;
        @IsString() selectedActionId!: string;
        @Allow() pageState!: unknown;
      }
      const { verificationArtifactRef: _ref, verificationValue: _value, ...legacy } = admitBody();
      await expect(productionPipe().transform(legacy, { type: "body", metatype: BaseFieldsAdmitDto, data: undefined })).resolves.toMatchObject(legacy);
      const error = await productionPipe().transform(admitBody(), { type: "body", metatype: BaseFieldsAdmitDto, data: undefined }).then(() => undefined, (caught: unknown) => caught);

      expect(error).toBeInstanceOf(BadRequestException);
      const messages = JSON.stringify((error as BadRequestException).getResponse());
      expect(messages).toContain("property verificationArtifactRef should not exist");
      expect(messages).toContain("property verificationValue should not exist");
      expect(messages).not.toContain(VALUE);
    });
  });
});

/**
 * POST worker/placement-fulfillments/:workRef/verification-artifact (wave 5b, LEAD DECISIONS 14 "Route signal (P3R)").
 * The worker picks its confirmation-effect rule from the answer's route, so the controller must hand the service's
 * answer over as is: the server's route, unchanged, beside the shapes it admits. Synthetic values only.
 */
describe("worker verification-artifact endpoint carries the server's route (wave 5b P3R)", () => {
  function routedController(route: "CANDIDATE" | "KNOWN", artifact: { kind: "url"; url: string; artifactId: string } | { kind: "otp"; otp: string; artifactId: string }) {
    const fulfillments = {
      verificationResourceContext: vi.fn(async () => ({
        runId: "run-fixture", fulfillmentRef: "fulfillment-fixture", executionOperationHash: "b".repeat(64), brokerReservationId: "broker-fixture",
        reservationLifecycleId: "lifecycle-fixture", siteId: "site-fixture", mailboxId: "mailbox-fixture", recipient: "fixture@mail.test",
        since: new Date("2026-10-25T10:00:00.000Z"), allowedHosts: ["site.test"], pageState: {}, domain: "site.test",
        reservationUsableUntil: new Date(Date.now() + 3_600_000), route, admittedShapes: route === "KNOWN" ? ["MAGIC_LINK", "OTP"] : ["MAGIC_LINK"],
      })),
      recordVerificationArtifactIssued: vi.fn(async () => ({ recorded: true })),
    };
    const broker = { restoreMailboxReservation: vi.fn(async () => undefined), waitForVerification: vi.fn(async () => artifact) };
    const service = new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker as never);
    const wait = vi.spyOn(service, "wait");
    const unused = {} as never;
    return { wait, controller: new PlatformPlacementFulfillmentWorkerController(unused, unused, unused, unused, unused, service) };
  }

  it.each([
    ["CANDIDATE", { kind: "url" as const, url: VALUE, artifactId: ARTIFACT_REF }, { kind: "URL", artifactId: ARTIFACT_REF, url: VALUE, admittedShapes: ["MAGIC_LINK"], route: "CANDIDATE" }],
    ["KNOWN", { kind: "url" as const, url: VALUE, artifactId: ARTIFACT_REF }, { kind: "URL", artifactId: ARTIFACT_REF, url: VALUE, admittedShapes: ["MAGIC_LINK", "OTP"], route: "KNOWN" }],
    ["KNOWN", { kind: "otp" as const, otp: "482913", artifactId: ARTIFACT_REF }, { kind: "OTP", artifactId: ARTIFACT_REF, otp: "482913", admittedShapes: ["MAGIC_LINK", "OTP"], route: "KNOWN" }],
  ] as const)("answers the %s route unchanged to the worker", async (route, artifact, expected) => {
    const { wait, controller } = routedController(route, artifact);

    const answer = await controller.verificationArtifact("work-fixture", { workerId: "worker-fixture", timeoutMs: 5_000 });

    expect(wait).toHaveBeenCalledExactlyOnceWith({ workRef: "work-fixture", workerId: "worker-fixture", timeoutMs: 5_000 });
    // The very object the service answered, not a reshaped copy; and its JSON (what the worker parses) states the route.
    expect(answer).toBe(await wait.mock.results[0]!.value);
    expect(JSON.parse(JSON.stringify(answer))).toStrictEqual(expected);
  });
});
