"""
Comp-access promo codes — a way for the business owner to hand a specific
person (an agronomist, etc.) free access for a month, independent of any
store-level launch offer. Redeeming a code calls RevenueCat's "grant a
promotional entitlement" API, so the result is a real, revocable
RevenueCat entitlement grant that simply expires on its own — not a
self-counted window this app has to track and enforce itself.

Two kinds of endpoint here:
- /promo/redeem — called by the app, authenticated as the redeeming user.
- /promo/admin/* — called by the owner directly (curl/Postman), authenticated
  with a shared secret rather than a user login, since there's no in-app
  admin screen for creating/retiring codes. See PROMO_CODES.md for examples.
"""
from __future__ import annotations

import hmac
import logging
import os
from datetime import datetime, timedelta, timezone

import httpx
from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel

logger = logging.getLogger(__name__)
router = APIRouter()

# Must match PRO_ENTITLEMENT_ID in frontend/src/lib/purchases.ts — that's
# the entitlement the app actually checks to decide whether to show the
# paywall, so granting any other identifier here would silently do nothing.
ENTITLEMENT_ID = "chaser"

REVENUECAT_API_BASE = "https://api.revenuecat.com/v1"

# Read lazily (os.getenv, not os.environ[...]) — see routes/account.py for
# why: a KeyError here at import time would take down every route, not just
# this one's.
SUPABASE_URL = os.getenv("SUPABASE_URL")
SUPABASE_PUBLISHABLE_KEY = os.getenv("SUPABASE_PUBLISHABLE_KEY")


def _service_role_key() -> str:
    key = os.getenv("SUPABASE_SERVICE_ROLE_KEY") or os.getenv("SUPABASE_SERVICE_KEY")
    if not key:
        raise HTTPException(status_code=503, detail="Promo codes are not configured on this server")
    key = "".join(key.split())  # strip a stray newline/space from a pasted key
    if not key:
        raise HTTPException(status_code=503, detail="Promo codes are not configured on this server")
    return key


def _revenuecat_secret_key() -> str:
    key = os.getenv("REVENUECAT_SECRET_API_KEY")
    if not key:
        raise HTTPException(status_code=503, detail="Promo codes are not configured on this server")
    return "".join(key.split())


def _require_admin(secret: str | None) -> None:
    expected = os.getenv("PROMO_ADMIN_SECRET")
    if not expected or not secret or not hmac.compare_digest(secret, expected):
        raise HTTPException(status_code=403, detail="Not authorized")


async def _get_caller(authorization: str) -> dict:
    if not SUPABASE_URL or not SUPABASE_PUBLISHABLE_KEY:
        raise HTTPException(status_code=503, detail="Supabase is not configured on this server")
    async with httpx.AsyncClient(timeout=15) as client:
        r = await client.get(
            f"{SUPABASE_URL}/auth/v1/user",
            headers={"apikey": SUPABASE_PUBLISHABLE_KEY, "Authorization": authorization},
        )
    if r.status_code >= 400:
        raise HTTPException(status_code=401, detail="Not authenticated")
    return r.json()


# ─── Redeem (called by the app) ─────────────────────────────────────────

class RedeemBody(BaseModel):
    code: str


