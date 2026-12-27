ALTER TABLE "ProxyPool"
ADD COLUMN "perUseCostUsd" DECIMAL(12, 6),
ADD COLUMN "perUseSafeMaximumUsd" DECIMAL(12, 6);

UPDATE "ProxyPool"
SET "perUseCostUsd" = 0,
    "perUseSafeMaximumUsd" = 0
WHERE "costModel" = 'free';

ALTER TABLE "ProxyPool"
ADD CONSTRAINT "ProxyPool_per_use_tariff_check"
CHECK (
  (
    "costModel" = 'free'
    AND "perUseCostUsd" = 0
    AND "perUseSafeMaximumUsd" = 0
  )
  OR
  (
    "costModel" IS DISTINCT FROM 'free'
    AND (
      ("perUseCostUsd" IS NULL AND "perUseSafeMaximumUsd" IS NULL)
      OR
      (
        "perUseCostUsd" > 0
        AND "perUseCostUsd" <= 100
        AND "perUseSafeMaximumUsd" >= "perUseCostUsd"
        AND "perUseSafeMaximumUsd" <= 100
      )
    )
  )
);
