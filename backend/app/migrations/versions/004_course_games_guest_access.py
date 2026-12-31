"""Attach games to courses and add per-room guest access

Revision ID: 004
Revises: 003
Create Date: 2026-09-28
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "004"
down_revision: Union[str, None] = "003"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column("games", sa.Column("course_id", sa.Integer(), nullable=True))
    op.create_index("ix_games_course_id", "games", ["course_id"])
    op.create_foreign_key(
        "fk_games_course_id", "games", "courses", ["course_id"], ["id"]
    )
    op.add_column(
        "game_sessions",
        sa.Column(
            "allow_guests", sa.Boolean(), nullable=False, server_default=sa.false()
        ),
    )

    # A game gets a course only when every one of its sessions used the same course.
    # Unplayed and multi-course games stay NULL for an admin to assign.
    op.execute(
        """
        UPDATE games g
        JOIN (
            SELECT game_id, MIN(course_id) AS course_id
            FROM game_sessions
            GROUP BY game_id
            HAVING COUNT(DISTINCT course_id) = 1
        ) s ON s.game_id = g.id
        SET g.course_id = s.course_id
        """
    )

    # Rooms that already exist keep today's behaviour (guests allowed).
    # New rooms default to guests off.
    op.execute("UPDATE game_sessions SET allow_guests = TRUE")


def downgrade() -> None:
    op.drop_column("game_sessions", "allow_guests")
    op.drop_constraint("fk_games_course_id", "games", type_="foreignkey")
    op.drop_index("ix_games_course_id", table_name="games")
    op.drop_column("games", "course_id")
