import { fulfillPayment } from "../src/mikrotik/fulfillPayment.js";

export async function flutter_webhook(req, res) {
  const db = req.db;
  console.log("Received flutterwave webhook");
  // 1. Verify signature — Flutterwave sends the secret hash you set in the dashboard
  //    as a plain string in the 'verif-hash' header (no HMAC needed)
  const signature = req.headers["verif-hash"];
  if (!signature || signature !== process.env.FLW_SECRET_HASH) {
    req.log.error("Invalid Flutterwave webhook signature");
    return res.status(401).send("Invalid signature");
  }

  // 2. Acknowledge immediately — Flutterwave retries if we don't respond quickly
  res.status(200).send("OK");

  const event = req.body;

  console.log(event);

  if (process.env.NODE_ENV == "production") {
    // v3 bank transfer webhook: status and tx_ref are inside event.data
    const data = event.data || {};

    if (
      event["event.type"] === "BANK_TRANSFER_TRANSACTION" &&
      data.status === "successful"
    ) {
      const txRef = data.tx_ref;
      const amountPaid = Number(data.amount || 0);

      if (!txRef) {
        req.log.error("Webhook: missing tx_ref in event.data");
        return;
      }

      try {
        const paymentRes = await db.query(
          `
                SELECT u.* FROM payments p
                JOIN users u ON u.id = p.user_id
                WHERE p.virtual_account_reference = $1 AND p.status = 'pending'
                LIMIT 1
            `,
          [txRef]
        );

        const user = paymentRes.rows[0];

        if (user) {
          await fulfillPayment(db, user, amountPaid);
        } else {
          req.log.warn(
            { txRef },
            "Webhook: no pending payment found for txRef"
          );
        }
      } catch (error) {
        req.log.error({ error }, "Webhook Fulfillment Error");
      }
    }
  } else {
    // v3 bank transfer webhook: flat payload, event type in "event.type" key
    if (
      event["event.type"] === "BANK_TRANSFER_TRANSACTION" &&
      event.status === "successful"
    ) {
      const txRef = event.txRef;
      const amountPaid = Number(event.amount || 0);

      try {
        const paymentRes = await db.query(
          `
                SELECT u.* FROM payments p
                JOIN users u ON u.id = p.user_id
                WHERE p.virtual_account_reference = $1 AND p.status = 'pending'
                LIMIT 1
            `,
          [txRef]
        );

        const user = paymentRes.rows[0];

        if (user) {
          await fulfillPayment(db, user, amountPaid);
        } else {
          req.log.warn(
            { txRef },
            "Webhook: no pending payment found for txRef"
          );
        }
      } catch (error) {
        req.log.error({ error }, "Webhook Fulfillment Error");
      }
    }
  }
}
