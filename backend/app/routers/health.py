from datetime import datetime, timezone

import structlog
from fastapi import APIRouter, Depends
from sqlalchemy import text, select
from ..models.session import GameSession
from ..services import game_service
from sqlalchemy.ext.asyncio import AsyncSession

from ..database import get_db
from ..redis_client import get_redis

router = APIRouter(tags=["health"])
logger = structlog.get_logger()


@router.get("/health")
async def health_check(db: AsyncSession = Depends(get_db)):
    mysql_status = "disconnected"
    redis_status = "disconnected"
    active_rooms = 0
    active_players = 0

    try:
        await db.execute(text("SELECT 1"))
        mysql_status = "connected"
    except Exception as e:
        logger.error("health_mysql_fail", error=str(e))

    try:
        redis = await get_redis()
        await redis.ping()
        redis_status = "connected"

        sessions = await db.scalars(
            select(GameSession).where(GameSession.status.in_(("LOBBY", "IN_PROGRESS")))
        )
        for session in sessions:
            if await game_service.is_session_live(redis, session):
                active_rooms += 1
                active_players += await redis.scard(f"session:{session.id}:players")
    except Exception as e:
        logger.error("health_redis_fail", error=str(e))

    overall = (
        "healthy"
        if mysql_status == "connected" and redis_status == "connected"
        else "degraded"
    )

    return {
        "status": overall,
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "services": {
            "mysql": mysql_status,
            "redis": redis_status,
        },
        "activeRooms": active_rooms,
        "activePlayers": active_players,
    }
