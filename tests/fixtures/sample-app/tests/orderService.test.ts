import { expect, test } from "bun:test";
import { getOrder } from "../src/services/orderService.ts";

test("unknown orders are undefined", async () => {
  expect(await getOrder("missing")).toBeUndefined();
});
