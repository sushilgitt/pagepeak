-- CreateTable
CREATE TABLE "NotFound" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "referrer" TEXT,
    "hits" INTEGER NOT NULL DEFAULT 1,
    "firstSeen" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeen" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "redirectTo" TEXT,
    "ignored" BOOLEAN NOT NULL DEFAULT false,
    "autoAt" TIMESTAMP(3),

    CONSTRAINT "NotFound_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "NotFound_shopId_lastSeen_idx" ON "NotFound"("shopId", "lastSeen");

-- CreateIndex
CREATE INDEX "NotFound_shopId_autoAt_idx" ON "NotFound"("shopId", "autoAt");

-- CreateIndex
CREATE UNIQUE INDEX "NotFound_shopId_path_key" ON "NotFound"("shopId", "path");

-- AddForeignKey
ALTER TABLE "NotFound" ADD CONSTRAINT "NotFound_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE CASCADE ON UPDATE CASCADE;
