import { Router } from "express";
import { createOrder, getOrder } from "../services/orderService.ts";

export const ordersRouter = Router();

ordersRouter.get("/:id", (req, res, next) => {
  getOrder(req.params.id)
    .then((order) => {
      if (!order) {
        res.status(404).json({ error: "not found" });
        return;
      }
      res.json(order);
    })
    .catch(next);
});

ordersRouter.post("/", (req, res, next) => {
  createOrder(req.body.sku, Number(req.body.quantity))
    .then((order) => res.status(201).json(order))
    .catch(next);
});
