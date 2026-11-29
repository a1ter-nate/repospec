export interface Order {
  readonly id: string;
  readonly sku: string;
  readonly quantity: number;
}

const orders = new Map<string, Order>();

export async function findOrder(id: string): Promise<Order | undefined> {
  return orders.get(id);
}

export async function insertOrder(input: { sku: string; quantity: number }): Promise<Order> {
  const order: Order = { id: String(orders.size + 1), ...input };
  orders.set(order.id, order);
  return order;
}
