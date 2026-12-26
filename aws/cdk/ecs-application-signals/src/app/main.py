import time

from fastapi import FastAPI, Query
from orders import calculate_discount

app = FastAPI(title="orders-api")


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/orders/slow")
def slow_order() -> dict[str, str | int]:
    time.sleep(0.35)
    return {"status": "slow-ok", "delay_ms": 350}


@app.get("/orders/error")
def error_order() -> dict[str, str]:
    raise RuntimeError("Simulated inventory service timeout")


@app.get("/orders/{order_id}")
def get_order(
    order_id: str,
    amount: float = Query(default=120.0, gt=0),
    tier: str = Query(default="gold"),
) -> dict[str, object]:
    pricing = calculate_discount(order_id=order_id, amount=amount, tier=tier)
    return {"status": "priced", "pricing": pricing}