@router.post("/promo/redeem")
async def redeem_promo_code(
    body: RedeemBody,
    authorization: str | None = Header(default=None),
):
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="Missing bearer token")

    caller = await _get_caller(authorization)
    user_id = caller.get("id")
    if not user_id:
        raise HTTPException(status_code=401, detail="Not authenticated")

    code = body.code.strip().upper()
    if not code:
        raise HTTPException(status_code=400, detail="Enter a code")

    service_key = _service_role_key()
    service_headers = {"apikey": service_key, "Authorization": f"Bearer {service_key}"}

    async with httpx.AsyncClient(timeout=15) as client:
        code_r = await client.get(
            f"{SUPABASE_URL}/rest/v1/promo_codes",
            params={"code": f"eq.{code}", "select": "*"},
            headers=service_headers,
        )
        if code_r.status_code >= 400:
            raise HTTPException(status_code=502, detail="Could not check that code — please try again.")
        rows = code_r.json()
        if not rows:
            raise HTTPException(status_code=404, detail="That code isn't valid.")
        promo = rows[0]

        if not promo.get("active"):
            raise HTTPException(status_code=410, detail="That code is no longer active.")
        max_redemptions = promo.get("max_redemptions")
        if max_redemptions is not None and promo.get("redemption_count", 0) >= max_redemptions:
            raise HTTPException(status_code=410, detail="That code has already been fully redeemed.")

        existing_r = await client.get(
            f"{SUPABASE_URL}/rest/v1/promo_code_redemptions",
            params={"code": f"eq.{code}", "user_id": f"eq.{user_id}", "select": "id"},
            headers=service_headers,
        )
        if existing_r.status_code >= 400:
            raise HTTPException(status_code=502, detail="Could not check that code — please try again.")
        if existing_r.json():
            raise HTTPException(status_code=409, detail="You've already redeemed this code.")

        duration_days = promo.get("duration_days") or 30
        end_time_ms = int((datetime.now(timezone.utc) + timedelta(days=duration_days)).timestamp() * 1000)

        rc_key = _revenuecat_secret_key()
        rc_r = await client.post(
            f"{REVENUECAT_API_BASE}/subscribers/{user_id}/entitlements/{ENTITLEMENT_ID}/promotional",
            headers={"Authorization": f"Bearer {rc_key}", "Content-Type": "application/json"},
            json={"end_time_ms": end_time_ms},
        )
        if rc_r.status_code >= 400:
            logger.error("RevenueCat promotional grant failed (%s): %s", rc_r.status_code, rc_r.text)
            raise HTTPException(status_code=502, detail="Couldn't apply that code right now — please try again shortly.")

        # Record the redemption and bump the counter. Not atomic with the
        # grant above, but codes here are handed out by hand in small
        # numbers — a double-counted redemption_count in a rare race is
        # harmless, and the unique (code, user_id) row still blocks the one
        # thing that matters: the same person redeeming twice.
        insert_r = await client.post(
            f"{SUPABASE_URL}/rest/v1/promo_code_redemptions",
            headers={**service_headers, "Prefer": "return=minimal"},
            json={"code": code, "user_id": user_id},
        )
        if insert_r.status_code >= 400:
            logger.error("Failed to record promo redemption for %s/%s: %s", code, user_id, insert_r.text)
        else:
            await client.patch(
                f"{SUPABASE_URL}/rest/v1/promo_codes",
                params={"code": f"eq.{code}"},
                headers={**service_headers, "Prefer": "return=minimal"},
                json={"redemption_count": promo.get("redemption_count", 0) + 1},
            )

    expires = datetime.now(timezone.utc) + timedelta(days=duration_days)
    return {
        "ok": True,
        "expires_at": expires.isoformat(),
        "message": f"Applied — free access until {expires.strftime('%-d %b %Y')}.",
    }


# ─── Admin (called directly by the owner, not the app) ──────────────────

class CreateCodeBody(BaseModel):
    code: str
    duration_days: int = 30
    max_redemptions: int | None = None
    note: str | None = None


@router.post("/promo/admin/codes")
async def create_promo_code(body: CreateCodeBody, x_promo_admin_secret: str | None = Header(default=None)):
    _require_admin(x_promo_admin_secret)
    service_key = _service_role_key()
    service_headers = {"apikey": service_key, "Authorization": f"Bearer {service_key}", "Prefer": "resolution=merge-duplicates,return=representation"}
    payload = {
        "code": body.code.strip().upper(),
        "duration_days": body.duration_days,
        "max_redemptions": body.max_redemptions,
        "note": body.note,
        "active": True,
    }
    async with httpx.AsyncClient(timeout=15) as client:
        r = await client.post(f"{SUPABASE_URL}/rest/v1/promo_codes", headers=service_headers, json=payload)
    if r.status_code >= 400:
        raise HTTPException(status_code=502, detail=r.text)
    return {"ok": True, "code": r.json()}


@router.post("/promo/admin/codes/{code}/deactivate")
async def deactivate_promo_code(code: str, x_promo_admin_secret: str | None = Header(default=None)):
    _require_admin(x_promo_admin_secret)
    service_key = _service_role_key()
    service_headers = {"apikey": service_key, "Authorization": f"Bearer {service_key}", "Prefer": "return=representation"}
    async with httpx.AsyncClient(timeout=15) as client:
        r = await client.patch(
            f"{SUPABASE_URL}/rest/v1/promo_codes",
            params={"code": f"eq.{code.strip().upper()}"},
            headers=service_headers,
            json={"active": False},
        )
    if r.status_code >= 400:
        raise HTTPException(status_code=502, detail=r.text)
    rows = r.json()
    if not rows:
        raise HTTPException(status_code=404, detail="No such code")
    return {"ok": True, "code": rows[0]}


@router.get("/promo/admin/codes")
async def list_promo_codes(x_promo_admin_secret: str | None = Header(default=None)):
    _require_admin(x_promo_admin_secret)
    service_key = _service_role_key()
    service_headers = {"apikey": service_key, "Authorization": f"Bearer {service_key}"}
    async with httpx.AsyncClient(timeout=15) as client:
        r = await client.get(
            f"{SUPABASE_URL}/rest/v1/promo_codes",
            params={"select": "*", "order": "created_at.desc"},
            headers=service_headers,
        )
    if r.status_code >= 400:
        raise HTTPException(status_code=502, detail=r.text)
    return {"codes": r.json()}
