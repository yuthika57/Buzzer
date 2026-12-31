"""Durable map phases, terminal attempts and first-acceptance slots."""

from datetime import datetime

import sqlalchemy as sa
from sqlalchemy.dialects.mysql import DATETIME
from sqlalchemy.orm import Mapped, mapped_column

from ..database import Base

# SQLite remains useful for pure service tests; production timestamps retain milliseconds.
Timestamp = sa.DateTime().with_variant(DATETIME(fsp=3), "mysql")


class MapQuestionPhase(Base):
    __tablename__ = "map_question_phases"
    session_id: Mapped[str] = mapped_column(
        sa.ForeignKey("game_sessions.id", ondelete="CASCADE"), primary_key=True
    )
    question_id: Mapped[int] = mapped_column(
        sa.ForeignKey("questions.id", ondelete="CASCADE"), primary_key=True
    )
    phase: Mapped[str] = mapped_column(
        sa.String(16), default="NOT_STARTED", nullable=False
    )
    phase_revision: Mapped[int] = mapped_column(
        sa.BigInteger, default=0, nullable=False
    )
    opened_at: Mapped[datetime | None] = mapped_column(Timestamp)
    accept_until: Mapped[datetime | None] = mapped_column(Timestamp)
    paused_remaining_ms: Mapped[int | None] = mapped_column(sa.Integer)
    closed_at: Mapped[datetime | None] = mapped_column(Timestamp)
    close_reason: Mapped[str | None] = mapped_column(sa.String(32))
    results_revealed_at: Mapped[datetime | None] = mapped_column(Timestamp)


class MapSubmissionAttempt(Base):
    __tablename__ = "map_submission_attempts"
    session_id: Mapped[str] = mapped_column(
        sa.ForeignKey("game_sessions.id", ondelete="CASCADE"), primary_key=True
    )
    user_id: Mapped[str] = mapped_column(
        sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    question_id: Mapped[int] = mapped_column(
        sa.ForeignKey("questions.id", ondelete="CASCADE"), primary_key=True
    )
    submission_id: Mapped[str] = mapped_column(sa.String(36), primary_key=True)
    score_id: Mapped[int | None] = mapped_column(
        sa.ForeignKey("session_scores.id", ondelete="CASCADE")
    )
    envelope_digest: Mapped[str] = mapped_column(sa.String(64), nullable=False)
    status: Mapped[str] = mapped_column(sa.String(16), nullable=False)
    code: Mapped[str] = mapped_column(sa.String(40), nullable=False)
    created_at: Mapped[datetime] = mapped_column(Timestamp, nullable=False)


class MapAcceptedAnswer(Base):
    __tablename__ = "map_accepted_answers"
    session_id: Mapped[str] = mapped_column(
        sa.ForeignKey("game_sessions.id", ondelete="CASCADE"), primary_key=True
    )
    user_id: Mapped[str] = mapped_column(
        sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    question_id: Mapped[int] = mapped_column(
        sa.ForeignKey("questions.id", ondelete="CASCADE"), primary_key=True
    )
    submission_id: Mapped[str] = mapped_column(sa.String(36), nullable=False)
    score_id: Mapped[int] = mapped_column(
        sa.ForeignKey("session_scores.id", ondelete="CASCADE"),
        unique=True,
        nullable=False,
    )
