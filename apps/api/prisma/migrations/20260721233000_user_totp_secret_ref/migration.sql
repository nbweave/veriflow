-- Expand-only TOTP secret indirection. The legacy plaintext column remains
-- nullable during the compatibility window; new application writes populate
-- this reference and clear the plaintext value.
ALTER TABLE "User" ADD COLUMN "totpSecretRef" TEXT;

CREATE UNIQUE INDEX "User_totpSecretRef_key" ON "User"("totpSecretRef");
