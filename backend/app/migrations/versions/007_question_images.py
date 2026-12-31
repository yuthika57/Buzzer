"""T8 immutable images, attachments, and preparation identity.

Downgrade permanently deletes every T8 image/binding/presentation. Export image games
before downgrading; legacy questions and scoring tables are retained.
"""

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects.mysql import DATETIME, MEDIUMBLOB

revision = "007"
down_revision = "006"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        "questions",
        sa.Column("content_revision", sa.Integer, nullable=False, server_default="1"),
    )
    op.add_column(
        "game_sessions",
        sa.Column("media_revision", sa.BigInteger, nullable=False, server_default="0"),
    )
    op.create_table(
        "game_images",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "game_id",
            sa.Integer,
            sa.ForeignKey("games.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("display_name", sa.String(255), nullable=False),
        sa.Column("mime_type", sa.String(32), nullable=False),
        sa.Column("width", sa.Integer, nullable=False),
        sa.Column("height", sa.Integer, nullable=False),
        sa.Column("byte_size", sa.Integer, nullable=False),
        sa.Column("sha256", sa.String(64), nullable=False),
        sa.Column("data", MEDIUMBLOB, nullable=False),
        sa.Column(
            "created_at", sa.DateTime, nullable=False, server_default=sa.func.now()
        ),
        sa.UniqueConstraint("game_id", "sha256", name="uq_game_image_hash"),
        sa.CheckConstraint(
            "width > 0 AND height > 0 AND byte_size > 0", name="ck_image_dimensions"
        ),
    )
    op.create_index("ix_game_images_game_id", "game_images", ["game_id"])
    op.create_table(
        "question_images",
        sa.Column(
            "question_id",
            sa.Integer,
            sa.ForeignKey("questions.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("slot", sa.String(32), primary_key=True),
        sa.Column(
            "image_id",
            sa.String(36),
            sa.ForeignKey("game_images.id", ondelete="RESTRICT"),
            nullable=False,
        ),
        sa.Column("alt", sa.String(300), nullable=False),
        sa.Column("show_text", sa.Boolean, nullable=False, server_default="1"),
    )
    op.create_index("ix_question_images_image_id", "question_images", ["image_id"])
    op.create_table(
        "question_media_presentations",
        sa.Column(
            "session_id",
            sa.String(36),
            sa.ForeignKey("game_sessions.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column(
            "question_id",
            sa.Integer,
            sa.ForeignKey("questions.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("preparation_id", sa.String(36), nullable=False),
        sa.Column("prepared_at", DATETIME(fsp=3), nullable=False),
        sa.Column("started_at", DATETIME(fsp=3)),
        sa.Column("skipped", sa.Boolean, nullable=False, server_default="0"),
    )


def downgrade():
    for table in ("question_media_presentations", "question_images", "game_images"):
        op.drop_table(table)
    op.drop_column("game_sessions", "media_revision")
    op.drop_column("questions", "content_revision")
