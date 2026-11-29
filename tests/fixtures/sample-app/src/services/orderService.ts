import { notifyShipping } from "../clients/shippingClient.ts";
import { findOrder, insertOrder, type Order } from "../db/orderRepo.ts";

export async function getOrder(id: string): Promise<Order | undefined> {
  return findOrder(id);
}

export async function createOrder(sku: string, quantity: number): Promise<Order> {
  if (quantity <= 0) throw new Error("quantity must be positive");
  const order = await insertOrder({ sku, quantity });
  await notifyShipping(order.id);
  return order;
}
