import { PrismaClient, UserRole } from "@prisma/client";
import { hash } from "bcryptjs";
import { provisionUserTotpSecret } from "../src/common/secret-store";

const prisma = new PrismaClient();

async function main() {
  const email = process.env.ADMIN_EMAIL?.toLowerCase().trim();
  const password = process.env.ADMIN_PASSWORD;
  const totpSecret = process.env.ADMIN_TOTP_SECRET_BASE32;

  if (!email || !password || !totpSecret) {
    throw new Error("ADMIN_EMAIL, ADMIN_PASSWORD and ADMIN_TOTP_SECRET_BASE32 are required");
  }

  const passwordHash = await hash(password, 12);
  const totpSecretRef = await provisionUserTotpSecret(email, totpSecret);

  await prisma.user.upsert({
    where: { email },
    update: {
      passwordHash,
      role: UserRole.admin,
      isActive: true,
      totpSecret: null,
      totpSecretRef,
      totpEnabled: true
    },
    create: {
      email,
      passwordHash,
      role: UserRole.admin,
      isActive: true,
      totpSecret: null,
      totpSecretRef,
      totpEnabled: true
    }
  });

  console.log(`Seeded admin user ${email}. TOTP material was migrated to the private runtime secret registry.`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
