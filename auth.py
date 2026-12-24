"""
auth.py

Authentication for the API, backed by Supabase Auth.

The browser signs users up and logs them in directly with Supabase. Supabase
returns a short-lived access token (a JWT). The frontend sends it on every API
call as `Authorization: Bearer <token>`, and `get_current_user` below checks it.
Passwords never reach this server.

How a token is checked:
- Projects with asymmetric signing keys (ES256 / RS256, the Supabase default
  for new projects) are verified locally with the public keys published at
  <SUPABASE_URL>/auth/v1/.well-known/jwks.json. No network call per request
  once the keys are cached.
- Projects still on the legacy shared secret (HS256) are verified with
  SUPABASE_JWT_SECRET when it is set, otherwise by asking Supabase
  (GET /auth/v1/user), which needs SUPABASE_PUBLISHABLE_KEY.

Environment:
    SUPABASE_URL              required, e.g. https://abcd1234.supabase.co
    SUPABASE_PUBLISHABLE_KEY  only for HS256 projects without the JWT secret
    SUPABASE_JWT_SECRET       optional, legacy HS256 projects
    AUTH_DISABLED=1           local development only: every request is
                              treated as one fixed "local-dev" user
"""

import hashlib
import json
import logging
import os
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass

import jwt
from dotenv import load_dotenv
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

load_dotenv()

SUPABASE_URL = os.getenv("SUPABASE_URL", "").strip().rstrip("/")
SUPABASE_PUBLISHABLE_KEY = (
    os.getenv("SUPABASE_PUBLISHABLE_KEY") or os.getenv("SUPABASE_ANON_KEY") or ""
).strip()
SUPABASE_JWT_SECRET = os.getenv("SUPABASE_JWT_SECRET", "").strip()
AUTH_DISABLED = os.getenv("AUTH_DISABLED", "").strip().lower() in {"1", "true", "yes"}

ISSUER = f"{SUPABASE_URL}/auth/v1" if SUPABASE_URL else ""
AUDIENCE = "authenticated"
ASYMMETRIC_ALGORITHMS = ["ES256", "RS256", "EdDSA"]

# Allow a little clock drift between Supabase and this server.
LEEWAY_SECONDS = 30

log = logging.getLogger("auth")

if AUTH_DISABLED:
    log.warning("Login is DISABLED (AUTH_DISABLED=1): everyone shares one user. Never expose this publicly.")
elif SUPABASE_URL:
    log.info("Auth: Supabase (%s)", SUPABASE_URL)
else:
    log.error("Auth: not configured. Set SUPABASE_URL; API calls will return 503.")


@dataclass(frozen=True)
class CurrentUser:
    id: str
    email: str | None = None
    # True for guests (Supabase anonymous sign-ins). They get their own data
    # like everyone else, with smaller limits (see upload.py).
    is_anonymous: bool = False


_bearer = HTTPBearer(auto_error=False)
_jwks_client = None
_jwks_lock = threading.Lock()

# Cache for tokens checked remotely (HS256 fallback): token hash -> (user, expiry)
_remote_cache: dict[str, tuple[CurrentUser, float]] = {}
_REMOTE_CACHE_SECONDS = 60


def _unauthorized(detail: str = "Please log in again.") -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail=detail,
        headers={"WWW-Authenticate": "Bearer"},
    )


def _get_jwks_client() -> jwt.PyJWKClient:
    global _jwks_client
    with _jwks_lock:
        if _jwks_client is None:
            _jwks_client = jwt.PyJWKClient(
                f"{ISSUER}/.well-known/jwks.json",
                cache_keys=True,
                # Supabase caches the JWKS for 10 minutes; match it so key
                # rotation is picked up promptly.
                lifespan=600,
                timeout=10,
            )
        return _jwks_client


def _user_from_claims(claims: dict) -> CurrentUser:
    user_id = claims.get("sub")
    if not user_id:
        raise _unauthorized()
    return CurrentUser(
        id=str(user_id),
        email=claims.get("email") or None,
        is_anonymous=claims.get("is_anonymous") is True,
    )


def _verify_asymmetric(token: str, alg: str) -> CurrentUser:
    try:
        signing_key = _get_jwks_client().get_signing_key_from_jwt(token)
    except jwt.PyJWKClientConnectionError:
        raise HTTPException(status_code=503, detail="Can't reach the login service. Try again shortly.")
    except jwt.PyJWKClientError:
        raise _unauthorized()
    claims = jwt.decode(
        token,
        signing_key.key,
        algorithms=[alg],
        audience=AUDIENCE,
        issuer=ISSUER,
        leeway=LEEWAY_SECONDS,
        options={"require": ["exp", "sub"]},
    )
    return _user_from_claims(claims)


def _verify_hs256_secret(token: str) -> CurrentUser:
    claims = jwt.decode(
        token,
        SUPABASE_JWT_SECRET,
        algorithms=["HS256"],
        audience=AUDIENCE,
        issuer=ISSUER,
        leeway=LEEWAY_SECONDS,
        options={"require": ["exp", "sub"]},
    )
    return _user_from_claims(claims)


def _verify_remote(token: str) -> CurrentUser:
    """Asks Supabase whether the token is valid (legacy HS256 projects)."""
    if not SUPABASE_PUBLISHABLE_KEY:
        raise HTTPException(
            status_code=503,
            detail="Login is not fully configured on the server (SUPABASE_PUBLISHABLE_KEY).",
        )

    key = hashlib.sha256(token.encode()).hexdigest()
    now = time.time()
    cached = _remote_cache.get(key)
    if cached and cached[1] > now:
        return cached[0]

    request = urllib.request.Request(
        f"{ISSUER}/user",
        headers={"Authorization": f"Bearer {token}", "apikey": SUPABASE_PUBLISHABLE_KEY},
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            body = json.loads(response.read().decode())
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            raise _unauthorized()
        raise HTTPException(status_code=503, detail="Can't reach the login service. Try again shortly.")
    except (urllib.error.URLError, TimeoutError):
        raise HTTPException(status_code=503, detail="Can't reach the login service. Try again shortly.")

    user = CurrentUser(
        id=str(body["id"]),
        email=body.get("email") or None,
        is_anonymous=body.get("is_anonymous") is True,
    )
    if len(_remote_cache) > 1000:
        _remote_cache.clear()
    _remote_cache[key] = (user, now + _REMOTE_CACHE_SECONDS)
    return user


def verify_token(token: str) -> CurrentUser:
    """Returns the user a Supabase access token belongs to, or raises 401."""
    try:
        alg = jwt.get_unverified_header(token).get("alg", "")
    except jwt.InvalidTokenError:
        raise _unauthorized()

    try:
        if alg in ASYMMETRIC_ALGORITHMS:
            return _verify_asymmetric(token, alg)
        if alg == "HS256":
            if SUPABASE_JWT_SECRET:
                return _verify_hs256_secret(token)
            return _verify_remote(token)
    except jwt.ExpiredSignatureError:
        raise _unauthorized("Your session has expired. Please log in again.")
    except jwt.InvalidTokenError:
        raise _unauthorized()

    raise _unauthorized()


def get_current_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer),
) -> CurrentUser:
    """FastAPI dependency: the logged-in user, or a 401 response."""
    if AUTH_DISABLED:
        return CurrentUser(id="local-dev", email="dev@localhost")

    if not SUPABASE_URL:
        raise HTTPException(status_code=503, detail="Login is not configured on the server (SUPABASE_URL).")

    if credentials is None or credentials.scheme.lower() != "bearer" or not credentials.credentials:
        raise _unauthorized("Please log in.")

    return verify_token(credentials.credentials)
