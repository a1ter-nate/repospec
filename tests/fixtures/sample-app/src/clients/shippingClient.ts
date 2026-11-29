const SHIPPING_URL = process.env.SHIPPING_URL ?? "http://localhost:4000";

export async function notifyShipping(orderId: string): Promise<void> {
  await fetch(`${SHIPPING_URL}/shipments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ orderId }),
  });
}
