-- WhatsApp is not a support channel: existing conversations become web chat, then the value goes.
-- Postgres cannot drop an enum value, so the type is rebuilt.
UPDATE "Ticket" SET "channel" = 'CHAT' WHERE "channel" = 'WHATSAPP';

ALTER TYPE "Channel" RENAME TO "Channel_old";
CREATE TYPE "Channel" AS ENUM ('EMAIL', 'CHAT', 'INSTAGRAM', 'FACEBOOK');
ALTER TABLE "Ticket" ALTER COLUMN "channel" TYPE "Channel" USING ("channel"::text::"Channel");
DROP TYPE "Channel_old";
