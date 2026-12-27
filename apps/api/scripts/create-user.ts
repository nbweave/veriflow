import { randomBytes } from "node:crypto";
import { closeSync, openSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { PrismaClient, UserRole } from "@prisma/client";
import { hash } from "bcryptjs";
import { generateSecret } from "speakeasy";
import { provisionUserTotpSecret } from "../src/common/secret-store";

const prisma = new PrismaClient();

const email = requireEnv("NEW_USER_EMAIL").toLowerCase().trim();
const role = parseRole(process.env.NEW_USER_ROLE?.trim() || "operator");
const totpEnabled = role === UserRole.admin || process.env.NEW_USER_TOTP_ENABLED === "true";
const issuer = process.env.TOTP_ISSUER?.trim() || "VeriFlow";
const credentialsFile = process.env.NEW_USER_CREDENTIALS_FILE?.trim();
const suppliedPassword = process.env.NEW_USER_PASSWORD?.trim();

if ((!suppliedPassword || totpEnabled) && (!credentialsFile || !isAbsolute(credentialsFile))) {
  throw new Error(
    "NEW_USER_CREDENTIALS_FILE must be an absolute path to a new protected file when credentials are generated"
  );
}

const password = suppliedPassword || readablePassword();

async function main() {
  const credentialsFd = credentialsFile ? openSync(credentialsFile, "wx", 0o600) : null;
  let completed = false;
  const secret = totpEnabled
    ? generateSecret({
        length: 20,
        name: `${issuer}:${email}`,
        issuer
      })
    : null;

  try {
    const totpSecretRef = secret?.base32 ? await provisionUserTotpSecret(email, secret.base32) : null;
    const user = await prisma.user.upsert({
      where: { email },
      update: {
        passwordHash: await hash(password, 12),
        role,
        isActive: true,
        totpSecret: null,
        totpSecretRef,
        totpEnabled
      },
      create: {
        email,
        passwordHash: await hash(password, 12),
        role,
        isActive: true,
        totpSecret: null,
        totpSecretRef,
        totpEnabled
      },
      select: {
        id: true,
        email: true,
        role: true,
        isActive: true,
        totpEnabled: true
      }
    });

    if (credentialsFd !== null) {
      writeFileSync(credentialsFd, JSON.stringify({
        email,
        password,
        totpSecretBase32: secret?.base32 ?? null,
        otpauthUrl: secret?.otpauth_url ?? null,
        createdAt: new Date().toISOString()
      }, null, 2), { encoding: "utf8" });
    }
    completed = true;
    console.log(JSON.stringify({ user, credentialsFile: credentialsFile ?? null }, null, 2));
  } finally {
    if (credentialsFd !== null) closeSync(credentialsFd);
    if (!completed && credentialsFile) rmSync(credentialsFile, { force: true });
  }
}

function parseRole(value: string): UserRole {
  if (value === UserRole.admin || value === UserRole.operator || value === UserRole.viewer) return value;
  throw new Error(`NEW_USER_ROLE must be one of: ${Object.values(UserRole).join(", ")}`);
}

function readablePassword(): string {
  return randomBytes(18).toString("base64url");
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
