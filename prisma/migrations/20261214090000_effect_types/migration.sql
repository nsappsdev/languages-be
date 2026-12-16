BEGIN;

CREATE TABLE "EffectType" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL
);

CREATE UNIQUE INDEX "EffectType_nameKey_key" ON "EffectType"("nameKey");

INSERT INTO "EffectType" ("id", "name", "nameKey") VALUES
    ('heartbeat', 'Heartbeat', 'heartbeat'),
    ('color_change', 'Color Change', 'color change');

COMMIT;
