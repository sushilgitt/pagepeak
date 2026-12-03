-- CreateTable
CREATE TABLE "ImageBackup" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "mediaId" TEXT NOT NULL,
    "backupFileId" TEXT,
    "backupUrl" TEXT,
    "filename" TEXT NOT NULL,
    "bytesBefore" INTEGER NOT NULL,
    "bytesAfter" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'compressed',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ImageBackup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SpeedTest" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "page" TEXT NOT NULL,
    "strategy" TEXT NOT NULL,
    "score" INTEGER,
    "lcpMs" INTEGER,
    "cls" DOUBLE PRECISION,
    "tbtMs" INTEGER,
    "fcpMs" INTEGER,
    "siMs" INTEGER,
    "field" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SpeedTest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ImageBackup_shopId_mediaId_createdAt_idx" ON "ImageBackup"("shopId", "mediaId", "createdAt");

-- CreateIndex
CREATE INDEX "SpeedTest_shopId_page_strategy_createdAt_idx" ON "SpeedTest"("shopId", "page", "strategy", "createdAt");

-- AddForeignKey
ALTER TABLE "ImageBackup" ADD CONSTRAINT "ImageBackup_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpeedTest" ADD CONSTRAINT "SpeedTest_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE CASCADE ON UPDATE CASCADE;
