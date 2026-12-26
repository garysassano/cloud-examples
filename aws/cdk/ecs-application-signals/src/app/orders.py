from typing import TypedDict


class PricingResult(TypedDict):
    order_id: str
    tier: str
    subtotal: float
    discount_rate: float
    final_amount: float


def calculate_discount(order_id: str, amount: float, tier: str) -> PricingResult:
    """Compute tier-based discount; targeted live by Application Signals Dynamic Instrumentation."""
    rates = {
        "standard": 0.0,
        "silver": 0.05,
        "gold": 0.15,
    }
    discount_rate = rates.get(tier, 0.0)
    final_amount = round(amount * (1.0 - discount_rate), 2)
    return {
        "order_id": order_id,
        "tier": tier,
        "subtotal": amount,
        "discount_rate": discount_rate,
        "final_amount": final_amount,
    }
