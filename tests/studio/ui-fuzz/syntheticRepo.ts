import fs from "node:fs";
import path from "node:path";

const FILES: Record<string, string> = {
  "package.json": JSON.stringify(
    {
      name: "acme-shop",
      version: "1.0.0",
      type: "module",
      workspaces: ["packages/*"],
      dependencies: { express: "^4.19.0", pg: "^8.11.0" },
      devDependencies: { vitest: "^1.0.0" },
    },
    null,
    2,
  ),
  ".env.example": "DATABASE_URL=postgres://localhost/shop\nPAYMENTS_API_KEY=\n",
  ".github/workflows/ci.yml":
    "name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm test\n",
  "packages/api/package.json": JSON.stringify({ name: "@acme/api", version: "1.0.0", dependencies: { "@acme/core": "1.0.0" } }),
  "packages/api/src/server.ts": [
    'import express from "express";',
    'import { createOrder, cancelOrder, listOrders } from "../../core/src/orders/orderService.ts";',
    "const app = express();",
    'app.get("/orders", async (_req, res) => { res.json(await listOrders()); });',
    'app.post("/orders", async (req, res) => { res.json(await createOrder(req.body.customerId, req.body.total)); });',
    'app.post("/orders/:id/cancel", async (req, res) => { res.json(await cancelOrder(req.params.id)); });',
    "app.listen(Number(process.env.PORT ?? 3000));",
    "",
  ].join("\n"),
  "packages/core/package.json": JSON.stringify({ name: "@acme/core", version: "1.0.0" }),
  "packages/core/src/db.ts": [
    'import pg from "pg";',
    "export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });",
    "",
  ].join("\n"),
  "packages/core/src/orders/orderRepo.ts": [
    'import { pool } from "../db.ts";',
    "export async function insertOrder(customerId: string, total: number) {",
    '  const r = await pool.query("INSERT INTO orders (customer_id, total, status) VALUES ($1, $2, \'pending\') RETURNING id", [customerId, total]);',
    "  return r.rows[0];",
    "}",
    "export async function setOrderStatus(id: string, status: string) {",
    '  await pool.query("UPDATE orders SET status = $2 WHERE id = $1", [id, status]);',
    "}",
    "export async function selectOrders() {",
    '  return (await pool.query("SELECT id, status FROM orders")).rows;',
    "}",
    "",
  ].join("\n"),
  "packages/core/src/orders/orderService.ts": [
    'import { insertOrder, selectOrders, setOrderStatus } from "./orderRepo.ts";',
    'import { chargeCard } from "../payments/paymentsClient.ts";',
    'export type OrderStatus = "pending" | "paid" | "cancelled";',
    "export async function createOrder(customerId: string, total: number) {",
    "  const order = await insertOrder(customerId, total);",
    "  await chargeCard(customerId, total);",
    '  await setOrderStatus(order.id, "paid");',
    "  return order;",
    "}",
    "export async function cancelOrder(id: string) {",
    '  await setOrderStatus(id, "cancelled");',
    "  return { id };",
    "}",
    "export async function listOrders() {",
    "  return selectOrders();",
    "}",
    "",
  ].join("\n"),
  "packages/core/src/payments/paymentsClient.ts": [
    "export async function chargeCard(customerId: string, amount: number) {",
    '  const res = await fetch("https://payments.example.com/v1/charges", {',
    '    method: "POST",',
    '    headers: { Authorization: "Bearer " + process.env.PAYMENTS_API_KEY },',
    "    body: JSON.stringify({ customerId, amount }),",
    "  });",
    "  return res.json();",
    "}",
    "",
  ].join("\n"),
  "packages/core/src/orders/orderService.test.ts": [
    'import { describe, it, expect } from "vitest";',
    'import { listOrders } from "./orderService.ts";',
    'describe("orders", () => { it("lists", async () => { expect(typeof listOrders).toBe("function"); }); });',
    "",
  ].join("\n"),
};

export function writeSyntheticRepo(dir: string): string {
  for (const [rel, body] of Object.entries(FILES)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, "utf8");
  }
  return dir;
}
