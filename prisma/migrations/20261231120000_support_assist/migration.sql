-- AlterTable
ALTER TABLE "Ticket" ADD COLUMN     "lastMessage" TEXT;

-- CreateTable
CREATE TABLE "ReplyTemplate" (
    "key" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "variants" TEXT[],
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReplyTemplate_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "PolicyRule" (
    "code" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "tags" TEXT[],
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PolicyRule_pkey" PRIMARY KEY ("code")
);
