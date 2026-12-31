"""T7 durable map acceptance and shared score projection revision."""

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects.mysql import DATETIME

revision = "006"
down_revision = "005"
branch_labels = None
depends_on = None


def identities(with_user=False):
    columns = [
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
    ]
    if with_user:
        columns.append(
            sa.Column(
                "user_id",
                sa.String(36),
                sa.ForeignKey("users.id", ondelete="CASCADE"),
                primary_key=True,
            )
        )
    return columns


def upgrade():
    op.add_column(
        "game_sessions",
        sa.Column("score_revision", sa.BigInteger, nullable=False, server_default="0"),
    )
    op.add_column(
        "game_sessions", sa.Column("current_question_id", sa.Integer, nullable=True)
    )
    op.add_column(
        "game_sessions", sa.Column("question_stage", sa.String(16), nullable=True)
    )
    op.add_column(
        "game_sessions", sa.Column("host_connection_id", sa.String(128), nullable=True)
    )
    op.create_table(
        "map_question_phases",
        *identities(),
        sa.Column("phase", sa.String(16), nullable=False),
        sa.Column("phase_revision", sa.BigInteger, nullable=False),
        sa.Column("opened_at", DATETIME(fsp=3)),
        sa.Column("accept_until", DATETIME(fsp=3)),
        sa.Column("paused_remaining_ms", sa.Integer),
        sa.Column("closed_at", DATETIME(fsp=3)),
        sa.Column("close_reason", sa.String(32)),
        sa.Column("results_revealed_at", DATETIME(fsp=3)),
    )
    op.create_table(
        "map_submission_attempts",
        *identities(True),
        sa.Column("submission_id", sa.String(36), primary_key=True),
        sa.Column(
            "score_id",
            sa.Integer,
            sa.ForeignKey("session_scores.id", ondelete="CASCADE"),
        ),
        sa.Column("envelope_digest", sa.String(64), nullable=False),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("code", sa.String(40), nullable=False),
        sa.Column("created_at", DATETIME(fsp=3), nullable=False),
    )
    op.create_table(
        "map_accepted_answers",
        *identities(True),
        sa.Column("submission_id", sa.String(36), nullable=False),
        sa.Column(
            "score_id",
            sa.Integer,
            sa.ForeignKey("session_scores.id", ondelete="CASCADE"),
            unique=True,
            nullable=False,
        ),
    )


def downgrade():
    for name in (
        "map_accepted_answers",
        "map_submission_attempts",
        "map_question_phases",
    ):
        op.drop_table(name)
    op.drop_column("game_sessions", "score_revision")
    op.drop_column("game_sessions", "current_question_id")
    op.drop_column("game_sessions", "question_stage")
    op.drop_column("game_sessions", "host_connection_id")
