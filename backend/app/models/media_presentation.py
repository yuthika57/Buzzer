"""Durable preparation identity; map phases retain lifecycle authority."""

from datetime import datetime

from sqlalchemy import Boolean, ForeignKey, String
from sqlalchemy.dialects.mysql import DATETIME
from sqlalchemy.orm import Mapped, mapped_column

from ..database import Base


class QuestionMediaPresentation(Base):
    __tablename__ = "question_media_presentations"

    session_id: Mapped[str] = mapped_column(
        ForeignKey("game_sessions.id", ondelete="CASCADE"), primary_key=True
    )
    question_id: Mapped[int] = mapped_column(
        ForeignKey("questions.id", ondelete="CASCADE"), primary_key=True
    )
    preparation_id: Mapped[str] = mapped_column(String(36))
    prepared_at: Mapped[datetime] = mapped_column(DATETIME(fsp=3))
    started_at: Mapped[datetime | None] = mapped_column(DATETIME(fsp=3))
    skipped: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")
