import { FirestoreLedger } from "./firestore.js";
import { createHash, createPrivateKey, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { MOBILE_TOPIC } from "../hub/push/gateway-protocol.js";
import { createPushSender, pushConfigSchema } from "../hub/push/providers.js";
import { createMobilePushServer } from "./service.js";

// The service runs independently of the desktop Host. Read secrets from
// read-only mounts. There is no user, conversation or Bot database here.
async function main() {
  const ledger = new FirestoreLedger(process.env.PUSH_PROJECT ?? "");
  const config = pushConfigSchema.parse({
    apns: {
      teamId: process.env.PUSH_TEAM_ID,
      keyId: process.env.PUSH_KEY_ID,
      keyFile: "/secrets/apple/key.p8",
      topic: MOBILE_TOPIC,
      sandbox: false,
    },
  });
  const key = await readFile("/secrets/tickets/key");
  // A broken mount must fail the revision before it gets traffic.
  if (createHash("sha256").update(key).digest("hex") !== process.env.PUSH_TICKET_KEY_SHA256) throw new Error("invalid_ticket_key");
  const signingKey = createPrivateKey(await readFile(config.apns!.keyFile));
  if (signingKey.asymmetricKeyType !== "ec" || signingKey.asymmetricKeyDetails?.namedCurve !== "prime256v1")
    throw new Error("invalid_apns_key");
  // Require read, create and conditional-update access before accepting any
  // traffic. A short-lived probe cannot be used as a grant or as a counter.
  const probe = randomBytes(32).toString("base64url");
  await ledger.edit([probe], ([row]) => {
    row.until = Date.now() + 300_000;
    row.count = 1;
  });
  await ledger.edit([probe], ([row]) => {
    if (row.count !== 1) throw new Error("push_storage_probe");
    row.count = 2;
  });
  const sender = createPushSender(config);
  const server = createMobilePushServer({
    key,
    ledger,
    verifyPhone: sender.verifyPhone,
    send: sender,
    // Fixed labels only. No request data, URL, device credential or exception.
    onDelivery: (result) => console.info(JSON.stringify({ action: "notify", result })),
  });
  server.listen(
    z.coerce
      .number()
      .int()
      .min(1)
      .max(65535)
      .parse(process.env.PORT ?? "8080"),
    "0.0.0.0"
  );
  process.once("SIGTERM", () => server.close(() => sender.close()));
}
main().catch(() => {
  console.error("push_configuration_invalid");
  process.exitCode = 1;
});
