"""Immutable game-owned bytes and per-question presentation bindings."""

from datetime import datetime
import uuid

from sqlalchemy import (
    Boolean,
    DateTime,
    ForeignKey,
    Integer,
    String,
    UniqueConstraint,
    func,
)
from sqlalchemy.dialects.mysql import MEDIUMBLOB
from sqlalchemy.orm import Mapped, mapped_column, relationship

from ..database import Base


class GameImage(Base):
    __tablename__ = "game_images"
    __table_args__ = (UniqueConstraint("game_id", "sha256", name="uq_game_image_hash"),)

    id: Mapped[str] = mapped_column(
        String(36), primary_key=True, default=lambda: str(uuid.uuid4())
    )
    game_id: Mapped[int] = mapped_column(
        ForeignKey("games.id", ondelete="CASCADE"), index=True
    )
    display_name: Mapped[str] = mapped_column(String(255))
    mime_type: Mapped[str] = mapped_column(String(32), default="image/webp")
    width: Mapped[int] = mapped_column(Integer)
    height: Mapped[int] = mapped_column(Integer)
    byte_size: Mapped[int] = mapped_column(Integer)
    sha256: Mapped[str] = mapped_column(String(64))
    data: Mapped[bytes] = mapped_column(
        MEDIUMBLOB, deferred=True, deferred_raiseload=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())


class QuestionImage(Base):
    __tablename__ = "question_images"

    question_id: Mapped[int] = mapped_column(
        ForeignKey("questions.id", ondelete="CASCADE"), primary_key=True
    )
    slot: Mapped[str] = mapped_column(String(32), primary_key=True)
    image_id: Mapped[str] = mapped_column(
        ForeignKey("game_images.id", ondelete="RESTRICT"), index=True
    )
    alt: Mapped[str] = mapped_column(String(300))
    show_text: Mapped[bool] = mapped_column(Boolean, default=True, server_default="1")
    image: Mapped[GameImage] = relationship(lazy="joined")
