from __future__ import annotations

from .images import QuestionMedia

from datetime import datetime

from pydantic import (
    BaseModel,
    ConfigDict,
    EmailStr,
    Field,
    field_validator,
    model_validator,
)

from ..services import ranking, map_selection


# ---------------------------------------------------------------------------
# Courses
# ---------------------------------------------------------------------------


class CourseCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(..., min_length=1, max_length=255)
    semester: str = Field(..., min_length=1, max_length=50)


class CourseUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str | None = Field(None, min_length=1, max_length=255)
    semester: str | None = Field(None, min_length=1, max_length=50)


class CourseResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    name: str
    semester: str
    created_at: datetime


# ---------------------------------------------------------------------------
# Roster
# ---------------------------------------------------------------------------


class RosterEntryResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    course_id: int
    netid: str
    full_name: str
    email: str
    is_active: bool
    imported_at: datetime


class RosterUploadResult(BaseModel):
    imported: int
    updated: int
    deactivated: int
    errors: list[str]


class RosterEntryPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    is_active: bool | None = None
    netid: str | None = Field(None, min_length=1, max_length=100)
    full_name: str | None = Field(None, min_length=1, max_length=255)
    email: EmailStr | None = None


class RosterRowIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    netid: str = Field(..., min_length=1, max_length=100)
    full_name: str = Field(..., min_length=1, max_length=255)
    email: str = Field(..., min_length=1, max_length=255)


class RosterImportPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    rows: list[RosterRowIn] = Field(..., min_length=1)


# ---------------------------------------------------------------------------
# Games
# ---------------------------------------------------------------------------


class GameCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(..., min_length=1, max_length=255)
    description: str = Field("", max_length=5000)
    max_players: int = Field(150, ge=1, le=500)
    course_id: int = Field(..., ge=1)


# No course_id: with extra="forbid" a game's course cannot be changed through update.
class GameUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str | None = Field(None, min_length=1, max_length=255)
    description: str | None = Field(None, max_length=5000)
    max_players: int | None = Field(None, ge=1, le=500)


class GameResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    title: str
    description: str
    max_players: int
    course_id: int | None  # None only for legacy games awaiting an admin assignment
    archived_at: datetime | None
    is_played: bool
    is_live: bool
    live_room_code: str | None
    session_count: int
    created_at: datetime


class GameAssignCourse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    course_id: int = Field(..., ge=1)


# ---------------------------------------------------------------------------
# Questions
# ---------------------------------------------------------------------------


_QUESTION_TYPE_PATTERN = "^(multiple_choice|true_false|fill_in_the_blank|multi_select|ranking|map_selection)$"


def validate_question_structure(
    type: str, grading_type: str, config: dict, answer_data: dict
) -> None:
    """Per-type structure checks shared by create, import and update.

    Raises ValueError with a readable message.
    """
    if type == "map_selection":
        map_selection.validate_question(grading_type, config, answer_data)
    if type == "multiple_choice":
        opts = config.get("options")
        if not isinstance(opts, list) or len(opts) < 2:
            raise ValueError(
                "multiple_choice config must have 'options' list with at least 2 items"
            )
        if grading_type == "ACCURACY":
            pts = answer_data.get("answer_points")
            if not isinstance(pts, list) or len(pts) != len(opts):
                raise ValueError(
                    "ACCURACY multiple_choice answer_data must have 'answer_points' list matching options length"
                )
            if any(not isinstance(p, (int, float)) or p < 0 for p in pts):
                raise ValueError("answer_points values must be non-negative numbers")
    if type == "true_false" and grading_type == "ACCURACY":
        pts = answer_data.get("answer_points")
        if not isinstance(pts, dict) or set(pts.keys()) != {"true", "false"}:
            raise ValueError(
                "ACCURACY true_false answer_data must have 'answer_points' with 'true' and 'false' keys"
            )
    if type == "fill_in_the_blank" and grading_type == "ACCURACY":
        answers = answer_data.get("acceptedAnswers")
        if not isinstance(answers, list) or len(answers) == 0:
            raise ValueError(
                "ACCURACY fill_in_the_blank answer_data must have 'acceptedAnswers' list with at least one item"
            )
        if any(not isinstance(a, str) or not a.strip() for a in answers):
            raise ValueError("acceptedAnswers entries must be non-empty strings")
        pts = answer_data.get("answerPoints")
        if not isinstance(pts, list) or len(pts) != len(answers):
            raise ValueError(
                "ACCURACY fill_in_the_blank answer_data must have 'answerPoints' list matching acceptedAnswers length"
            )
        if any(not isinstance(p, (int, float)) or p < 0 for p in pts):
            raise ValueError("answerPoints values must be non-negative numbers")
        edit_dist = answer_data.get("editDistance", 0)
        if not isinstance(edit_dist, int) or edit_dist < 0:
            raise ValueError("editDistance must be a non-negative integer")
    if type == "multi_select":
        opts = config.get("options")
        if not isinstance(opts, list) or len(opts) < 2:
            raise ValueError(
                "multi_select config must have 'options' list with at least 2 items"
            )
        if grading_type == "ACCURACY":
            pts = answer_data.get("answer_points")
            if not isinstance(pts, list) or len(pts) != len(opts):
                raise ValueError(
                    "ACCURACY multi_select answer_data must have 'answer_points' list matching options length"
                )
            if any(not isinstance(p, (int, float)) for p in pts):
                raise ValueError("answer_points values must be numbers")
    if type == "ranking":
        items = config.get("items")
        if (
            not isinstance(items, list)
            or not ranking.MIN_ITEMS <= len(items) <= ranking.MAX_ITEMS
        ):
            raise ValueError(
                f"ranking config must have 'items' list with {ranking.MIN_ITEMS}-{ranking.MAX_ITEMS} entries"
            )
        if any(
            not isinstance(i, str) or not 1 <= len(i.strip()) <= ranking.MAX_ITEM_LENGTH
            for i in items
        ):
            raise ValueError(
                f"ranking items must be strings of 1-{ranking.MAX_ITEM_LENGTH} characters"
            )
        folded = [i.strip().casefold() for i in items]
        if len(set(folded)) != len(folded):
            raise ValueError("ranking items must be unique (ignoring case)")
        correct = answer_data.get("correctOrder")
        if grading_type == "ACCURACY" or correct is not None:
            if not ranking.is_valid_order(correct, len(items)):
                raise ValueError(
                    "ranking answer_data must have 'correctOrder' listing every item index exactly once"
                )


class QuestionCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: str = Field(..., pattern=_QUESTION_TYPE_PATTERN)
    grading_type: str = Field(..., pattern="^(ACCURACY|COMPLETENESS)$")
    prompt: str = Field(..., min_length=1, max_length=2000)
    config: dict = Field(default_factory=dict)
    answer_data: dict = Field(default_factory=dict)
    time_limit_seconds: int = Field(30, ge=2, le=300)
    points_value: float = Field(1.0, ge=0, le=100000)
    order_index: int | None = Field(None, ge=0)
    media: QuestionMedia = Field(default_factory=QuestionMedia)

    @model_validator(mode="after")
    def validate_structure(self) -> QuestionCreate:
        validate_question_structure(
            self.type, self.grading_type, self.config, self.answer_data
        )
        self.media.validate_slots(self.type, self.config)
        return self


class QuestionUpdate(BaseModel):
    expected_revision: int | None = Field(None, ge=1, strict=True)
    model_config = ConfigDict(extra="forbid")
    type: str | None = Field(None, pattern=_QUESTION_TYPE_PATTERN)
    grading_type: str | None = Field(None, pattern="^(ACCURACY|COMPLETENESS)$")
    prompt: str | None = Field(None, min_length=1, max_length=2000)
    config: dict | None = None
    answer_data: dict | None = None
    time_limit_seconds: int | None = Field(None, ge=2, le=300)
    points_value: float | None = Field(None, ge=0, le=100000)
    order_index: int | None = Field(None, ge=0)
    media: QuestionMedia = Field(default_factory=QuestionMedia)


class QuestionResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    game_id: int
    type: str
    grading_type: str
    prompt: str
    config: dict
    answer_data: dict
    time_limit_seconds: int
    points_value: float
    order_index: int
    created_at: datetime
    content_revision: int
    media: dict = Field(default_factory=dict)


class QuestionReorder(BaseModel):
    model_config = ConfigDict(extra="forbid")
    order: list[int] = Field(..., min_length=1)


# ---------------------------------------------------------------------------
# Users (local accounts)
# ---------------------------------------------------------------------------


class UserCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    username: str = Field(..., min_length=3, max_length=50, pattern=r"^[a-zA-Z0-9_-]+$")
    display_name: str = Field(..., min_length=1, max_length=255)
    password: str = Field(..., min_length=8, max_length=72)
    email: EmailStr | None = None

    @field_validator("username")
    @classmethod
    def lower_username(cls, v: str) -> str:
        return v.lower()


class UserUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    username: str | None = Field(
        None, min_length=3, max_length=50, pattern=r"^[a-zA-Z0-9_-]+$"
    )
    display_name: str | None = Field(None, min_length=1, max_length=255)
    email: EmailStr | None = None
    password: str | None = Field(None, min_length=8, max_length=72)
    role: str | None = Field(None, pattern="^(USER|ADMIN)$")

    @field_validator("username")
    @classmethod
    def lower_username(cls, v: str | None) -> str | None:
        return v.lower() if v is not None else None


class UserResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: str
    username: str | None
    netid: str | None
    display_name: str | None
    email: str | None
    role: str
    created_at: datetime
    last_login: datetime | None


# ---------------------------------------------------------------------------
# Access management
# ---------------------------------------------------------------------------


class CourseAccessGrant(BaseModel):
    model_config = ConfigDict(extra="forbid")
    course_id: int
    role: str = Field(..., pattern="^(HOST|PLAYER)$")


class UserWithAccessResponse(UserResponse):
    course_access: list[dict]


# ---------------------------------------------------------------------------
# Sessions (admin view)
# ---------------------------------------------------------------------------


class AdminSessionItem(BaseModel):
    model_config = ConfigDict(from_attributes=False)
    session_id: str
    room_code: str
    status: str
    game_id: int
    game_title: str
    course_id: int
    course_name: str
    course_semester: str
    host_display_name: str | None
    created_at: datetime
    completed_at: datetime | None
    player_count: int
